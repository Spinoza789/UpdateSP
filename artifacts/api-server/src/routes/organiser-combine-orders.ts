import { Router, type IRouter } from "express";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  db, groupBuysTable, ordersTable, orderLineItemsTable, orderNotesTable, orderMessagesTable,
} from "@workspace/db";
import { requireOrganiser } from "../middleware/require-organiser";
import { writeLog } from "../lib/audit-log";
import { ACTIVE_REFUND_STATUSES } from "../lib/refund-mutation-guard";
import { ensureAdditionReferences } from "../lib/addition-order-references";
import {
  COMBINE_DELIVERY_FIELDS, MERGED_ORDER_MARKER, mergeLineItems, mergeOrderMoney, planCombine, type CombineOrderFacts, type CombinePlan,
} from "../lib/gb-combine-orders";

const router: IRouter = Router();
class CombineError extends Error {
  constructor(message: string, readonly status: number, readonly reasons: string[] = []) { super(message); }
}
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Everything else in the database that depends on these orders, read inside the caller's transaction. */
async function orderFacts(tx: Tx, orders: Array<typeof ordersTable.$inferSelect>): Promise<Map<string, CombineOrderFacts>> {
  const ids = orders.map(order => order.id);
  const idList = sql.join(ids.map(id => sql`${id}`), sql`, `);
  const active = sql.join(ACTIVE_REFUND_STATUSES.map(status => sql`${status}`), sql`, `);
  const result = await tx.execute(sql`
    SELECT o.id,
      EXISTS (SELECT 1 FROM gb_supplier_allocations a WHERE a.order_id = o.id) AS allocation,
      EXISTS (SELECT 1 FROM gb_half_kit_claims c WHERE c.order_id = o.id AND c.state = 'active') AS half_kit,
      EXISTS (SELECT 1 FROM group_buy_refunds r WHERE r.order_id = o.id) AS refund,
      EXISTS (SELECT 1 FROM group_buy_refunds r WHERE r.order_id = o.id AND r.status IN (${active})) AS active_refund,
      (EXISTS (SELECT 1 FROM order_invoices i WHERE i.order_id = o.id)
        OR EXISTS (SELECT 1 FROM group_buy_coa_requests q WHERE q.order_id = o.id)
        OR EXISTS (SELECT 1 FROM group_buy_order_revisions v WHERE v.order_id = o.id)
        OR EXISTS (SELECT 1 FROM order_dispatch_images d WHERE d.order_id = o.id)) AS attached,
      EXISTS (SELECT 1 FROM orders child WHERE child.addition_of_order_id = o.id AND child.deleted_at IS NULL) AS additions
    FROM orders o WHERE o.id IN (${idList})`);
  const flags = new Map((result.rows as any[]).map(row => [String(row.id), row]));
  return new Map(orders.map(order => {
    const row = flags.get(order.id) ?? {};
    return [order.id, {
      id: order.id, code: order.code, groupBuyId: order.groupBuyId, telegramUsername: order.telegramUsername,
      deletedAt: order.deletedAt, status: order.status, orderType: order.orderType, sharedOrderId: order.sharedOrderId,
      additionOfOrderId: order.additionOfOrderId || null, paymentStatus: order.paymentStatus,
      balancePaymentStatus: order.balancePaymentStatus, trackingNumber: order.trackingNumber,
      hasSupplierAllocation: row.allocation === true, hasHalfKitClaim: row.half_kit === true, hasRefund: row.refund === true,
      hasActiveRefund: row.active_refund === true, hasAttachedRecords: row.attached === true, hasAdditions: row.additions === true,
      delivery: Object.fromEntries(COMBINE_DELIVERY_FIELDS.map(field => [field, order[field]])),
    } satisfies CombineOrderFacts];
  }));
}

/** The whole combine, run inside the caller's transaction so a failure (or a dry run) leaves nothing behind. */
export async function combineOrdersInTransaction(tx: Tx, { gbId, keptId, otherOrderId, confirm, expectedMode, actor }: {
  gbId: string; keptId: string; otherOrderId: string; confirm: unknown; expectedMode: unknown;
  actor: { telegramUsername: string; isAdmin?: boolean };
}) {
    // Lock the group first, then both orders in a stable order, matching the other money-changing routes.
    const [group] = await tx.select({
      id: groupBuysTable.id, name: groupBuysTable.name, currency: groupBuysTable.currency,
      editEnabled: groupBuysTable.organiserOrderEditEnabled, canEditQuantities: groupBuysTable.organiserCanEditQuantities,
    }).from(groupBuysTable)
      .where(actor.isAdmin ? eq(groupBuysTable.id, gbId)
        : and(eq(groupBuysTable.id, gbId), eq(groupBuysTable.organiserId, actor.telegramUsername))).for("update");
    if (!group) throw new CombineError("Group buy not found", 404);
    if (!actor.isAdmin && !group.editEnabled) {
      throw new CombineError("Order editing is not enabled for this group buy. An admin must enable it first.", 403);
    }
    const orders = await tx.select().from(ordersTable)
      .where(and(eq(ordersTable.groupBuyId, gbId), inArray(ordersTable.id, [keptId, otherOrderId])))
      .orderBy(asc(ordersTable.id)).for("update");
    const kept = orders.find(order => order.id === keptId), other = orders.find(order => order.id === otherOrderId);
    if (!kept || !other) throw new CombineError("One of the orders was not found in this group buy.", 404);

    const facts = await orderFacts(tx, [kept, other]);
    let plan: CombinePlan = planCombine(facts.get(kept.id)!, facts.get(other.id)!);
    // Moving items needs the same permission as editing an order's products.
    if (plan.mode === "merge" && !actor.isAdmin && !group.canEditQuantities) {
      plan = { mode: "link", reasons: ["Product editing is not enabled for this group buy, so items cannot be moved between orders."] };
    }
    const summary = {
      mode: plan.mode, reasons: plan.reasons, currency: group.currency,
      kept: { id: kept.id, code: kept.code, total: Number(kept.grandTotal) },
      other: { id: other.id, code: other.code, total: Number(other.grandTotal) },
    };
    if (plan.mode === "blocked") throw new CombineError(plan.reasons[0] ?? "These orders cannot be combined.", 409, plan.reasons);
    if (confirm !== true) return { ...summary, done: false };
    // What the organiser confirmed must still be what will happen.
    if (expectedMode !== plan.mode) {
      throw new CombineError("These orders changed while you were reviewing them. Check the details and try again.", 409, plan.reasons);
    }

    const now = new Date();
    const stamp = `@${actor.telegramUsername} · ${now.toISOString()}`;
    if (plan.mode === "link") {
      // Presentation only: the other order is shown as an add-on under the kept order's number.
      const linked = await tx.update(ordersTable).set({ additionOfOrderId: kept.id })
        .where(and(eq(ordersTable.id, other.id), sql`NULLIF(${ordersTable.additionOfOrderId}, '') IS NULL`))
        .returning({ id: ordersTable.id });
      if (linked.length !== 1) throw new CombineError("That order could not be linked. Refresh and try again.", 409);
      await ensureAdditionReferences(tx, kept.id, [other.id]);
      await tx.insert(orderNotesTable).values([
        { id: `combine:${randomUUID()}`, orderId: kept.id, author: actor.telegramUsername, createdAt: now,
          body: `Order #${other.code} linked to this order as an add-on (items, payments and batches unchanged) · ${stamp}` },
        { id: `combine:${randomUUID()}`, orderId: other.id, author: actor.telegramUsername, createdAt: now,
          body: `Linked as an add-on of order #${kept.code} · ${stamp}` },
      ]);
      return { ...summary, done: true };
    }

    // ── Full merge ──
    const lines = await tx.select().from(orderLineItemsTable).where(inArray(orderLineItemsTable.orderId, [kept.id, other.id]));
    const linePlan = mergeLineItems(lines.filter(line => line.orderId === kept.id), lines.filter(line => line.orderId === other.id));
    for (const update of linePlan.updates) {
      await tx.update(orderLineItemsTable).set({ quantity: update.quantity, lineTotal: update.lineTotal }).where(eq(orderLineItemsTable.id, update.id));
    }
    if (linePlan.move.length) await tx.update(orderLineItemsTable).set({ orderId: kept.id }).where(inArray(orderLineItemsTable.id, linePlan.move));
    if (linePlan.remove.length) await tx.delete(orderLineItemsTable).where(inArray(orderLineItemsTable.id, linePlan.remove));

    const merged = mergeOrderMoney(kept, other);
    const customerNotes = [kept.notes, other.notes ? `(from order #${other.code}) ${other.notes}` : null].filter(Boolean).join("\n") || null;
    const updated = await tx.update(ordersTable).set({
      productSubtotal: merged.productSubtotal, deliveryPrice: merged.deliveryPrice, vendorShipping: merged.vendorShipping,
      tip: merged.tip, testingContribution: merged.testingContribution, adminFee: merged.adminFee,
      adminAdjustmentFee: merged.adminAdjustmentFee, kitFees: merged.kitFees, organiserFee: merged.organiserFee,
      couponDiscount: merged.couponDiscount, grandTotal: merged.grandTotal, creditsApplied: merged.creditsApplied,
      amountDue: merged.amountDue, balancePaymentStatus: merged.balancePaymentStatus,
      paymentTxHash: merged.paymentTxHash, paymentTxHashes: merged.paymentTxHashes,
      // A changed balance or unpaid total needs a fresh quote; a stale locked amount would under-charge.
      ...(Number(merged.amountDue) !== Number(kept.amountDue ?? 0) ? { balanceCryptoQuote: null } : {}),
      ...(merged.resetPaymentLock ? { paymentUsdAmount: null } : {}),
      ...(!kept.paymentScreenshot && other.paymentScreenshot ? { paymentScreenshot: other.paymentScreenshot } : {}),
      notes: customerNotes,
    }).where(and(eq(ordersTable.id, kept.id), sql`${ordersTable.deletedAt} IS NULL`)).returning({ id: ordersTable.id });
    if (updated.length !== 1) throw new CombineError("The order could not be updated. Refresh and try again.", 409);

    // Keep the conversation and staff history with the surviving order.
    await tx.update(orderNotesTable).set({ orderId: kept.id }).where(eq(orderNotesTable.orderId, other.id));
    await tx.update(orderMessagesTable).set({ orderId: kept.id }).where(eq(orderMessagesTable.orderId, other.id));
    const retired = await tx.update(ordersTable).set({ deletedAt: now, deletedBy: `${MERGED_ORDER_MARKER}:${kept.id}` })
      .where(and(eq(ordersTable.id, other.id), sql`${ordersTable.deletedAt} IS NULL`)).returning({ id: ordersTable.id });
    if (retired.length !== 1) throw new CombineError("The other order could not be retired. Refresh and try again.", 409);
    await tx.insert(orderNotesTable).values({
      id: `combine:${randomUUID()}`, orderId: kept.id, author: actor.telegramUsername, createdAt: now,
      body: `Order #${other.code} (${group.currency} ${Number(other.grandTotal).toFixed(2)}) merged into this order. Items and payments moved; `
        + `totals added together (${group.currency} ${Number(kept.grandTotal).toFixed(2)} → ${group.currency} ${merged.grandTotal}) · ${stamp}`,
    });
    return { ...summary, done: true, newTotal: Number(merged.grandTotal), amountDue: Number(merged.amountDue) };
}

// POST /api/organiser/group-buys/:gbId/orders/:orderId/combine
// Combines another of the same customer's orders into :orderId (the order that is kept).
// Without `confirm` it only reports what would happen; nothing is written.
router.post("/organiser/group-buys/:gbId/orders/:orderId/combine", requireOrganiser, async (req, res) => {
  const gbId = String(req.params.gbId), keptId = String(req.params.orderId);
  const { otherOrderId, confirm, expectedMode } = (req.body ?? {}) as { otherOrderId?: unknown; confirm?: unknown; expectedMode?: unknown };
  if (typeof otherOrderId !== "string" || !otherOrderId.trim() || otherOrderId.length > 200) {
    res.status(400).json({ error: "Choose the order to combine." }); return;
  }
  const actor = req.organiser!;
  if (actor.isAdmin && actor.adminGbId !== gbId) {
    res.status(403).json({ error: "This Admin session is scoped to a different group buy." }); return;
  }
  try {
    const outcome = await db.transaction(tx => combineOrdersInTransaction(tx, { gbId, keptId, otherOrderId, confirm, expectedMode, actor }));

    if (outcome.done) {
      writeLog("order", "info", outcome.mode === "merge" ? "organiser_merged_orders" : "organiser_linked_orders",
        `Organiser @${actor.telegramUsername} ${outcome.mode === "merge" ? "merged" : "linked"} order #${outcome.other.code} into #${outcome.kept.code}`,
        { gbId, keptOrderId: outcome.kept.id, otherOrderId: outcome.other.id, mode: outcome.mode },
        (req.ip ?? "unknown") as string).catch(() => {});
    }
    res.json({ ok: true, ...outcome });
  } catch (error) {
    if (error instanceof CombineError) { res.status(error.status).json({ error: error.message, reasons: error.reasons }); return; }
    console.error("[organiser-combine-orders]", error instanceof Error ? error.message : "Combine failed");
    res.status(500).json({ error: "The orders could not be combined. Nothing was changed." });
  }
});

export default router;
