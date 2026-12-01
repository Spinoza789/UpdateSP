import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  db, ordersTable, orderLineItemsTable, groupBuyProductsTable, productsTable, orderNotesTable,
  gbHalfKitClaimsTable, gbSupplierAllocationsTable, gbSupplierBatchesTable, gbSupplierEventsTable, auditLogsTable,
} from "@workspace/db";
import { locked } from "./supplier-batches";
import { type UpdateActor } from "./group-buy-updates-model";
import { fingerprint, regionalBatchReference, snapshotOrder, SupplierBatchError } from "./supplier-batches-model";
import { planStockSwap, acknowledgedStockSwap } from "./supplier-stock-swap-model";
import { refreshedOrderSnapshot } from "./supplier-batch-refresh-model";
import { assertNoActiveRefund } from "./refund-mutation-guard";
import { assertGroupStock, GroupStockError } from "./group-buy-stock";
import { wholeSnapshot } from "./supplier-batch-additions";

function permissions(group: any) {
  if (!group.organiserOrderEditEnabled || !group.organiserCanEditQuantities) {
    throw new SupplierBatchError("Order editing and quantity editing must both be enabled for a stock swap.", 403);
  }
}

async function preview(tx: any, group: any, orderId: string, input: any) {
  permissions(group);
  const [order] = await tx.select().from(ordersTable).where(and(
    eq(ordersTable.id, orderId), eq(ordersTable.groupBuyId, group.id), isNull(ordersTable.deletedAt),
  )).for("update");
  if (!order) throw new SupplierBatchError("Order not found.", 404);
  await assertNoActiveRefund(tx, orderId);
  const [allocation] = await tx.select().from(gbSupplierAllocationsTable).where(eq(gbSupplierAllocationsTable.orderId, orderId));
  if (!allocation) throw new SupplierBatchError("This order is no longer allocated to a supplier batch. Reload before editing.");
  const related = await tx.select().from(gbSupplierBatchesTable).where(and(
    eq(gbSupplierBatchesTable.groupBuyId, group.id), inArray(gbSupplierBatchesTable.state, ["prepared", "ordered"]),
    sql`${gbSupplierBatchesTable.snapshot}->'orders' @> ${JSON.stringify([{ id: orderId }])}::jsonb`,
  ));
  const batch = related.find((b: any) => b.id === allocation.batchId);
  const supplierOrder = batch?.snapshot.orders.find((o: any) => o.id === orderId);
  if (!batch || related.length !== 1 || supplierOrder?.fullOrder) {
    throw new SupplierBatchError("Split or inconsistent supplier allocations require Admin review before swapping products.");
  }
  const previousSwaps = await tx.select().from(gbSupplierEventsTable).where(and(
    eq(gbSupplierEventsTable.groupBuyId, group.id), eq(gbSupplierEventsTable.kind, "stock_swap"),
    sql`${gbSupplierEventsTable.detail}->>'orderId' = ${orderId}`,
  )).orderBy(asc(gbSupplierEventsTable.createdAt), asc(gbSupplierEventsTable.id));
  // Never lose or offset an unresolved refund by making another unrelated change.
  if (previousSwaps.some((e: any) => Number(e.detail.refundDue) > 0)) {
    throw new SupplierBatchError("This order already has a stock-swap refund recorded. Ask Admin to reconcile that refund before another swap.");
  }
  const existing = await tx.select().from(orderLineItemsTable).where(eq(orderLineItemsTable.orderId, orderId))
    .orderBy(asc(orderLineItemsTable.id)).for("update");
  const liveOrder = { ...order, lineItems: existing };
  if (!acknowledgedStockSwap(batch, liveOrder, previousSwaps)
    && fingerprint(refreshedOrderSnapshot(liveOrder, wholeSnapshot(supplierOrder))) !== fingerprint(wholeSnapshot(supplierOrder))) {
    throw new SupplierBatchError("This order already has unreviewed changes against its supplier batch. Resolve those changes before confirming a swap.");
  }
  const catalogue = await tx.select({
    productId: productsTable.id, productName: productsTable.name, price: productsTable.price,
    priceOverride: groupBuyProductsTable.priceOverride, feePerKit: groupBuyProductsTable.feePerKit,
    chargeFullFeeOnHalfKit: groupBuyProductsTable.chargeFullFeeOnHalfKit,
    halfKitEnabled: productsTable.halfKitEnabled, maxPerCustomer: groupBuyProductsTable.maxPerCustomer,
    groupActive: groupBuyProductsTable.active, productActive: productsTable.active,
  }).from(groupBuyProductsTable).innerJoin(productsTable, eq(productsTable.id, groupBuyProductsTable.productId))
    .where(eq(groupBuyProductsTable.groupBuyId, group.id));
  const claims = await tx.select().from(gbHalfKitClaimsTable).where(and(
    eq(gbHalfKitClaimsTable.orderId, orderId), eq(gbHalfKitClaimsTable.state, "active"),
  ));
  const plan = planStockSwap(order, existing, input.lineItems, catalogue, group, claims.map((c: any) => c.lineItemId));
  for (const line of plan.lines) {
    const old = existing.find((l: any) => l.id === line.id);
    if (old && Number(line.quantity) <= Number(old.quantity)) continue;
    const product = catalogue.find((p: any) => p.productId === line.productId);
    if (!product || (product.halfKitEnabled === false && Number(line.quantity) % 1)
      || (product.maxPerCustomer != null && Number(line.quantity) > product.maxPerCustomer)) {
      throw new SupplierBatchError("A replacement exceeds the product's allowed quantity or half-kit setting.", 400);
    }
  }
  try { await assertGroupStock(tx, group.id, plan.lines, orderId); }
  catch (error) {
    if (error instanceof GroupStockError) throw new SupplierBatchError(error.message, error.status);
    throw error;
  }
  const token = fingerprint({ order, existing, batchId: batch.id, snapshot: batch.snapshot, input: input.lineItems,
    plan, currency: group.currency, actorScope: group.organiserId });
  const review = {
    token, reference: regionalBatchReference(batch.reference, batch.snapshot.region), orderCode: order.code,
    currency: group.currency ?? "USD", before: existing.map((l: any) => ({ productName: l.productName, quantity: Number(l.quantity) })),
    after: plan.lines.map(l => ({ productName: l.productName, quantity: Number(l.quantity) })),
    difference: plan.difference, amountDue: Number(plan.patch.amountDue), refundDue: plan.refundDue,
    grandTotal: Number(plan.patch.grandTotal),
  };
  return { order, existing, batch, supplierOrder, plan, review };
}

export async function previewStockSwap(groupId: string, orderId: string, actor: UpdateActor, body: any, database = db) {
  return locked(groupId, actor, async (tx, group) => (await preview(tx, group, orderId, body)).review, database);
}

export async function confirmStockSwap(groupId: string, orderId: string, actor: UpdateActor, body: any, database = db) {
  if (body?.confirm !== true || typeof body.token !== "string" || body.token.length > 128) {
    throw new SupplierBatchError("Review and explicitly confirm fulfilment from spare stock.", 400);
  }
  return locked(groupId, actor, async (tx, group) => {
    permissions(group);
    const eventId = `stock-swap:${fingerprint({ groupId, orderId, token: body.token, actor: actor.username })}`;
    const [replay] = await tx.select().from(gbSupplierEventsTable).where(and(
      eq(gbSupplierEventsTable.id, eventId), eq(gbSupplierEventsTable.groupBuyId, groupId),
    ));
    if (replay) return replay.detail.response;
    const { order, existing, batch, supplierOrder, plan, review } = await preview(tx, group, orderId, body);
    if (review.token !== body.token) throw new SupplierBatchError("The order, prices or batch changed. Review a fresh stock-swap preview.");
    await tx.update(gbHalfKitClaimsTable).set({ paidAt: new Date() }).where(and(
      eq(gbHalfKitClaimsTable.orderId, orderId), eq(gbHalfKitClaimsTable.state, "active"), isNull(gbHalfKitClaimsTable.paidAt),
    ));
    // The monetary/group mutex also serializes against dispatch/refund/payment writers.
    const ids = new Set(plan.lines.map(l => l.id));
    for (const old of existing) if (!ids.has(old.id)) {
      await tx.delete(orderLineItemsTable).where(and(eq(orderLineItemsTable.id, old.id), eq(orderLineItemsTable.orderId, orderId)));
    }
    const oldIds = new Set(existing.map((l: any) => l.id));
    for (const line of plan.lines) {
      if (oldIds.has(line.id)) {
        await tx.update(orderLineItemsTable).set({ quantity: line.quantity, lineTotal: line.lineTotal })
          .where(and(eq(orderLineItemsTable.id, line.id), eq(orderLineItemsTable.orderId, orderId)));
      } else {
        line.id = randomUUID();
        await tx.insert(orderLineItemsTable).values({ ...line, orderId });
      }
    }
    const [saved] = await tx.update(ordersTable).set({ ...plan.patch, updatedAt: new Date() })
      .where(eq(ordersTable.id, orderId)).returning();
    const lineItems = plan.lines.map(l => ({ ...l, quantity: Number(l.quantity), unitPrice: Number(l.unitPrice), lineTotal: Number(l.lineTotal) }));
    const response = {
      ok: true, order: { id: saved.id, code: saved.code, status: saved.status, paymentStatus: saved.paymentStatus,
        adminNotes: saved.adminNotes, trackingNumber: saved.trackingNumber, trackingNumbers: saved.trackingNumbers,
        paymentTxHash: saved.paymentTxHash, paymentTxHashes: saved.paymentTxHashes,
        grandTotal: Number(saved.grandTotal), productSubtotal: Number(saved.productSubtotal),
        amountDue: Number(saved.amountDue), balancePaymentStatus: saved.balancePaymentStatus, lineItems },
      stockSwap: review, paymentRequest: { requested: false, reason: "stock_swap_net_difference" },
    };
    const detail = {
      actor: actor.username, batchId: batch.id, reference: review.reference, orderId, code: order.code,
      currency: review.currency,
      previousBalancePayment: order.balanceTxHash ? {
        txHash: order.balanceTxHash, status: order.balancePaymentStatus,
        confirmedAt: order.balanceConfirmedAt, network: order.balanceCryptoNetwork,
      } : null,
      supplierOrderHash: fingerprint(wholeSnapshot(supplierOrder)), before: snapshotOrder({ ...order, lineItems: existing }),
      after: snapshotOrder({ ...saved, lineItems: plan.lines }), refundDue: plan.refundDue, difference: plan.difference, response,
    };
    await tx.insert(gbSupplierEventsTable).values({ id: eventId, groupBuyId: groupId, kind: "stock_swap", detail });
    await tx.insert(auditLogsTable).values({ type: "change", level: "info", action: "supplier_batch_stock_swap",
      message: "Organiser confirmed replacement products from spare stock; supplier purchase unchanged", metadata: { groupBuyId: groupId, ...detail, response: undefined } });
    await tx.insert(orderNotesTable).values({
      id: `stock-swap-note:${randomUUID()}`, orderId, author: actor.username,
      body: `Confirmed stock swap · ${review.reference} · @${actor.username}\nSupplier purchase unchanged; replacement fulfilled from spares.\n`
        + `Before: ${review.before.map((l: any) => `${l.productName} × ${l.quantity}`).join(", ")}\n`
        + `After: ${review.after.map((l: any) => `${l.productName} × ${l.quantity}`).join(", ")}\n`
        + (order.balanceTxHash ? `Previous balance payment retained in swap history: ${order.balanceTxHash}\n` : "")
        + (plan.refundDue > 0 ? `Refund due: ${review.currency} ${plan.refundDue.toFixed(2)} — not yet paid.`
          : `Additional balance due: ${review.currency} ${review.amountDue.toFixed(2)}.`),
    });
    return response;
  }, database);
}
