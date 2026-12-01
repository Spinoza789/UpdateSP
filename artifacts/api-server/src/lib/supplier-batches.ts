import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import {
  db, groupBuysTable, ordersTable, orderLineItemsTable, groupBuyRefundsTable, auditLogsTable,
  gbSupplierSettingsTable as settings, gbSupplierBatchesTable as batches,
  gbSupplierAllocationsTable as allocations, gbSupplierEligibilityTable as eligibility,
  gbSupplierEventsTable as events, telegramMessageLogsTable,
  accountsTable, fs3CostsTable,
  gbSupplierShipmentsTable as shipments,
} from "@workspace/db";
import { supplierTxt, type TxtBlock, type SupplierContact } from "./supplier-txt";
import { getActiveWholesaleVendor } from "../routes/config";
import { COUNTRY_CODE_TO_NAME, normalizeToCode } from "./country-utils";
import { calcPackageShipping, pickRegionForCountry } from "./wholesale-shipping";
import { SupplierBatchError, assertBatchHardLimit, validateRegions, eligibleOrder, isDirectSupplierOrder, snapshotOrder, collectSupplierQueues, propose, regionalQueueProposals, fingerprint, csv, regionalBatchReference, type SupplierConfig, type BatchOrder } from "./supplier-batches-model";
import { canonicalUsername, type UpdateActor } from "./group-buy-updates-model";
import { lockHalfKitMoney } from "./half-kit-lock";
import { assertNoActiveRefunds } from "./refund-mutation-guard";
import { buildPreparedBatchRefresh, refreshedOrderSnapshot } from "./supplier-batch-refresh-model";
import { correctionSnapshots } from "./supplier-batch-correction-model";
import { appendedBatchOrders, postPreparationAdditions, splitBatchQuantities, reservationBatch, wholeSnapshot, type QuantityMove } from "./supplier-batch-additions";
import { planMoveUndo, undoMove } from "./supplier-batch-undo";
import { acknowledgedStockSwap } from "./supplier-stock-swap-model";

type Database = typeof db;
const emptyConfig: SupplierConfig = { enabled: false, telegramAlerts: false, showToMembers: false, regions: [] };
const asDate = (v: any) => v ? new Date(v).toISOString() : null;
export async function supplierAccess(tx: any, id: string, actor: UpdateActor) {
  const [group] = await tx.select().from(groupBuysTable).where(eq(groupBuysTable.id, id)).for("update");
  if (!group) throw new SupplierBatchError("Group buy not found.", 404);
  if (actor.adminGbId && actor.adminGbId !== id) throw new SupplierBatchError("This session belongs to another group buy.", 403);
  if (!actor.admin && (!group.organiserId || canonicalUsername(group.organiserId) !== canonicalUsername(actor.username))) throw new SupplierBatchError("You do not manage this group buy.", 403);
  return group;
}
export async function locked<T>(id: string, actor: UpdateActor | null, fn: (tx: any, group: any) => Promise<T>, database: Database = db) {
  return database.transaction(async tx => {
    // Match every existing legacy/customer monetary mutation, BEFORE group/order row locks.
    await lockHalfKitMoney(tx, id);
    const group = actor ? await supplierAccess(tx, id, actor)
      : (await tx.select().from(groupBuysTable).where(eq(groupBuysTable.id, id)).for("update"))[0];
    if (!group) throw new SupplierBatchError("Group buy not found.", 404);
    return fn(tx, group);
  });
}
async function audit(tx: any, id: string, actor: string, action: string, detail: any) {
  await tx.insert(events).values({ id: randomUUID(), groupBuyId: id, kind: action, detail: { actor, ...detail } });
  await tx.insert(auditLogsTable).values({ type: "change", level: "info", action: `supplier_batch_${action}`,
    message: `Group-buy supplier batch ${action}`, metadata: { groupBuyId: id, actor, ...detail } });
}
async function load(tx: any, id: string) {
  const [stored] = await tx.select().from(settings).where(eq(settings.groupBuyId, id));
  const config = { ...emptyConfig, ...(stored?.config as SupplierConfig | undefined), showToMembers: (stored?.config as SupplierConfig | undefined)?.showToMembers === true };
  // Do not load labels, proof images or tracking blobs into the recurring queue worker.
  const parents = await tx.select({
    id: ordersTable.id, code: ordersTable.code, telegramUsername: ordersTable.telegramUsername,
    groupBuyId: ordersTable.groupBuyId, shippingCountry: ordersTable.shippingCountry,
    status: ordersTable.status, paymentStatus: ordersTable.paymentStatus, amountDue: ordersTable.amountDue,
    updatedAt: ordersTable.updatedAt, balancePaymentStatus: ordersTable.balancePaymentStatus,
    paymentConfirmedAt: ordersTable.paymentConfirmedAt, balanceConfirmedAt: ordersTable.balanceConfirmedAt,
    grandTotal: ordersTable.grandTotal, creditsApplied: ordersTable.creditsApplied,
    productSubtotal: ordersTable.productSubtotal, vendorShipping: ordersTable.vendorShipping,
    refundStatus: ordersTable.refundStatus, deletedAt: ordersTable.deletedAt,
    batchLocked: ordersTable.batchLocked, routingType: ordersTable.routingType,
    directShippingRequested: ordersTable.directShippingRequested, reshipperUsername: ordersTable.reshipperUsername,
  }).from(ordersTable).where(eq(ordersTable.groupBuyId, id)).orderBy(asc(ordersTable.id)).for("update");
  const ids = parents.map((o: any) => o.id);
  const lines = ids.length ? await tx.select().from(orderLineItemsTable).where(inArray(orderLineItemsTable.orderId, ids)).orderBy(asc(orderLineItemsTable.id)).for("update") : [];
  const refunds = ids.length ? await tx.select({ orderId: groupBuyRefundsTable.orderId }).from(groupBuyRefundsTable)
    .where(and(inArray(groupBuyRefundsTable.orderId, ids), inArray(groupBuyRefundsTable.status, ["requested", "verifying", "verification_failed", "completed"]))) : [];
  const all = parents.map((o: any) => ({ ...o, activeRefund: refunds.some((r: any) => r.orderId === o.id), lineItems: lines.filter((i: any) => i.orderId === o.id) }));
  const history = (await tx.select().from(batches).where(eq(batches.groupBuyId, id)).orderBy(asc(batches.sequence)))
    .map((batch: any) => ({ ...batch, reference: regionalBatchReference(batch.reference, batch.snapshot.region) }));
  const used = ids.length ? await tx.select().from(allocations).where(inArray(allocations.orderId, ids)) : [];
  const elig = ids.length ? await tx.select().from(eligibility).where(inArray(eligibility.orderId, ids)) : [];
  return { stored, config, all, history, used, elig };
}
function mismatch(batch: any, order: any, currentEligibility: any, swaps: any[] = []) {
  const old = batch.snapshot.orders.find((o: BatchOrder) => o.id === order?.id);
  if (!order || !old) return "Order is missing or moved out of this group buy";
  const swapped = acknowledgedStockSwap(batch, order, swaps);
  const reason = eligibleOrder(swapped ? { ...order, amountDue: 0 } : order,
    batch.state === "ordered" || !!old.fullOrder, !!currentEligibility?.reviewedAt);
  if (reason) return reason;
  // Settling timestamps don't alter a purchased snapshot; material product/money changes do.
  return !swapped && fingerprint(refreshedOrderSnapshot(order, wholeSnapshot(old)))
    !== fingerprint(wholeSnapshot(old)) ? "Products, destination, member or order amounts changed since preparation" : null;
}
export async function state(tx: any, group: any, reconcile = true) {
  const id = group.id, data = await load(tx, id), now = new Date();
  const { review, queues, eligible } = collectSupplierQueues(data);
  for (const snap of eligible) {
    if (reconcile && data.config.enabled) {
      await tx.insert(eligibility).values({ orderId: snap.id, firstEligibleAt: now, orderingAt: new Date(snap.orderingAt) })
        .onConflictDoUpdate({ target: eligibility.orderId, set: { orderingAt: new Date(snap.orderingAt) } });
    }
  }
  const readiness: Record<string, any> = { ...((data.stored?.readiness ?? {}) as any) };
  const proposals = data.config.regions.flatMap(region => regionalQueueProposals(id, queues.get(region.id) ?? [], region).map(p => {
    const readinessKey = p.fullBatchOnly ? `${region.id}:open:${p.openBatchNumber ?? p.orders[0]?.id}` : region.id;
    const token = fingerprint({ version: data.stored?.version ?? 0, region, orders: p.orders });
    const prior = readiness[readinessKey];
    let readyAt = prior?.readyAt ?? null;
    // Readiness is a persisted transition, not "whenever someone opens the UI".
    if (reconcile) {
      if (data.config.enabled && p.ready) {
        if (!prior?.readyAt) {
          const thresholdPaidAt = p.orders.at(-1)?.orderingAt ?? null;
          // For a new payment/balance crossing, retain its real settlement time.
          // For an already-full queue when enabling/changing a region, record
          // detection time instead of inventing a historical region event.
          readyAt = thresholdPaidAt && data.stored?.checkedAt
            && thresholdPaidAt >= asDate(data.stored.checkedAt)! && thresholdPaidAt <= now.toISOString()
            ? thresholdPaidAt : now.toISOString();
          readiness[readinessKey] = { readyAt, eventId: randomUUID(), thresholdPaidAt: p.orders.at(-1)?.orderingAt ?? null };
        }
      } else { delete readiness[readinessKey]; readyAt = null; }
    }
    const all = propose(queues.get(region.id) ?? [], region.targetKits, true, region.hardLimitKits);
    return { ...p, region, token, readyAt, allQueued: p.fullBatchOnly ? undefined : {
      ...all, region, readyAt,
      token: fingerprint({ version: data.stored?.version ?? 0, region, orders: all.orders, includeAll: true }),
    } };
  }));
  if (reconcile && data.stored) {
    for (const p of proposals) {
      const ready = readiness[p.fullBatchOnly ? `${p.region.id}:open:${p.openBatchNumber ?? p.orders[0]?.id}` : p.region.id];
      if (!ready?.eventId) continue;
      const text = `${group.name}: ${p.region.name} supplier batch ready — ${p.kits} kits / target ${p.region.targetKits}. ${p.region.autoPrepare ? "Automatic preparation is enabled; review the prepared batches in the supplier batches panel." : "Review and prepare the batch in the group-buy supplier batches panel."} No supplier order has been placed.`;
      const inserted = await tx.insert(events).values({
        id: ready.eventId, groupBuyId: id, kind: "ready",
        detail: { region: p.region.name, kits: p.kits, target: p.region.targetKits, readyAt: ready.readyAt, thresholdPaidAt: ready.thresholdPaidAt, text },
        recipient: group.organiserId, telegram: data.config.telegramAlerts && group.organiserId ? "pending" : "disabled",
      }).onConflictDoNothing().returning({ id: events.id });
      // Separate durable deliveries: one recipient's failure must not resend
      // the other's message. Also supports groups without an organiser.
      await tx.insert(events).values({
        id: `${ready.eventId}:admin`, groupBuyId: id, kind: "ready_admin",
        detail: { region: p.region.name, kits: p.kits, target: p.region.targetKits, readyAt: ready.readyAt, thresholdPaidAt: ready.thresholdPaidAt, text },
        recipient: null, telegram: data.config.telegramAlerts ? "pending" : "disabled",
      }).onConflictDoNothing();
      if (inserted.length && group.organiserId) {
        // Website feed insertion is in the same transaction and deduped by the durable event.
        await tx.insert(telegramMessageLogsTable).values({
          recipientType: "user", recipientUsername: canonicalUsername(group.organiserId),
          recipientChatId: "", eventKey: `supplier-ready:${ready.eventId}`, messageText: text,
          delivered: false, errorMessage: "Website readiness alert; private Telegram delivery is tracked separately.",
        });
      }
    }
    await tx.update(settings).set({ readiness, checkedAt: now }).where(eq(settings.groupBuyId, id));
  }
  const additionHistory = await tx.select({ id: events.id, kind: events.kind, detail: events.detail, createdAt: events.createdAt }).from(events).where(and(
    eq(events.groupBuyId, id), inArray(events.kind, ["appended", "refreshed", "quantities_moved", "orders_moved", "move_undone"]),
  )).orderBy(asc(events.createdAt), asc(events.id)) as { id: string; kind: string; detail: any; createdAt: Date }[];
  const historyOrderIds: string[] = [...new Set<string>(data.history.flatMap((b: any) =>
    b.snapshot.orders.map((o: BatchOrder) => o.id)))];
  // Keep timestamps so pre-preparation edits never masquerade as late allocations.
  // Keep private customer metadata internal; only derived quantities are returned.
  const orderEdits = historyOrderIds.length ? await tx.select({ metadata: auditLogsTable.metadata, createdAt: auditLogsTable.createdAt })
    .from(auditLogsTable).where(and(
      inArray(sql<string>`${auditLogsTable.metadata}->>'orderId'`, historyOrderIds),
      sql`${auditLogsTable.metadata}->'before'->'lineItems' IS NOT NULL`,
      sql`${auditLogsTable.metadata}->'after'->'lineItems' IS NOT NULL`,
    )).orderBy(asc(auditLogsTable.createdAt), asc(auditLogsTable.id)) : [];
  const wholesaleLinks = await tx.select({ detail: events.detail }).from(events)
    .where(and(eq(events.groupBuyId, id), eq(events.kind, "wholesale_checkout")));
  const completions = await tx.select().from(events).where(and(eq(events.groupBuyId, id), eq(events.kind, "completion")))
    .orderBy(desc(events.createdAt), desc(events.id));
  const swaps = await tx.select().from(events).where(and(eq(events.groupBuyId, id), eq(events.kind, "stock_swap")))
    .orderBy(asc(events.createdAt), asc(events.id));
  const history = data.history.map((b: any) => ({
    stockSwaps: swaps.filter((e: any) => e.detail.batchId === b.id).map((e: any) => ({
      orderId: e.detail.orderId, code: e.detail.code, actor: e.detail.actor, createdAt: asDate(e.createdAt),
      currency: e.detail.currency ?? group.currency ?? "USD",
      refundDue: e.detail.refundDue, difference: e.detail.difference,
    })),
    completion: (() => {
      const e = completions.find((e: any) => e.detail.batchId === b.id);
      return e ? { id: e.id, completed: e.detail.completed, at: asDate(e.createdAt), actor: e.detail.actor } : null;
    })(),
    wholesaleOrder: (wholesaleLinks.find((e: any) => e.detail.batchId === b.id)?.detail as any)?.wholesaleOrder ?? null,
    undoMoves: additionHistory.filter(e => e.detail.batchId === b.id
      && ["orders_moved", "quantities_moved"].includes(e.kind)
      && !additionHistory.some(u => u.kind === "move_undone" && u.detail.moveEventId === e.id))
      .flatMap(e => {
        const target = data.history.find((t: any) => t.id === e.detail.targetBatchId);
        try {
          const { moved } = planMoveUndo(b, target, e);
          return [{ eventId: e.id, targetReference: target!.reference, expectedTargetToken: (target!.snapshot as any).token,
            kits: moved.kits, orderCodes: moved.orders.map((o: BatchOrder) => o.code) }];
        } catch { return []; } // Only reconstructable, still-prepared destinations can offer Undo.
      }),
    ...b, lateOrders: appendedBatchOrders(b, additionHistory),
    additions: postPreparationAdditions(b, additionHistory, orderEdits), exceptions: b.state === "released" ? [] : b.snapshot.orders.flatMap((old: BatchOrder) => {
      const reason = mismatch(b, data.all.find((o: any) => o.id === old.id), data.elig.find((e: any) => e.orderId === old.id), swaps);
      return reason ? [{ orderId: old.id, code: old.code, reason }] : [];
    }),
  }));
  // Per-member message deliveries have their own Admin history, not the shared batch event list.
  const eventRows = await tx.select().from(events).where(and(eq(events.groupBuyId, id),
    notInArray(events.kind, ["member_message", "member_message_request"]))).orderBy(sql`${events.createdAt} desc`).limit(100);
  return { groupBuy: { id, name: group.name, wholesaleConversionAvailable: /\buther\b/i.test(group.name ?? "") || /^uther$/i.test(group.manufacturer?.trim() ?? "") }, config: data.config, version: data.stored?.version ?? 0,
    checkedAt: reconcile && data.stored ? now.toISOString() : asDate(data.stored?.checkedAt),
    proposals, batches: history.reverse(), review, events: eventRows };
}
export async function supplierData(id: string, actor: UpdateActor, database = db) {
  return locked(id, actor, (tx, group) => state(tx, group), database);
}
export async function saveSupplierConfig(id: string, actor: UpdateActor, body: any, database = db) {
  if (typeof body?.config?.enabled !== "boolean" || typeof body?.config?.telegramAlerts !== "boolean" || !Number.isInteger(body?.expectedVersion)) throw new SupplierBatchError("Invalid supplier settings.", 400);
  if (body.config.showToMembers !== undefined && typeof body.config.showToMembers !== "boolean") throw new SupplierBatchError("Invalid member visibility setting.", 400);
  const config: SupplierConfig = { enabled: body.config.enabled, telegramAlerts: body.config.telegramAlerts, regions: validateRegions(body.config.regions) };
  if (config.enabled && !config.regions.length) throw new SupplierBatchError("Add a region before enabling supplier batches.", 400);
  return locked(id, actor, async (tx, group) => {
    const [old] = await tx.select().from(settings).where(eq(settings.groupBuyId, id));
    if ((old?.version ?? 0) !== body.expectedVersion) throw new SupplierBatchError("Settings changed in another session. Reload and review your changes.");
    config.showToMembers = body.config.showToMembers ?? ((old?.config as SupplierConfig | undefined)?.showToMembers === true);
    await tx.insert(settings).values({ groupBuyId: id, config, version: body.expectedVersion + 1 })
      .onConflictDoUpdate({ target: settings.groupBuyId, set: { config, version: body.expectedVersion + 1 } });
    await audit(tx, id, actor.username, "settings", { config });
    return state(tx, group);
  }, database);
}
export async function confirmSupplierBatch(id: string, actor: UpdateActor, body: any, database = db) {
  if (typeof body?.regionId !== "string" || typeof body?.token !== "string") throw new SupplierBatchError("Select a displayed batch preview.", 400);
  if (body.includeAll !== undefined && typeof body.includeAll !== "boolean") throw new SupplierBatchError("Choose target-sized or all queued orders.", 400);
  if (body.allowUnderTarget !== undefined && typeof body.allowUnderTarget !== "boolean") throw new SupplierBatchError("Explicitly acknowledge preparing below the target.", 400);
  return locked(id, actor, async (tx, group) => {
    const [existing] = await tx.select().from(batches).where(and(eq(batches.groupBuyId, id), eq(batches.previewToken, body.token)));
    // Only replay a still-active exact preparation; released proposals must be refreshed.
    if (existing && existing.state !== "released") return state(tx, group);
    const current = await state(tx, group);
    if (!current.config.enabled) throw new SupplierBatchError("Supplier batching is disabled.");
    const regionProposal = current.proposals.find(p => p.region.id === body.regionId
      && (p.token === body.token || p.allQueued?.token === body.token));
    if (!regionProposal) throw new SupplierBatchError("This preview changed or is no longer ready. Reload and review the latest orders before confirming.");
    const { allQueued, ...targetProposal } = regionProposal;
    const p = body.includeAll === true ? allQueued : targetProposal;
    if (!p || p.token !== body.token || existing || !p.orders.length || p.kits <= 0
      || (!p.ready && (regionProposal.fullBatchOnly || body.allowUnderTarget !== true)))
      throw new SupplierBatchError("This preview changed or is no longer ready. Reload and review the latest orders before confirming.");
    assertBatchHardLimit(p.kits, p.region);
    await assertNoActiveRefunds(tx, p.orders.map(o => o.id));
    const sequence = Math.max(0, ...current.batches.map((b: any) => b.sequence)) + 1;
    const batchId = randomUUID(), reference = regionalBatchReference(`GB-${id.slice(0, 8)} / ${String(sequence).padStart(3, "0")}`, p.region);
    await tx.insert(batches).values({ id: batchId, groupBuyId: id, sequence, reference, previewToken: p.token, snapshot: p, createdBy: actor.username });
    await tx.insert(allocations).values(p.orders.map(o => ({ orderId: o.id, batchId })));
    await audit(tx, id, actor.username, "prepared", { batchId, reference, orderIds: p.orders.map(o => o.id), kits: p.kits,
      underTarget: !p.ready, targetKits: p.region.targetKits });
    return state(tx, group);
  }, database);
}
export async function appendSupplierBatch(id: string, batchId: string, actor: UpdateActor, body: any, database = db) {
  if (typeof body?.regionId !== "string" || typeof body?.token !== "string"
    || typeof body?.expectedBatchToken !== "string"
    || (body.includeAll !== undefined && typeof body.includeAll !== "boolean"))
    throw new SupplierBatchError("Select a displayed preview and an existing prepared batch.", 400);
  const requestKey = fingerprint({ batchId, regionId: body.regionId, token: body.token,
    expectedBatchToken: body.expectedBatchToken, includeAll: body.includeAll === true });
  return locked(id, actor, async (tx, group) => {
    // Durable replay protection survives later additions, placement and page reloads.
    const [replay] = await tx.select({ id: events.id }).from(events).where(and(
      eq(events.groupBuyId, id), eq(events.kind, "appended"),
      sql`${events.detail}->>'requestKey' = ${requestKey}`,
    ));
    if (replay) return state(tx, group);
    const current = await state(tx, group);
    if (!current.config.enabled) throw new SupplierBatchError("Supplier batching is disabled.");
    const batch = current.batches.find((b: any) => b.id === batchId);
    if (!batch) throw new SupplierBatchError("Batch not found.", 404);
    if (batch.state !== "prepared") throw new SupplierBatchError("Orders can only be added to a prepared batch, before supplier placement.");
    if (batch.exceptions.length) throw new SupplierBatchError("Resolve the existing batch's order/payment exceptions before adding orders.");
    if (batch.snapshot.token !== body.expectedBatchToken) throw new SupplierBatchError("The existing batch changed. Reload and review its latest totals before adding orders.");
    const regionProposal = current.proposals.find(p => p.region.id === body.regionId
      && (p.token === body.token || p.allQueued?.token === body.token));
    if (!regionProposal) throw new SupplierBatchError("This region preview changed. Reload and review the latest orders.");
    if (regionProposal.fullBatchOnly) throw new SupplierBatchError("These open batches must fill to their target and be prepared separately. Existing prepared batches stay unchanged.");
    const { allQueued, ...targetProposal } = regionProposal;
    const p = body.includeAll === true ? allQueued : targetProposal;
    if (!p || p.token !== body.token || !p.orders.length) throw new SupplierBatchError("This preview changed. Reload and review the latest orders before adding them.");
    if (batch.snapshot.region.id !== p.region.id
      || fingerprint([...batch.snapshot.region.countries].sort()) !== fingerprint([...p.region.countries].sort()))
      throw new SupplierBatchError("Choose a prepared batch for the same region and countries.");
    await assertNoActiveRefunds(tx, p.orders.map(o => o.id));
    const combined = propose([...batch.snapshot.orders, ...p.orders], batch.snapshot.region.targetKits, true);
    assertBatchHardLimit(combined.kits, batch.snapshot.region, p.region);
    const snapshot = { ...batch.snapshot, ...combined, queuedKits: combined.kits, remainingKits: 0,
      token: fingerprint({ previous: batch.snapshot.token, requestKey, orders: combined.orders }) };
    const updated = await tx.update(batches).set({ snapshot }).where(and(
      eq(batches.id, batchId), eq(batches.groupBuyId, id), eq(batches.state, "prepared"),
      sql`${batches.snapshot}->>'token' = ${body.expectedBatchToken}`,
    )).returning({ id: batches.id });
    if (!updated.length) throw new SupplierBatchError("The existing batch changed. Reload and review it before retrying.");
    await tx.insert(allocations).values(p.orders.map(o => ({ orderId: o.id, batchId })));
    await audit(tx, id, actor.username, "appended", {
      requestKey, batchId, reference: batch.reference, orderIds: p.orders.map(o => o.id),
      orders: p.orders,
      addedKits: p.kits, totalKits: snapshot.kits,
    });
    return state(tx, group);
  }, database);
}
function validRefreshToken(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}
async function preparedRefresh(tx: any, group: any, batchId: string, expectedBatchToken: string) {
  const data = await load(tx, group.id);
  const batch = data.history.find((b: any) => b.id === batchId);
  if (!batch) throw new SupplierBatchError("Batch not found.", 404);
  if (batch.state !== "prepared") throw new SupplierBatchError("Only prepared batches can be updated, before supplier submission.");
  await assertNoStockSwaps(tx, group.id, batchId);
  if (batch.snapshot.token !== expectedBatchToken) throw new SupplierBatchError("The batch changed. Load a fresh preview and review it before updating.");
  const actual = await tx.select().from(allocations).where(eq(allocations.batchId, batchId))
    .orderBy(asc(allocations.orderId)).for("update");
  const review = buildPreparedBatchRefresh(batch, data, actual, group.currency ?? "USD");
  if (review.after) {
    try { assertBatchHardLimit(review.after.kits, batch.snapshot.region, data.config.regions.find(r => r.id === batch.snapshot.region.id)); }
    catch (error) {
      if (!(error instanceof SupplierBatchError)) throw error;
      review.blockers.push({ orderId: null, code: null, reason: error.message });
      review.canConfirm = false;
    }
  }
  return { batch, review };
}
export async function previewSupplierBatchRefresh(id: string, batchId: string, actor: UpdateActor, body: any, database = db) {
  if (!validRefreshToken(body?.expectedBatchToken)) throw new SupplierBatchError("Select the prepared batch to review.", 400);
  return locked(id, actor, async (tx, group) => {
    const { review: { orders: _internalOrders, ...preview } } = await preparedRefresh(tx, group, batchId, body.expectedBatchToken);
    return preview;
  }, database);
}
export async function refreshSupplierBatch(id: string, batchId: string, actor: UpdateActor, body: any, database = db) {
  if (body?.confirm !== true || !validRefreshToken(body?.expectedBatchToken) || !validRefreshToken(body?.token))
    throw new SupplierBatchError("Review the batch changes and explicitly confirm the displayed preview.", 400);
  const requestKey = fingerprint({ batchId, expectedBatchToken: body.expectedBatchToken, token: body.token });
  return locked(id, actor, async (tx, group) => {
    // The group lock serializes append/release/submission and duplicate requests.
    // Replays return current state even after later changes; they never replace a later snapshot.
    const [replay] = await tx.select({ id: events.id }).from(events).where(and(
      eq(events.groupBuyId, id), eq(events.kind, "refreshed"), sql`${events.detail}->>'requestKey' = ${requestKey}`,
    ));
    if (replay) return state(tx, group);
    const { batch, review } = await preparedRefresh(tx, group, batchId, body.expectedBatchToken);
    if (review.token !== body.token) throw new SupplierBatchError("Orders, payments, routing or settings changed since this preview. Load a fresh preview and review it again.");
    if (!review.canConfirm) throw new SupplierBatchError(review.blockers.length
      ? review.blockers.map(b => `${b.code ? `${b.code}: ` : ""}${b.reason}`).join("\n")
      : "There are no material changes to update. Reload the batch.");
    await assertNoActiveRefunds(tx, review.orders.map(o => o.id));
    const combined = propose(review.orders, batch.snapshot.region.targetKits, true);
    const snapshot = { ...batch.snapshot, ...combined, queuedKits: combined.kits, remainingKits: 0,
      token: fingerprint({ previous: batch.snapshot.token, requestKey, orders: combined.orders }) };
    const updated = await tx.update(batches).set({ snapshot }).where(and(
      eq(batches.id, batchId), eq(batches.groupBuyId, id), eq(batches.state, "prepared"),
      sql`${batches.snapshot}->>'token' = ${body.expectedBatchToken}`,
    )).returning({ id: batches.id });
    if (!updated.length) throw new SupplierBatchError("The batch changed. Load a fresh preview before retrying.");
    await audit(tx, id, actor.username, "refreshed", {
      requestKey, batchId, reference: batch.reference, before: review.before, after: review.after,
      changes: review.changes,
    });
    return state(tx, group);
  }, database);
}
export async function orderSupplierBatch(id: string, batchId: string, actor: UpdateActor, body: any, database = db) {
  if (body?.confirm !== true) throw new SupplierBatchError("Confirm supplier placement and processing of this batch.", 400);
  return locked(id, actor, async (tx, group) => {
    if (!actor.admin && !group.organiserCanEditStatus) throw new SupplierBatchError("Order-status changes are disabled for this organiser. Ask Admin to mark the batch ordered.", 403);
    const current = await state(tx, group);
    const batch = current.batches.find((b: any) => b.id === batchId);
    if (!batch) throw new SupplierBatchError("Batch not found.", 404);
    if (batch.state === "ordered") return current;
    if (batch.state !== "prepared") throw new SupplierBatchError("Released batches cannot be ordered.");
    if (batch.exceptions.length) throw new SupplierBatchError("Batch has order/payment exceptions. Resolve them or explicitly release this unsent batch.");
    const ids = batch.snapshot.orders.map((o: BatchOrder) => o.id);
    await assertNoActiveRefunds(tx, ids);
    const actual = await tx.select().from(allocations).where(inArray(allocations.orderId, ids));
    if (actual.length !== ids.length || batch.snapshot.orders.some((o: BatchOrder) =>
      !actual.some((a: any) => a.orderId === o.id && a.batchId === reservationBatch(o, batchId)))) {
      throw new SupplierBatchError("Batch allocation mismatch. Contact Admin for review.");
    }
    const partialIds = batch.snapshot.orders.filter((o: BatchOrder) => o.fullOrder).map((o: BatchOrder) => o.id);
    const normalIds = ids.filter((orderId: string) => !partialIds.includes(orderId));
    // state() has verified these exact spare-stock changes against their audit
    // records. Their extra member balance is not a new supplier purchase.
    const swappedIds = batch.stockSwaps.map((swap: any) => swap.orderId).filter((orderId: string) => ids.includes(orderId));
    const anchored = await tx.select().from(allocations).where(eq(allocations.batchId, batchId));
    if (anchored.some((a: any) => !ids.includes(a.orderId))) throw new SupplierBatchError("Batch allocation mismatch. Contact Admin for review.");
    const changed = await tx.update(ordersTable).set({ status: "Processing", updatedAt: new Date() })
      .where(and(inArray(ordersTable.id, ids), or(
        and(inArray(ordersTable.id, normalIds), eq(ordersTable.status, "Submitted")),
        and(inArray(ordersTable.id, partialIds), eq(ordersTable.status, "Processing"))),
        eq(ordersTable.paymentStatus, "confirmed"), isNull(ordersTable.deletedAt),
        or(sql`coalesce(${ordersTable.amountDue},0) <= 0`,
          ...(swappedIds.length ? [inArray(ordersTable.id, swappedIds)] : [])))).returning({ id: ordersTable.id });
    if (changed.length !== ids.length) throw new SupplierBatchError("An order changed while this batch was being processed. Reload and review.");
    await tx.update(batches).set({ state: "ordered", orderedAt: new Date(), orderedBy: actor.username }).where(eq(batches.id, batchId));
    await audit(tx, id, actor.username, "ordered", { batchId, reference: batch.reference, processedOrderIds: changed.map((o: any) => o.id) });
    return state(tx, group);
  }, database);
}
/** Staff list organisation only: keep purchasing state, snapshots and allocations intact. */
export async function setSupplierBatchCompletion(id: string, batchId: string, actor: UpdateActor, body: any, database = db) {
  if (body?.confirm !== true || typeof body?.completed !== "boolean"
    || !(body.expectedCompletionId === null || typeof body.expectedCompletionId === "string")) {
    throw new SupplierBatchError("Confirm the batch completion change and reload its current details.", 400);
  }
  return locked(id, actor, async (tx, group) => {
    const [batch] = await tx.select().from(batches).where(and(eq(batches.id, batchId), eq(batches.groupBuyId, id))).for("update");
    if (!batch) throw new SupplierBatchError("Batch not found.", 404);
    if (batch.state !== "ordered") throw new SupplierBatchError("Only batches already submitted to the vendor can be completed.", 409);
    const [prior] = await tx.select().from(events).where(and(eq(events.groupBuyId, id), eq(events.kind, "completion"),
      sql`${events.detail}->>'batchId' = ${batchId}`)).orderBy(desc(events.createdAt), desc(events.id)).limit(1);
    if ((prior?.id ?? null) !== body.expectedCompletionId) throw new SupplierBatchError("Batch completion changed. Refresh and try again.", 409);
    if ((prior?.detail as any)?.completed !== body.completed) {
      await audit(tx, id, actor.username, "completion", { batchId, reference: batch.reference, completed: body.completed });
    }
    // Do not reconcile readiness here: this action must never queue notifications.
    return state(tx, group, false);
  }, database);
}
export async function releaseSupplierBatch(id: string, batchId: string, actor: UpdateActor, body: any, database = db) {
  if (body?.confirm !== true || typeof body?.reason !== "string" || !body.reason.trim() || body.reason.length > 1000) throw new SupplierBatchError("Confirm release and provide a reason (up to 1000 characters).", 400);
  return locked(id, actor, async (tx, group) => {
    const [batch] = await tx.select().from(batches).where(and(eq(batches.id, batchId), eq(batches.groupBuyId, id)));
    if (!batch) throw new SupplierBatchError("Batch not found.", 404);
    if (batch.state === "released") return state(tx, group);
    if (batch.state !== "prepared") throw new SupplierBatchError("This batch was ordered from the supplier. It cannot be released or requeued.");
    await assertNoStockSwaps(tx, id, batchId);
    if ((batch.snapshot as any).orders.some((o: BatchOrder) => o.fullOrder)) {
      throw new SupplierBatchError("This batch contains split quantities from an existing purchased order. It cannot be released as a whole order.");
    }
    await tx.delete(allocations).where(eq(allocations.batchId, batchId));
    await tx.update(batches).set({ state: "released", releasedAt: new Date(), releaseReason: body.reason.trim() }).where(eq(batches.id, batchId));
    // Change config generation so re-preparing the same orders gets a fresh token.
    await tx.update(settings).set({ version: sql`${settings.version} + 1` }).where(eq(settings.groupBuyId, id));
    await audit(tx, id, actor.username, "released", { batchId, reason: body.reason.trim() });
    return state(tx, group);
  }, database);
}
async function assertNoStockSwaps(tx: any, groupId: string, batchId: string, ids?: string[]) {
  const [swap] = await tx.select({ id: events.id }).from(events).where(and(
    eq(events.groupBuyId, groupId), eq(events.kind, "stock_swap"),
    sql`${events.detail}->>'batchId' = ${batchId}`,
    ...(ids ? [inArray(sql<string>`${events.detail}->>'orderId'`, ids)] : []),
  )).limit(1);
  if (swap) throw new SupplierBatchError("This batch contains confirmed swaps fulfilled from spare stock. Keep its original supplier purchase and reservations; do not refresh, release or requeue those orders.");
}
/** Explicit Admin correction, not a release or an edit of a placed vendor purchase. */
export async function moveSupplierBatchOrders(id: string, batchId: string, actor: UpdateActor, body: any, database = db) {
  if (!actor.admin) throw new SupplierBatchError("Only Admin can correct a batch already submitted to the vendor.", 403);
  const quantityMode = body?.mode === "additions";
  if (quantityMode) {
    if (!Array.isArray(body.lines) || !body.lines.length || body.lines.some((l: any) => !l || typeof l.orderId !== "string")) {
      throw new SupplierBatchError("Choose added quantities.", 400);
    }
    body = { ...body, orderIds: [...new Set(body.lines.map((l: any) => l.orderId))] };
  }
  if (body?.confirm !== true || typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 1000
    || typeof body.expectedBatchToken !== "string" || !Array.isArray(body.orderIds)
    || !body.orderIds.length || body.orderIds.length > 1000 || body.orderIds.some((v: unknown) => typeof v !== "string")
    || new Set(body.orderIds).size !== body.orderIds.length) {
    throw new SupplierBatchError("Select whole orders, confirm the correction and give a reason (up to 1000 characters).", 400);
  }
  const ids: string[] = [...body.orderIds].sort(), reason = body.reason.trim();
  if (body.targetBatchId != null && (typeof body.targetBatchId !== "string" || !body.targetBatchId
    || typeof body.expectedTargetToken !== "string" || !body.expectedTargetToken)) {
    throw new SupplierBatchError("Choose and review a destination batch.", 400);
  }
  const kind = quantityMode ? "quantities_moved" : "orders_moved";
  const requestKey = fingerprint({ batchId, ids, reason, token: body.expectedBatchToken,
    ...(body.targetBatchId ? { targetBatchId: body.targetBatchId, expectedTargetToken: body.expectedTargetToken } : {}),
    ...(quantityMode ? { lines: body.lines } : {}) });
  return locked(id, actor, async (tx, group) => {
    const [replay] = await tx.select({ id: events.id }).from(events).where(and(
      eq(events.groupBuyId, id), eq(events.kind, kind), sql`${events.detail}->>'requestKey' = ${requestKey}`,
    ));
    if (replay) return state(tx, group);
    const current = await state(tx, group, false);
    const source = current.batches.find((b: any) => b.id === batchId);
    if (!source) throw new SupplierBatchError("Batch not found.", 404);
    if (source.state !== "ordered" || source.snapshot.token !== body.expectedBatchToken) {
      throw new SupplierBatchError("The submitted batch changed. Reload and review before correcting it.");
    }
    if (!quantityMode && source.snapshot.orders.some((o: BatchOrder) => ids.includes(o.id) && o.fullOrder)) {
      throw new SupplierBatchError("This order is split across batches. Move only its available added quantities.");
    }
    const { remaining, moved } = quantityMode ? splitBatchQuantities(source, body.lines) : correctionSnapshots(source.snapshot, ids);
    if (quantityMode && (body.lines as QuantityMove[]).some(line => {
      const available = source.additions.find((a: any) => a.orderId === line.orderId && a.productId === line.productId);
      return !available || line.quantity > available.quantity;
    })) throw new SupplierBatchError("Only the highlighted added quantities can move. Reload and review the latest additions.");
    const reserved = await tx.select().from(allocations).where(inArray(allocations.orderId, ids));
    if (ids.some(orderId => !reserved.some((a: any) => a.orderId === orderId
      && a.batchId === reservationBatch(source.snapshot.orders.find((o: BatchOrder) => o.id === orderId), batchId)))) {
      throw new SupplierBatchError("The order reservation changed. Reload and review.");
    }
    if (source.exceptions.some((e: any) => ids.includes(e.orderId))) {
      throw new SupplierBatchError("Selected orders have changed since preparation. Resolve their exceptions first.");
    }
    await assertNoStockSwaps(tx, id, batchId, ids);
    const selected = await tx.select().from(ordersTable).where(and(
      eq(ordersTable.groupBuyId, id), inArray(ordersTable.id, ids),
    )).orderBy(asc(ordersTable.id)).for("update");
    if (selected.length !== ids.length || selected.some((o: any) => o.status !== "Processing"
      || o.deletedAt || o.paymentStatus !== "confirmed" || Number(o.amountDue ?? 0) > 0
      || ["verifying", "pending_confirmation"].includes(o.balancePaymentStatus))) {
      throw new SupplierBatchError("Only fully paid, unshipped Processing orders without pending balance verification can move.");
    }
    await assertNoActiveRefunds(tx, ids);
    const packages = await tx.select().from(shipments).where(eq(shipments.batchId, batchId))
      .orderBy(asc(shipments.id)).for("update");
    const affected = packages.filter((s: any) => !s.cancelledAt
      && (s.contents as any[]).some(c => ids.includes(c.orderId)));
    if (affected.some((s: any) => s.receiptChecked || (s.receipt as any[]).length)) {
      throw new SupplierBatchError("An affected supplier package has an inspected receipt. Its contents cannot be reallocated.");
    }
    const target = body.targetBatchId ? current.batches.find((b: any) => b.id === body.targetBatchId) : null;
    if (body.targetBatchId) {
      if (!target || target.id === source.id || target.state !== "prepared" || target.orderedAt
        || target.snapshot.token !== body.expectedTargetToken || target.exceptions.length
        || target.snapshot.region.id !== source.snapshot.region.id
        || fingerprint([...target.snapshot.region.countries].sort()) !== fingerprint([...source.snapshot.region.countries].sort())
        || target.snapshot.orders.some((o: BatchOrder) => ids.includes(o.id))) {
        throw new SupplierBatchError("The destination must be an unchanged, unsubmitted batch in the same region without overlapping orders. Reload and review.", 409);
      }
      const targetPackages = await tx.select({ id: shipments.id }).from(shipments)
        .where(eq(shipments.batchId, target.id)).for("update");
      if (targetPackages.length) throw new SupplierBatchError("The destination has supplier packages. Choose another destination.", 409);
    }
    const sequence = Math.max(0, ...current.batches.map((b: any) => b.sequence)) + 1;
    const targetId = target?.id ?? randomUUID();
    const reference = target?.reference ?? regionalBatchReference(`GB-${id.slice(0, 8)} / ${String(sequence).padStart(3, "0")}`, moved.region);
    const note = { reason, kits: moved.kits, orderCodes: moved.orders.map((o: BatchOrder) => o.code),
      createdAt: new Date().toISOString(), actor: actor.username };
    remaining.corrections = [...(source.snapshot.corrections ?? []), { ...note, direction: "out", reference }];
    moved.corrections = [{ ...note, direction: "in", reference: source.reference }];
    const destinationSnapshot = target ? {
      ...target.snapshot,
      ...propose([...target.snapshot.orders, ...moved.orders], target.snapshot.region.targetKits, true),
      token: fingerprint({ previous: target.snapshot.token, requestKey, orders: moved.orders }),
      corrections: [...(target.snapshot.corrections ?? []), ...moved.corrections],
    } : moved;
    assertBatchHardLimit(destinationSnapshot.kits, destinationSnapshot.region,
      current.config.regions.find(r => r.id === destinationSnapshot.region.id));
    if (target) await tx.update(batches).set({ snapshot: destinationSnapshot }).where(eq(batches.id, targetId));
    else await tx.insert(batches).values({ id: targetId, groupBuyId: id, sequence, reference, previewToken: requestKey,
      snapshot: moved, createdBy: actor.username });
    const wholeIds = moved.orders.filter((o: BatchOrder) => !o.fullOrder).map((o: BatchOrder) => o.id);
    if (wholeIds.length) {
      const reassigned = await tx.update(allocations).set({ batchId: targetId }).where(and(
        eq(allocations.batchId, batchId), inArray(allocations.orderId, wholeIds),
      )).returning({ orderId: allocations.orderId });
      if (reassigned.length !== wholeIds.length) throw new SupplierBatchError("An order's allocation changed. Reload and review.");
    }
    await tx.update(batches).set({ snapshot: remaining }).where(eq(batches.id, batchId));
    if (wholeIds.length) await tx.update(ordersTable).set({ status: "Submitted" }).where(inArray(ordersTable.id, wholeIds));
    const allowance = new Map<string, number>();
    for (const o of remaining.orders as BatchOrder[]) for (const i of o.items) allowance.set(JSON.stringify([o.id, i.productId]), i.quantity);
    const packageChanges: any[] = [];
    for (const s of affected) {
      const contents = (s.contents as any[]).flatMap(c => {
        if (!ids.includes(c.orderId)) return [c];
        const k = JSON.stringify([c.orderId, c.productId]);
        const keep = Math.min(c.quantity, allowance.get(k) ?? 0);
        allowance.set(k, (allowance.get(k) ?? 0) - keep);
        return keep > 0 ? [{ ...c, quantity: keep }] : [];
      });
      packageChanges.push({ shipmentId: s.id, beforeContents: s.contents, afterContents: contents });
      await tx.update(shipments).set({
        contents, version: s.version + 1, updatedAt: new Date(),
        ...(!contents.length ? { cancelledAt: new Date(), cancelReason: `Allocation moved to ${reference}: ${reason}` } : {}),
      }).where(and(eq(shipments.id, s.id), eq(shipments.version, s.version)));
    }
    await tx.update(settings).set({ version: sql`${settings.version} + 1` }).where(eq(settings.groupBuyId, id));
    await audit(tx, id, actor.username, kind, {
      requestKey, batchId, reference: source.reference, targetBatchId: targetId, targetReference: reference,
      orderIds: ids, kits: moved.kits, reason, beforeSnapshot: source.snapshot,
      ...(target ? { beforeTargetSnapshot: target.snapshot, afterTargetSnapshot: destinationSnapshot } : {}),
      ...(quantityMode ? { lines: body.lines } : {}), packageChanges,
    });
    return state(tx, group);
  }, database);
}
export async function undoSupplierBatchMove(id: string, batchId: string, actor: UpdateActor, body: any, database = db) {
  if (!actor.admin) throw new SupplierBatchError("Only Admin can undo a batch allocation move.", 403);
  return locked(id, actor, async (tx, group) => {
    await undoMove(tx, group, batchId, actor, body, { state, audit });
    return state(tx, group);
  }, database);
}
export async function reviewHistoricalSupplierOrder(id: string, orderId: string, actor: UpdateActor, body: any, database = db) {
  if (body?.confirm !== true) throw new SupplierBatchError("Confirm review of the existing full payment. This does not verify or change a payment.", 400);
  return locked(id, actor, async (tx, group) => {
    const current = await state(tx, group);
    if (!current.review.some(r => r.id === orderId && r.canReviewHistorical)) throw new SupplierBatchError("This order does not qualify for historical payment-date review.");
    await tx.insert(eligibility).values({ orderId, reviewedAt: new Date(), reviewedBy: actor.username })
      .onConflictDoUpdate({ target: eligibility.orderId, set: { reviewedAt: new Date(), reviewedBy: actor.username } });
    await audit(tx, id, actor.username, "historical_review", { orderId, orderingRule: "Review time; original payment date unknown" });
    return state(tx, group);
  }, database);
}
export async function exportSupplierBatch(id: string, batchId: string, actor: UpdateActor, database = db) {
  return locked(id, actor, async (tx, group) => {
    const current = await state(tx, group);
    const b = current.batches.find((v: any) => v.id === batchId);
    if (!b) throw new SupplierBatchError("Batch not found.", 404);
    if (b.state === "released" || b.exceptions.length) throw new SupplierBatchError("Export blocked: this batch is released or has unresolved order/payment exceptions.");
    await audit(tx, id, actor.username, "exported", { batchId });
    return { reference: b.reference, csv: csv([
      ["Batch", "Region", "Country", "Order", "Member", "Product ID", "Product", "Kits"],
      ...b.snapshot.orders.flatMap((o: BatchOrder) => o.items.map(i => [b.reference, b.snapshot.region.name, o.country, o.code, o.username, i.productId, i.productName, i.quantity])),
      [], ["Supplier product totals", "", "", "", "", "Product ID", "Product", "Kits"],
      ...b.snapshot.products.map((p: any) => ["", "", "", "", "", p.productId, p.productName, p.quantity]),
    ]) };
  }, database);
}
function exportableDirect(o: any) {
  return isDirectSupplierOrder(o) && o.directShippingRequested === true && !o.deletedAt && !o.batchLocked
    && ["Submitted", "Processing", "Shipped", "Completed"].includes(o.status)
    && o.paymentStatus === "confirmed" && Number(o.amountDue ?? 0) === 0 && !o.activeRefund
    && (!o.refundStatus || ["none", "rejected", "cancelled", "canceled"].includes(o.refundStatus));
}
/** Supplier costs and delivery contacts are Admin-only; never expose them to member summaries. */
export async function supplierDirectOrders(id: string, actor: UpdateActor, database = db) {
  if (!actor.admin) throw new SupplierBatchError("Supplier TXT downloads require Admin access.", 403);
  return locked(id, actor, async tx => {
    const data = await load(tx, id);
    return { orders: data.all.filter(exportableDirect).map((o: any) => ({
      id: o.id, code: o.code, username: o.telegramUsername, country: o.shippingCountry,
      kits: o.lineItems.filter((i: any) => !i.isOos).reduce((s: number, i: any) => s + Number(i.quantity), 0),
    })) };
  }, database);
}
export async function exportSupplierTxt(id: string, actor: UpdateActor, input: { batchId?: string; orderIds?: unknown }, database = db) {
  if (!actor.admin) throw new SupplierBatchError("Supplier TXT downloads require Admin access.", 403);
  return locked(id, actor, async (tx, group) => {
    const data = await load(tx, id);
    const costs = await tx.select({ productName: fs3CostsTable.productName, unitCost: fs3CostsTable.unitCost }).from(fs3CostsTable);
    const blocks: TxtBlock[] = [];
    const packageLimit = Number(group.vendorShippingMaxKitsPerPackage) > 0 ? Number(group.vendorShippingMaxKitsPerPackage) : 25;
    if (input.batchId) {
      const current = await state(tx, group);
      const b = current.batches.find((v: any) => v.id === input.batchId);
      if (!b) throw new SupplierBatchError("Batch not found.", 404);
      if (b.state === "released" || b.exceptions.length) throw new SupplierBatchError("Resolve batch exceptions before downloading.");
      const grouped = new Map<string, BatchOrder[]>();
      for (const o of b.snapshot.orders as BatchOrder[]) {
        const live = data.all.find((v: any) => v.id === o.id);
        const recipient = canonicalUsername(live?.reshipperUsername ?? "");
        if (!recipient || isDirectSupplierOrder(live)) throw new SupplierBatchError(`Assign order ${o.code} to a reshipper before downloading.`, 400);
        grouped.set(recipient, [...(grouped.get(recipient) ?? []), o]);
      }
      for (const [recipient, orders] of grouped) {
        const [account] = await tx.select({ settings: accountsTable.reshipperSettings }).from(accountsTable)
          .where(eq(sql`lower(ltrim(${accountsTable.telegramUsername}, '@'))`, recipient));
        const kits = orders.reduce((s, o) => s + o.kits, 0);
        blocks.push({ title: `Batch ${b.reference} — ${b.snapshot.region.name}`, recipient: `@${recipient}`,
          contact: account?.settings?.supplierDelivery as SupplierContact, orders,
          packagePrices: Array.from({ length: Math.ceil(kits / packageLimit) }, () => 70),
          packageNote: "FS3 reshipper rate: $70 per supplier package; excludes member onward postage",
        });
      }
    } else {
      if (!Array.isArray(input.orderIds) || !input.orderIds.length || input.orderIds.length > 500
        || input.orderIds.some(v => typeof v !== "string") || new Set(input.orderIds).size !== input.orderIds.length)
        throw new SupplierBatchError("Select between 1 and 500 distinct direct orders.", 400);
      const orders = input.orderIds.map(orderId => data.all.find((o: any) => o.id === orderId));
      if (orders.some(o => !o || !exportableDirect(o))) throw new SupplierBatchError("One or more selected orders are no longer eligible direct orders. Refresh and select again.");
      const vendor = await getActiveWholesaleVendor();
      for (const o of orders) {
        const [address] = await tx.select({
          name: ordersTable.shippingName, address: ordersTable.shippingAddress, city: ordersTable.shippingCity,
          postcode: ordersTable.shippingPostcode, country: ordersTable.shippingCountry,
          email: ordersTable.shippingEmail, phone: ordersTable.shippingPhone,
        }).from(ordersTable).where(eq(ordersTable.id, o.id));
        const snap = snapshotOrder(o);
        const country = normalizeToCode(address.country ?? "");
        const region = vendor && (pickRegionForCountry(vendor, COUNTRY_CODE_TO_NAME[country]) ?? pickRegionForCountry(vendor, country));
        const max = vendor && Number(vendor.maxKitsPerPackage) > 0 ? Number(vendor.maxKitsPerPackage) : packageLimit;
        const prices: number[] = []; let remaining = snap.kits, fallback = false;
        while (remaining > 0) {
          const qty = Math.min(remaining, max);
          const price = vendor && region ? calcPackageShipping(vendor, region.region, qty) : null;
          if (price === null) fallback = true;
          prices.push(price ?? 70); remaining -= qty;
        }
        blocks.push({ title: `Order no. ${o.code} (${o.telegramUsername}) — Direct`, recipient: o.telegramUsername,
          contact: { ...address, name: address.name ?? "", address: [address.address, address.city, address.postcode].filter(Boolean).join("\n"),
            country, email: address.email ?? "", phone: address.phone ?? "" },
          orders: [snap], packagePrices: prices,
          packageNote: fallback ? "FS3 fallback: $70 per package (no calculable vendor region)" : "Active wholesale vendor regional tiers",
        });
      }
    }
    const text = supplierTxt(blocks, costs);
    await audit(tx, id, actor.username, "txt_exported", { batchId: input.batchId ?? null, orderIds: blocks.flatMap(b => b.orders.map(o => o.id)) });
    return text;
  }, database);
}
/** Used by HTTP/background reconciliation. Network delivery is a separate worker. */
export async function reconcileSupplierGroup(id: string, database = db) {
  return locked(id, null, async (tx, group) => {
    const current = await state(tx, group);
    if (id === "5ZZ87" || !current.config.enabled || !current.config.regions.some(r => r.autoPrepare)) return current;
    const data = await load(tx, id);
    const { queues } = collectSupplierQueues(data);
    let sequence = Math.max(0, ...data.history.map((b: any) => b.sequence)), prepared = 0;
    for (const region of data.config.regions.filter(r => r.autoPrepare)) {
      let queue = queues.get(region.id) ?? [];
      while (queue.length) {
        const proposal = propose(queue, region.targetKits, false, region.hardLimitKits);
        if (!proposal.ready || !proposal.orders.length) break;
        assertBatchHardLimit(proposal.kits, region);
        await assertNoActiveRefunds(tx, proposal.orders.map(o => o.id));
        const batchId = randomUUID();
        const reference = regionalBatchReference(`GB-${id.slice(0, 8)} / ${String(++sequence).padStart(3, "0")}`, region);
        const token = fingerprint({ version: data.stored?.version ?? 0, region, orders: proposal.orders, automatic: true });
        await tx.insert(batches).values({ id: batchId, groupBuyId: id, sequence, reference, previewToken: token,
          state: "prepared", snapshot: { ...proposal, region, token, readyAt: new Date().toISOString() }, createdBy: "supplier-batch-auto" });
        await tx.insert(allocations).values(proposal.orders.map(o => ({ orderId: o.id, batchId })));
        await audit(tx, id, "supplier-batch-auto", "auto_prepared", {
          batchId, reference, orderIds: proposal.orders.map(o => o.id), kits: proposal.kits,
        });
        const assigned = new Set(proposal.orders.map(o => o.id));
        queue = queue.filter(o => !assigned.has(o.id));
        prepared++;
      }
    }
    // Reservations and audit are atomic; no customer order, payment or supplier placement is changed.
    return prepared ? state(tx, group) : current;
  }, database);
}
