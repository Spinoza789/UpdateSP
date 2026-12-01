import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
vi.mock("./telegram", () => ({
  notifyUserFull: vi.fn(async () => ({ok:true})),
  sendAdminMessageFull: vi.fn(async () => ({ok:true,chatId:"synthetic-admin-chat"})),
}));
vi.mock("./refund-notifications", async importOriginal => ({
  ...await importOriginal<typeof import("./refund-notifications")>(),
  drainRefundAudits: vi.fn(async () => 0), drainRefundNotifications: vi.fn(async () => 0),
}));

// Only synthetic, isolated fixtures; never mutate a real member's orders.
describe.skipIf(process.env.SUPPLIER_BATCH_DB_TESTS !== "1")("regional supplier batches / PostgreSQL transactions", () => {
  let store: any, api: any, protect: any;
  const fixtures: string[] = [];
  const swapProducts: string[] = [];
  const refundAccounts: string[] = [];
  const admin = { username: "synthetic-admin", admin: true };
  beforeAll(async () => {
    store = await import("@workspace/db");
    api = await import("./supplier-batches");
    protect = await import("./supplier-batch-protection");
  });
  afterEach(async () => {
    for (const id of fixtures.splice(0)) {
      await store.db.transaction(async (tx: any) => {
        await tx.delete(store.telegramMessageLogsTable).where(sql`${store.telegramMessageLogsTable.eventKey} IN
          (SELECT 'supplier-ready:' || id FROM gb_supplier_events WHERE group_buy_id = ${id})`);
        await tx.delete(store.auditLogsTable).where(sql`${store.auditLogsTable.metadata}->>'groupBuyId' = ${id}`);
        await tx.delete(store.gbSupplierAllocationsTable).where(sql`${store.gbSupplierAllocationsTable.batchId} IN
          (SELECT id FROM gb_supplier_batches WHERE group_buy_id = ${id})`);
        await tx.delete(store.gbSupplierShipmentsTable).where(sql`${store.gbSupplierShipmentsTable.batchId} IN
          (SELECT id FROM gb_supplier_batches WHERE group_buy_id = ${id})`);
        for (const table of [store.groupBuyRefundNotificationsTable, store.groupBuyRefundTransitionOutboxTable,
          store.groupBuyRefundTxClaimsTable, store.groupBuyRefundAttemptsTable, store.creditTransactionsTable]) {
          await tx.delete(table).where(sql`${table.refundId} IN (SELECT id FROM group_buy_refunds WHERE group_buy_id = ${id})`);
        }
        await tx.delete(store.groupBuyRefundsTable).where(eq(store.groupBuyRefundsTable.groupBuyId, id));
        await tx.delete(store.ordersTable).where(eq(store.ordersTable.groupBuyId, id));
        await tx.delete(store.groupBuysTable).where(eq(store.groupBuysTable.id, id));
      });
    }
    for (const username of refundAccounts.splice(0)) await store.db.delete(store.accountsTable).where(eq(store.accountsTable.telegramUsername, username));
    for (const id of swapProducts.splice(0)) await store.db.delete(store.productsTable).where(eq(store.productsTable.id, id));
  });
  async function fixture(qtys = [95, 10, 20], routes: Record<string, unknown>[] = [], telegramAlerts = false) {
    const id = randomUUID(); fixtures.push(id);
    await store.db.insert(store.groupBuysTable).values({ id, name: "Synthetic regional batching test", status: "draft", currency: "USD", organiserId: "synthetic-organiser", organiserCanEditStatus: true });
    const ids: string[] = [];
    for (let k = 0; k < qtys.length; k++) {
      const oid = randomUUID(); ids.push(oid);
      await store.db.insert(store.ordersTable).values({
        id: oid, code: `test-${k}`, telegramUsername: `synthetic-${k}`, deliveryMethod: "Synthetic",
        productSubtotal: String(qtys[k] * 10), grandTotal: String(qtys[k] * 10),
        groupBuyId: id, shippingCountry: "Italy", paymentStatus: "confirmed", paymentConfirmedAt: new Date(2026, 0, 1 + k),
        ...routes[k],
      });
      await store.db.insert(store.orderLineItemsTable).values({
        id: randomUUID(), orderId: oid, productId: "synthetic-product", productName: "Synthetic product",
        quantity: String(qtys[k]), unitPrice: "10", lineTotal: String(qtys[k] * 10),
      });
    }
    const result = await api.saveSupplierConfig(id, admin, {expectedVersion: 0, config: {enabled:true,telegramAlerts,regions:[{id:"eu",name:"EU",countries:["IT","DE"],targetKits:100}]}});
    return {id, ids, result};
  }
  it.each(["prepared", "ordered"])("confirms spare-stock swaps without rewriting or requeuing a %s supplier purchase", async batchState => {
    const swaps = await import("./supplier-stock-swaps");
    const f = await fixture([100], [{ balanceTxHash: "synthetic-previous-balance",
      balancePaymentStatus: "confirmed", balanceConfirmedAt: new Date("2026-01-02") }]);
    await store.db.update(store.groupBuysTable).set({ organiserOrderEditEnabled: true, organiserCanEditQuantities: true })
      .where(eq(store.groupBuysTable.id, f.id));
    let view = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: f.result.proposals[0].token });
    if (batchState === "ordered") view = await api.orderSupplierBatch(f.id, view.batches[0].id, admin, { confirm: true });
    const batch = view.batches[0], productId = randomUUID();
    swapProducts.push(productId);
    await store.db.insert(store.productsTable).values({ id: productId, name: "Synthetic spare replacement", price: "11", stock: 1000 });
    await store.db.insert(store.groupBuyProductsTable).values({ id: randomUUID(), groupBuyId: f.id, productId, active: true });
    const [line] = await store.db.select().from(store.orderLineItemsTable).where(eq(store.orderLineItemsTable.orderId, f.ids[0]));
    const input = { lineItems: [{ id: line.id, quantity: 0 }, { productId, quantity: 100 }] };
    const actor = { username: "synthetic-organiser", admin: false };
    const beforeBatch = (await store.db.select().from(store.gbSupplierBatchesTable).where(eq(store.gbSupplierBatchesTable.id, batch.id)))[0];
    const allocations = await store.db.select().from(store.gbSupplierAllocationsTable).where(eq(store.gbSupplierAllocationsTable.orderId, f.ids[0]));
    await expect(swaps.previewStockSwap(f.id, f.ids[0], { username: "outsider", admin: false }, input)).rejects.toThrow(/manage/i);
    const preview = await swaps.previewStockSwap(f.id, f.ids[0], actor, input);
    expect(preview).toMatchObject({ difference: 100, amountDue: 100, refundDue: 0 });
    await expect(swaps.confirmStockSwap(f.id, f.ids[0], actor, { ...input, token: preview.token })).rejects.toThrow(/confirm/i);
    await expect(swaps.confirmStockSwap(f.id, f.ids[0], actor, { ...input, token: "stale", confirm: true })).rejects.toThrow(/changed/i);
    await store.db.update(store.productsTable).set({ price: "12" }).where(eq(store.productsTable.id, productId));
    await expect(swaps.confirmStockSwap(f.id, f.ids[0], actor, { ...input, token: preview.token, confirm: true })).rejects.toThrow(/changed/i);
    expect(await store.db.select().from(store.orderLineItemsTable).where(eq(store.orderLineItemsTable.orderId, f.ids[0]))).toEqual([line]);
    await store.db.update(store.productsTable).set({ price: "11" }).where(eq(store.productsTable.id, productId));
    await store.db.update(store.groupBuysTable).set({ organiserCanEditQuantities: false }).where(eq(store.groupBuysTable.id, f.id));
    await expect(swaps.confirmStockSwap(f.id, f.ids[0], actor, { ...input, token: preview.token, confirm: true })).rejects.toThrow(/enabled/i);
    await store.db.update(store.groupBuysTable).set({ organiserCanEditQuantities: true }).where(eq(store.groupBuysTable.id, f.id));
    const result = await swaps.confirmStockSwap(f.id, f.ids[0], actor, { ...input, token: preview.token, confirm: true });
    expect(result.order).toMatchObject({ grandTotal: 1100, amountDue: 100, paymentStatus: "confirmed", balancePaymentStatus: "unpaid" });
    expect(result.order.lineItems).toHaveLength(1);
    expect(result.order.lineItems[0]).toMatchObject({ productName: "Synthetic spare replacement", quantity: 100 });
    const replay = await swaps.confirmStockSwap(f.id, f.ids[0], actor, { ...input, token: preview.token, confirm: true });
    expect(replay).toEqual(result);
    expect((await store.db.select().from(store.gbSupplierBatchesTable).where(eq(store.gbSupplierBatchesTable.id, batch.id)))[0]).toEqual(beforeBatch);
    expect(await store.db.select().from(store.gbSupplierAllocationsTable).where(eq(store.gbSupplierAllocationsTable.orderId, f.ids[0]))).toEqual(allocations);
    view = await api.supplierData(f.id, actor);
    expect(view.proposals.flatMap((p: any) => p.orders)).toHaveLength(0);
    expect(view.batches[0].exceptions).toEqual([]);
    expect(view.batches[0].stockSwaps).toHaveLength(1);
    if (batchState === "prepared") {
      await expect(api.previewSupplierBatchRefresh(f.id, batch.id, actor, { expectedBatchToken: batch.snapshot.token })).rejects.toThrow(/spare|swap/i);
      await expect(api.releaseSupplierBatch(f.id, batch.id, actor, { confirm: true, reason: "Synthetic test" })).rejects.toThrow(/spare|swap/i);
      // The original purchase may still be submitted; its snapshot must not
      // silently substitute the member's new spare-stock fulfilment products.
      view = await api.orderSupplierBatch(f.id, batch.id, admin, { confirm: true });
      expect(view.batches[0].snapshot).toEqual(beforeBatch.snapshot);
      expect(view.batches[0].state).toBe("ordered");
      const [currentOrder] = await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.id, f.ids[0]));
      expect(currentOrder).toMatchObject({ amountDue: "100.00", paymentStatus: "confirmed", grandTotal: "1100.00" });
    }
    const history = await store.db.select().from(store.gbSupplierEventsTable).where(and(
      eq(store.gbSupplierEventsTable.groupBuyId, f.id), eq(store.gbSupplierEventsTable.kind, "stock_swap"),
    ));
    expect(history).toHaveLength(1);
    expect(history[0].detail).toMatchObject({ actor: actor.username, batchId: batch.id, orderId: f.ids[0] });
    expect(history[0].detail.previousBalancePayment).toMatchObject({
      txHash: "synthetic-previous-balance", status: "confirmed",
    });
  });
  it.each([true, false])("manually prepares an under-target batch with explicit approval (admin=%s)", async (isAdmin) => {
    const f = await fixture([10, 5, 4, 3]);
    const actor = isAdmin ? admin : { username: "synthetic-organiser", admin: false };
    let view = await api.saveSupplierConfig(f.id, admin, {
      expectedVersion: f.result.version,
      config: { ...f.result.config, regions: [{ ...f.result.config.regions[0], targetKits: 50, autoPrepare: true }] },
    });
    view = await api.reconcileSupplierGroup(f.id);
    expect(view.batches).toHaveLength(0);
    const p = view.proposals[0];
    expect(p.kits).toBe(22);
    expect(p.ready).toBe(false);
    const beforeOrders = await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.groupBuyId, f.id));
    await expect(api.confirmSupplierBatch(f.id, actor, { regionId: "eu", token: p.token })).rejects.toThrow();
    await expect(api.confirmSupplierBatch(f.id, actor, { regionId: "eu", token: p.token, allowUnderTarget: "true" })).rejects.toThrow();
    await expect(api.confirmSupplierBatch(f.id, actor, { regionId: "eu", token: "stale", allowUnderTarget: true })).rejects.toThrow();
    view = await api.confirmSupplierBatch(f.id, actor, { regionId: "eu", token: p.token, allowUnderTarget: true });
    expect(view.batches).toHaveLength(1);
    expect(view.batches[0].state).toBe("prepared");
    expect(view.batches[0].snapshot.kits).toBe(22);
    expect(view.batches[0].snapshot.orders).toHaveLength(4);
    expect(view.config.regions[0].targetKits).toBe(50);
    const replay = await api.confirmSupplierBatch(f.id, actor, { regionId: "eu", token: p.token, allowUnderTarget: true });
    expect(replay.batches).toHaveLength(1);
    const afterOrders = await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.groupBuyId, f.id));
    expect(afterOrders).toEqual(beforeOrders);
    const preparedEvents = await store.db.select().from(store.gbSupplierEventsTable).where(eq(store.gbSupplierEventsTable.groupBuyId, f.id));
    expect(preparedEvents.find((e: any) => e.kind === "prepared").detail).toMatchObject({
      underTarget: true, kits: 22, targetKits: 50,
    });
  });
  it("does not let manual under-target approval create an empty batch", async () => {
    const f = await fixture([]);
    const p = f.result.proposals[0];
    await expect(api.confirmSupplierBatch(f.id, admin, {
      regionId: "eu", token: p.token, allowUnderTarget: true,
    })).rejects.toThrow();
  });
  it("fills open batches without allowing incomplete or stale preparation", async () => {
    const f = await fixture([19, 8, 6]);
    const model = await import("./supplier-batches-model");
    const original = model.regionalQueueProposals;
    // Exercise the scoped policy using synthetic orders, never the live group.
    const policy = vi.spyOn(model, "regionalQueueProposals").mockImplementation((id, queue, region) =>
      original(id === f.id ? "5ZZ87" : id, queue, region));
    try {
      let view = await api.saveSupplierConfig(f.id, admin, {
        expectedVersion: f.result.version,
        config: { ...f.result.config, regions: [{ ...f.result.config.regions[0], targetKits: 25, hardLimitKits: 25 }] },
      });
      expect(view.proposals.map((p: any) => [p.kits, p.ready])).toEqual([[25, true], [8, false]]);
      const full = view.proposals[0], incomplete = view.proposals[1];
      await expect(api.confirmSupplierBatch(f.id, admin, {
        regionId: "eu", token: incomplete.token,
      })).rejects.toThrow(/no longer ready/i);
      await expect(api.confirmSupplierBatch(f.id, admin, {
        regionId: "eu", token: incomplete.token, includeAll: true,
      })).rejects.toThrow(/no longer ready/i);
      await expect(api.confirmSupplierBatch(f.id, admin, {
        regionId: "eu", token: incomplete.token, allowUnderTarget: true,
      })).rejects.toThrow(/no longer ready/i);
      const beforeOrders = await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.groupBuyId, f.id));
      view = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: full.token });
      expect(view.batches[0].snapshot.orders.map((o: any) => o.id)).toEqual([f.ids[0], f.ids[2]]);
      expect(view.proposals[0].kits).toBe(8);
      const snapshot = view.batches[0].snapshot;
      const replay = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: full.token });
      expect(replay.batches).toHaveLength(1);
      expect(replay.batches[0].snapshot).toEqual(snapshot);
      await expect(api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: "stale-preview" })).rejects.toThrow(/changed/i);
      await expect(api.appendSupplierBatch(f.id, view.batches[0].id, admin, {
        regionId: "eu", token: view.proposals[0].token, expectedBatchToken: snapshot.token,
      })).rejects.toThrow(/prepared separately/i);
      const afterOrders = await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.groupBuyId, f.id));
      expect(afterOrders).toEqual(beforeOrders);
    } finally { policy.mockRestore(); }
  });
  it("completes and reopens submitted batches without changing orders, allocations or notifications", async () => {
    const f = await fixture([100]);
    let view = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: f.result.proposals[0].token });
    const batchId = view.batches[0].id;
    const organiser = { username: "synthetic-organiser", admin: false };
    await expect(api.setSupplierBatchCompletion(f.id, batchId, organiser, {
      confirm: true, completed: true, expectedCompletionId: null,
    })).rejects.toThrow(/submitted/i);
    view = await api.orderSupplierBatch(f.id, batchId, admin, { confirm: true });
    const beforeOrders = await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.groupBuyId, f.id));
    const beforeAllocations = await store.db.select().from(store.gbSupplierAllocationsTable).where(eq(store.gbSupplierAllocationsTable.batchId, batchId));
    const beforeEvents = await store.db.select().from(store.gbSupplierEventsTable).where(eq(store.gbSupplierEventsTable.groupBuyId, f.id));
    await expect(api.setSupplierBatchCompletion(f.id, batchId, { username: "outsider", admin: false }, {
      confirm: true, completed: true, expectedCompletionId: null,
    })).rejects.toThrow(/manage/i);
    await expect(api.setSupplierBatchCompletion(f.id, batchId, admin, { completed: true })).rejects.toThrow(/confirm/i);
    view = await api.setSupplierBatchCompletion(f.id, batchId, organiser, { confirm: true, completed: true, expectedCompletionId: null });
    expect(view.batches[0]).toMatchObject({ state: "ordered", completion: { completed: true, actor: organiser.username } });
    const completionId = view.batches[0].completion.id;
    expect((await api.supplierData(f.id, admin)).batches[0].completion.id).toBe(completionId);
    await expect(api.setSupplierBatchCompletion(f.id, batchId, admin, {
      confirm: true, completed: false, expectedCompletionId: null,
    })).rejects.toThrow(/changed/i);
    view = await api.setSupplierBatchCompletion(f.id, batchId, admin, { confirm: true, completed: false, expectedCompletionId: completionId });
    expect(view.batches[0]).toMatchObject({ state: "ordered", completion: { completed: false, actor: admin.username } });
    expect(await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.groupBuyId, f.id))).toEqual(beforeOrders);
    expect(await store.db.select().from(store.gbSupplierAllocationsTable).where(eq(store.gbSupplierAllocationsTable.batchId, batchId))).toEqual(beforeAllocations);
    const afterEvents = await store.db.select().from(store.gbSupplierEventsTable).where(eq(store.gbSupplierEventsTable.groupBuyId, f.id));
    expect(afterEvents.filter((e: any) => e.kind !== "completion")).toEqual(beforeEvents);
    expect(afterEvents.filter((e: any) => e.kind === "completion")).toHaveLength(2);
    expect(afterEvents.filter((e: any) => e.kind === "completion").every((e: any) => e.telegram !== "pending")).toBe(true);
    const other = await fixture([100]);
    await expect(api.setSupplierBatchCompletion(other.id, batchId, admin, {
      confirm: true, completed: true, expectedCompletionId: null,
    })).rejects.toThrow(/not found/i);
    const prepared = await api.confirmSupplierBatch(other.id, admin, { regionId: "eu", token: other.result.proposals[0].token });
    const releasedId = prepared.batches[0].id;
    await api.releaseSupplierBatch(other.id, releasedId, admin, { confirm: true, reason: "Synthetic release" });
    await expect(api.setSupplierBatchCompletion(other.id, releasedId, admin, {
      confirm: true, completed: true, expectedCompletionId: null,
    })).rejects.toThrow(/submitted/i);
  });
  it("automatically prepares consecutive full batches once, retaining whole orders and member statuses", async () => {
    const f = await fixture([20, 5, 25, 3]);
    const updated = await api.saveSupplierConfig(f.id, admin, { expectedVersion: f.result.version,
      config: { ...f.result.config, regions: [{ ...f.result.config.regions[0], targetKits: 25, hardLimitKits: 25, autoPrepare: true }] } });
    const results = await Promise.all([api.reconcileSupplierGroup(f.id), api.reconcileSupplierGroup(f.id)]);
    const view = await api.supplierData(f.id, admin);
    expect(view.batches).toHaveLength(2);
    expect(view.batches.map((b: any) => b.snapshot.kits)).toEqual([25, 25]);
    expect(view.batches.every((b: any) => b.state === "prepared" && b.createdBy === "supplier-batch-auto")).toBe(true);
    expect(view.proposals[0].kits).toBe(3);
    expect(new Set(view.batches.flatMap((b: any) => b.snapshot.orders.map((o: any) => o.id))).size).toBe(3);
    const orders = await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.groupBuyId, f.id));
    expect(orders.every((o: any) => o.status === "Submitted" && o.paymentStatus === "confirmed")).toBe(true);
    expect(orders.map((o: any) => Number(o.grandTotal)).sort((a: number, b: number) => a - b)).toEqual([30, 50, 200, 250]);
  });
  it("does not auto-prepare an underfilled hard-limited batch or skip the next whole order", async () => {
    const f = await fixture([24, 3, 1]);
    await api.saveSupplierConfig(f.id, admin, { expectedVersion: f.result.version,
      config: { ...f.result.config, regions: [{ ...f.result.config.regions[0], targetKits: 25, hardLimitKits: 25, autoPrepare: true }] } });
    const view = await api.reconcileSupplierGroup(f.id);
    expect(view.batches).toEqual([]);
    expect(view.proposals[0]).toMatchObject({ kits: 24, ready: false, limitBlocked: true, remainingKits: 4 });
  });
  it("keeps automatic preparation off by default and enforces caps on manual append", async () => {
    const f = await fixture([25, 1]);
    let view = await api.saveSupplierConfig(f.id, admin, { expectedVersion: f.result.version,
      config: { ...f.result.config, regions: [{ ...f.result.config.regions[0], targetKits: 25, hardLimitKits: 25 }] } });
    view = await api.reconcileSupplierGroup(f.id);
    expect(view.batches).toEqual([]);
    const p = view.proposals[0];
    view = await api.confirmSupplierBatch(f.id, admin, { regionId: p.region.id, token: p.token });
    const b = view.batches[0], next = view.proposals[0];
    await expect(api.appendSupplierBatch(f.id, b.id, admin, {
      regionId: next.region.id, token: next.token, expectedBatchToken: b.snapshot.token,
    })).rejects.toThrow(/hard limit/i);
    expect((await api.supplierData(f.id, admin)).batches[0].snapshot.kits).toBe(25);
  });
  it("automatic preparation excludes unpaid and direct-shipping orders", async () => {
    const f = await fixture([25, 25, 25], [
      { paymentStatus: "unpaid" },
      { routingType: "direct", directShippingRequested: true },
      {},
    ]);
    await api.saveSupplierConfig(f.id, admin, { expectedVersion: f.result.version,
      config: { ...f.result.config, regions: [{ ...f.result.config.regions[0], targetKits: 25, hardLimitKits: 25, autoPrepare: true }] } });
    const view = await api.reconcileSupplierGroup(f.id);
    expect(view.batches).toHaveLength(1);
    expect(view.batches[0].snapshot.orders.map((o: any) => o.id)).toEqual([f.ids[2]]);
  });
  it("cannot refresh an edited order into an over-limit batch", async () => {
    const f = await fixture([25]);
    let view = await api.saveSupplierConfig(f.id, admin, { expectedVersion: f.result.version,
      config: { ...f.result.config, regions: [{ ...f.result.config.regions[0], targetKits: 25, hardLimitKits: 25 }] } });
    view = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: view.proposals[0].token });
    const b = view.batches[0];
    await store.db.update(store.orderLineItemsTable).set({ quantity: "26", lineTotal: "260" })
      .where(eq(store.orderLineItemsTable.orderId, f.ids[0]));
    await store.db.update(store.ordersTable).set({ productSubtotal: "260", grandTotal: "260" })
      .where(eq(store.ordersTable.id, f.ids[0]));
    const preview = await api.previewSupplierBatchRefresh(f.id, b.id, admin, { expectedBatchToken: b.snapshot.token });
    expect(preview.canConfirm).toBe(false);
    expect(preview.blockers.some((v: any) => /hard limit/i.test(v.reason))).toBe(true);
    await expect(api.refreshSupplierBatch(f.id, b.id, admin, {
      expectedBatchToken: b.snapshot.token, token: preview.token, confirm: true,
    })).rejects.toThrow(/hard limit/i);
    expect((await api.supplierData(f.id, admin)).batches[0].snapshot.kits).toBe(25);
  });
  it("does not automatically prepare when supplier batching is disabled", async () => {
    const f = await fixture([25]);
    await api.saveSupplierConfig(f.id, admin, { expectedVersion: f.result.version,
      config: { ...f.result.config, enabled: false,
        regions: [{ ...f.result.config.regions[0], targetKits: 25, hardLimitKits: 25, autoPrepare: true }] } });
    expect((await api.reconcileSupplierGroup(f.id)).batches).toEqual([]);
  });
  it("completes a real credit refund and atomically releases its final unsubmitted allocation, without double credit", async () => {
    const f = await fixture([100]);
    const username = `refund-${randomUUID()}`; refundAccounts.push(username);
    await store.db.insert(store.accountsTable).values({ telegramUsername: username, passwordHash: "synthetic-no-login", credits: 0 });
    await store.db.update(store.ordersTable).set({ telegramUsername: username }).where(eq(store.ordersTable.id, f.ids[0]));
    await store.db.update(store.groupBuysTable).set({ cryptoRefundsEnabled: true }).where(eq(store.groupBuysTable.id, f.id));
    const data = await api.supplierData(f.id, admin), p = data.proposals[0];
    const prepared = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: p.token });
    const refund = await import("./group-buy-refund");
    // Processing alone is not evidence of vendor submission.
    await store.db.update(store.ordersTable).set({ status: "Processing" }).where(eq(store.ordersTable.id, f.ids[0]));
    const request = await refund.createRefundRequest(store.db, { accountId: username, orderId: f.ids[0], input: { method: "credit" } });
    const args = { refundId: request.id, username: admin.username, role: "admin" };
    const shipmentId = randomUUID();
    await store.db.insert(store.gbSupplierShipmentsTable).values({
      id: shipmentId, batchId: prepared.batches[0].id, createdBy: admin.username, label: "Legacy prepared parcel",
      requestKey: randomUUID(), requestHash: randomUUID(), receiptChecked: 1,
      contents: [{ orderId: f.ids[0], productId: "synthetic-product", quantity: 100 }],
    });
    await expect(refund.completeCreditRefund(store.db, args)).rejects.toThrow("refund_batch_receipt_checked");
    const [stillPending] = await store.db.select().from(store.groupBuyRefundsTable).where(eq(store.groupBuyRefundsTable.id, request.id));
    expect(stillPending.status).toBe("requested");
    await store.db.update(store.gbSupplierShipmentsTable).set({ receiptChecked: 0 }).where(eq(store.gbSupplierShipmentsTable.id, shipmentId));
    expect((await refund.completeCreditRefund(store.db, args)).status).toBe("completed");
    expect((await refund.completeCreditRefund(store.db, args)).status).toBe("completed");
    const [batch] = await store.db.select().from(store.gbSupplierBatchesTable).where(eq(store.gbSupplierBatchesTable.id, prepared.batches[0].id));
    expect([batch.state, batch.snapshot.kits, batch.snapshot.orders.length]).toEqual(["released", 0, 0]);
    const [account] = await store.db.select().from(store.accountsTable).where(eq(store.accountsTable.telegramUsername, username));
    expect(Number(account.credits)).toBe(1000);
    const [order] = await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.id, f.ids[0]));
    expect([order.status, order.paymentStatus]).toEqual(["Cancelled", "refunded"]);
    const ledger = await store.db.select().from(store.creditTransactionsTable).where(eq(store.creditTransactionsTable.refundId, request.id));
    expect(ledger).toHaveLength(1);
    const [parcel] = await store.db.select().from(store.gbSupplierShipmentsTable).where(eq(store.gbSupplierShipmentsTable.id, shipmentId));
    expect(parcel.contents).toEqual([]);
    expect(parcel.cancelledAt).not.toBeNull();
    expect(parcel.version).toBe(1);
  });
  it.each(["credit", "crypto", "manual"])("blocks unfinished %s refunds for previously submitted orders without changing money or allocations", async method => {
    const f = await fixture([100]);
    const username = `refund-${randomUUID()}`; refundAccounts.push(username);
    await store.db.insert(store.accountsTable).values({ telegramUsername: username, passwordHash: "synthetic-no-login", credits: 0 });
    await store.db.update(store.ordersTable).set({ telegramUsername: username }).where(eq(store.ordersTable.id, f.ids[0]));
    await store.db.update(store.groupBuysTable).set({ cryptoRefundsEnabled: true }).where(eq(store.groupBuysTable.id, f.id));
    const data = await api.supplierData(f.id, admin), p = data.proposals[0];
    const prepared = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: p.token });
    const refund = await import("./group-buy-refund");
    const request = await refund.createRefundRequest(store.db, { accountId: username, orderId: f.ids[0],
      input: method === "credit" ? { method: "credit" } : {
        method: "crypto", asset: "USDC", network: "Ethereum ERC-20", destinationWallet: "0x" + "c".repeat(40),
      } });
    // Simulate a historical pending refund whose vendor submission predates this rule.
    await store.db.update(store.gbSupplierBatchesTable).set({ state: "ordered", orderedAt: new Date() })
      .where(eq(store.gbSupplierBatchesTable.id, prepared.batches[0].id));
    await store.db.update(store.ordersTable).set({ status: "Processing" }).where(eq(store.ordersTable.id, f.ids[0]));
    const actor = { username: admin.username, role: "admin" }, txid = "0x" + "a".repeat(64);
    const attempt = method === "credit" ? refund.completeCreditRefund(store.db, { ...actor, refundId: request.id })
      : method === "crypto" ? refund.submitCryptoRefund(store.db, actor, request.id, txid)
        : refund.completeManualCryptoRefund(store.db, { ...actor, refundId: request.id, txid, reason: "Synthetic historical refund" });
    await expect(attempt).rejects.toThrow("submitted_to_vendor");
    await expect(refund.createRefundRequest(store.db, { accountId: username, orderId: f.ids[0], input: { method: "credit" } }))
      .rejects.toThrow("submitted_to_vendor");
    const [account] = await store.db.select().from(store.accountsTable).where(eq(store.accountsTable.telegramUsername, username));
    const [order] = await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.id, f.ids[0]));
    const [pending] = await store.db.select().from(store.groupBuyRefundsTable).where(eq(store.groupBuyRefundsTable.id, request.id));
    expect([Number(account.credits), order.paymentStatus, pending.status]).toEqual([0, "confirmed", "requested"]);
    const reserved = await store.db.select().from(store.gbSupplierAllocationsTable).where(eq(store.gbSupplierAllocationsTable.orderId, f.ids[0]));
    expect(reserved[0].batchId).toBe(prepared.batches[0].id);
  });
  it("blocks refunds after any vendor submission, but removes refunded kits from an unsubmitted batch", async () => {
    const f = await fixture([100, 3]);
    const helper = await import("./refund-supplier-batches");
    const p = f.result.proposals[0].allQueued;
    const prepared = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: p.token, includeAll: true });
    const b = prepared.batches[0];
    await store.db.transaction(async (tx: any) => {
      await helper.assertRefundBeforeVendor(tx, { id: f.ids[0], groupBuyId: f.id });
      await helper.removeRefundedSupplierAllocations(tx, { id: f.ids[0], groupBuyId: f.id, code: "test-0" }, "synthetic-refund", "synthetic-admin");
    });
    const data = await api.supplierData(f.id, admin);
    const current = data.batches.find((x: any) => x.id === b.id);
    expect(current.snapshot.kits).toBe(3);
    expect(current.snapshot.orders.map((x: any) => x.id)).toEqual([f.ids[1]]);
    expect(current.snapshot.token).not.toBe(b.snapshot.token);
    expect(current.snapshot.refundRemovals).toMatchObject([{ orderCode: "test-0", kits: 100 }]);
    const [reserved] = await store.db.select().from(store.gbSupplierAllocationsTable).where(eq(store.gbSupplierAllocationsTable.orderId, f.ids[0]));
    expect(reserved).toBeUndefined();
    await api.orderSupplierBatch(f.id, b.id, admin, { confirm: true });
    await expect(store.db.transaction((tx: any) => helper.assertRefundBeforeVendor(tx, { id: f.ids[1], groupBuyId: f.id })))
      .rejects.toThrow(/submitted_to_vendor/);
    // A stale/missing reservation cannot bypass an ordered snapshot.
    await store.db.delete(store.gbSupplierAllocationsTable).where(eq(store.gbSupplierAllocationsTable.orderId, f.ids[1]));
    await expect(store.db.transaction((tx: any) => helper.assertRefundBeforeVendor(tx, { id: f.ids[1], groupBuyId: f.id })))
      .rejects.toThrow(/submitted_to_vendor/);
  });
  it("checks every split allocation even when the reservation root is still prepared", async () => {
    const f = await fixture([100]);
    const helper = await import("./refund-supplier-batches");
    const { splitBatchQuantities } = await import("./supplier-batch-additions");
    const prepared = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: f.result.proposals[0].token });
    const b = prepared.batches[0];
    const split = splitBatchQuantities(b, [{ orderId: f.ids[0], productId: "synthetic-product", quantity: 1 }]);
    await store.db.update(store.gbSupplierBatchesTable).set({ snapshot: split.remaining }).where(eq(store.gbSupplierBatchesTable.id, b.id));
    const targetId = randomUUID();
    await store.db.insert(store.gbSupplierBatchesTable).values({
      id: targetId, groupBuyId: f.id, sequence: 2, reference: "SYNTHETIC / 002",
      previewToken: randomUUID(), snapshot: split.moved, state: "ordered", orderedAt: new Date(), createdBy: admin.username,
    });
    await expect(store.db.transaction((tx: any) => helper.assertRefundBeforeVendor(tx, { id: f.ids[0], groupBuyId: f.id })))
      .rejects.toThrow("submitted_to_vendor");
    expect(await helper.submittedSupplierOrderIds(store.db, [{ id: f.ids[0], groupBuyId: f.id }])).toEqual(new Set([f.ids[0]]));
    await store.db.update(store.gbSupplierBatchesTable).set({ state: "prepared", orderedAt: null }).where(eq(store.gbSupplierBatchesTable.id, targetId));
    await store.db.transaction((tx: any) => helper.removeRefundedSupplierAllocations(tx,
      { id: f.ids[0], groupBuyId: f.id, code: "test-0" }, "synthetic-refund", admin.username));
    const result = await api.supplierData(f.id, admin);
    expect(result.batches.map((b: any) => [b.state, b.snapshot.kits])).toEqual([["released", 0], ["released", 0]]);
  });
  it("serialises a simultaneous refund request and vendor submission so only one succeeds", async () => {
    const f = await fixture([100]);
    const username = `refund-${randomUUID()}`; refundAccounts.push(username);
    await store.db.insert(store.accountsTable).values({ telegramUsername: username, passwordHash: "synthetic-no-login", credits: 0 });
    await store.db.update(store.ordersTable).set({ telegramUsername: username }).where(eq(store.ordersTable.id, f.ids[0]));
    await store.db.update(store.groupBuysTable).set({ cryptoRefundsEnabled: true }).where(eq(store.groupBuysTable.id, f.id));
    const data = await api.supplierData(f.id, admin);
    const prepared = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: data.proposals[0].token });
    const refund = await import("./group-buy-refund");
    const results = await Promise.allSettled([
      refund.createRefundRequest(store.db, { accountId: username, orderId: f.ids[0], input: { method: "credit" } }),
      api.orderSupplierBatch(f.id, prepared.batches[0].id, admin, { confirm: true }),
    ]);
    expect(results.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const requests = await store.db.select().from(store.groupBuyRefundsTable).where(eq(store.groupBuyRefundsTable.groupBuyId, f.id));
    const [batch] = await store.db.select().from(store.gbSupplierBatchesTable).where(eq(store.gbSupplierBatchesTable.id, prepared.batches[0].id));
    expect(requests.length > 0 && batch.state === "ordered").toBe(false);
  });
  it("undoes an allocation move atomically, preserves payments, restores manifests and is replay-safe", async () => {
    const f = await fixture([100]);
    const prepared = await api.confirmSupplierBatch(f.id, admin, {
      regionId: "eu", token: f.result.proposals[0].token,
    });
    const submitted = await api.orderSupplierBatch(f.id, prepared.batches[0].id, admin, { confirm: true });
    const source = submitted.batches[0], order = source.snapshot.orders[0];
    const shipmentId = randomUUID();
    const contents = [{ orderId: order.id, code: order.code, username: order.username,
      productId: order.items[0].productId, productName: order.items[0].productName, quantity: 100 }];
    await store.db.insert(store.gbSupplierShipmentsTable).values({
      id: shipmentId, batchId: source.id, createdBy: admin.username, label: "Undo fixture",
      requestKey: randomUUID(), requestHash: randomUUID(), contents,
    });
    const moved = await api.moveSupplierBatchOrders(f.id, source.id, admin, {
      confirm: true, reason: "Synthetic mistaken move", expectedBatchToken: source.snapshot.token, orderIds: f.ids,
    });
    const from = moved.batches.find((b: any) => b.id === source.id);
    const target = moved.batches.find((b: any) => b.id !== source.id);
    const [event] = await store.db.select().from(store.gbSupplierEventsTable)
      .where(and(eq(store.gbSupplierEventsTable.groupBuyId, f.id), eq(store.gbSupplierEventsTable.kind, "orders_moved")));
    const body = { confirm: true, reason: "Undo mistaken allocation", moveEventId: event.id,
      expectedBatchToken: from.snapshot.token, expectedTargetToken: target.snapshot.token };
    expect(from.undoMoves[0]).toMatchObject({ eventId: event.id, targetReference: target.reference, kits: 100 });
    await expect(api.undoSupplierBatchMove(f.id, source.id, { username: "organiser", admin: false }, body)).rejects.toThrow(/Admin/);
    await expect(api.undoSupplierBatchMove(f.id, source.id, admin, { ...body, expectedTargetToken: "stale" })).rejects.toThrow(/changed/);
    await store.db.update(store.gbSupplierShipmentsTable).set({ receiptChecked: 1 }).where(eq(store.gbSupplierShipmentsTable.id, shipmentId));
    await expect(api.undoSupplierBatchMove(f.id, source.id, admin, body)).rejects.toThrow(/receipt/);
    await store.db.update(store.gbSupplierShipmentsTable).set({ receiptChecked: 0 }).where(eq(store.gbSupplierShipmentsTable.id, shipmentId));
    await store.db.update(store.gbSupplierShipmentsTable).set({ contents }).where(eq(store.gbSupplierShipmentsTable.id, shipmentId));
    await expect(api.undoSupplierBatchMove(f.id, source.id, admin, body)).rejects.toThrow(/contents changed/);
    await store.db.update(store.gbSupplierShipmentsTable).set({ contents: [] }).where(eq(store.gbSupplierShipmentsTable.id, shipmentId));
    const extraPackageId = randomUUID();
    await store.db.insert(store.gbSupplierShipmentsTable).values({
      id: extraPackageId, batchId: target.id, createdBy: admin.username, label: "Destination guard fixture",
      requestKey: randomUUID(), requestHash: randomUUID(), contents: [],
    });
    await expect(api.undoSupplierBatchMove(f.id, source.id, admin, body)).rejects.toThrow(/destination has supplier packages/);
    await store.db.delete(store.gbSupplierShipmentsTable).where(eq(store.gbSupplierShipmentsTable.id, extraPackageId));
    await store.db.update(store.ordersTable).set({ status: "Shipped" }).where(eq(store.ordersTable.id, order.id));
    await expect(api.undoSupplierBatchMove(f.id, source.id, admin, body)).rejects.toThrow(/changed|unshipped/);
    await store.db.update(store.ordersTable).set({ status: "Submitted" }).where(eq(store.ordersTable.id, order.id));
    const results = await Promise.all([
      api.undoSupplierBatchMove(f.id, source.id, admin, body),
      api.undoSupplierBatchMove(f.id, source.id, admin, body),
    ]);
    for (const result of results) {
      expect(result.batches.find((b: any) => b.id === source.id).snapshot.kits).toBe(100);
      expect(result.batches.find((b: any) => b.id === target.id).state).toBe("released");
      expect(result.batches.find((b: any) => b.id === source.id).undoMoves).toEqual([]);
    }
    const [restored] = await store.db.select().from(store.gbSupplierShipmentsTable).where(eq(store.gbSupplierShipmentsTable.id, shipmentId));
    expect(restored.contents).toEqual(contents);
    expect(restored.cancelledAt).toBeNull();
    const [reservation] = await store.db.select().from(store.gbSupplierAllocationsTable).where(eq(store.gbSupplierAllocationsTable.orderId, order.id));
    expect(reservation.batchId).toBe(source.id);
    const [unchanged] = await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.id, order.id));
    expect(unchanged).toMatchObject({ paymentStatus: "confirmed", grandTotal: "1000.00", status: "Processing" });
    const undos = await store.db.select().from(store.gbSupplierEventsTable)
      .where(and(eq(store.gbSupplierEventsTable.groupBuyId, f.id), eq(store.gbSupplierEventsTable.kind, "move_undone")));
    expect(undos).toHaveLength(1);
  });
  async function moveDestinationFixture() {
    const f = await fixture([100, 100]);
    const first = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: f.result.proposals[0].token });
    const source = first.batches[0];
    await api.orderSupplierBatch(f.id, source.id, admin, { confirm: true });
    const next = await api.supplierData(f.id, admin);
    const prepared = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: next.proposals[0].token });
    const target = prepared.batches.find((b: any) => b.id !== source.id);
    return { f, source, target, body: { confirm: true, reason: "Choose an existing destination",
      orderIds: [f.ids[0]], expectedBatchToken: source.snapshot.token,
      targetBatchId: target.id, expectedTargetToken: target.snapshot.token } };
  }
  it("moves to the chosen prepared batch, preserves its members and supports safe replay and Undo", async () => {
    const { f, source, target, body } = await moveDestinationFixture();
    const result = await api.moveSupplierBatchOrders(f.id, source.id, admin, body);
    const destination = result.batches.find((b: any) => b.id === target.id);
    expect(result.batches).toHaveLength(2);
    expect(destination.snapshot.kits).toBe(200);
    expect(destination.snapshot.orders.map((o: any) => o.id).sort()).toEqual([...f.ids].sort());
    expect(result.batches.find((b: any) => b.id === source.id).snapshot.kits).toBe(0);
    const replay = await api.moveSupplierBatchOrders(f.id, source.id, admin, body);
    expect(replay.batches.find((b: any) => b.id === target.id).snapshot.kits).toBe(200);
    const updatedSource = replay.batches.find((b: any) => b.id === source.id);
    expect(updatedSource.undoMoves).toHaveLength(1);
    const undone = await api.undoSupplierBatchMove(f.id, source.id, admin, {
      confirm: true, reason: "Restore chosen destination", moveEventId: updatedSource.undoMoves[0].eventId,
      expectedBatchToken: updatedSource.snapshot.token, expectedTargetToken: destination.snapshot.token,
    });
    const restored = undone.batches.find((b: any) => b.id === target.id);
    expect(restored.state).toBe("prepared");
    expect(restored.snapshot.kits).toBe(100);
    expect(restored.snapshot.orders.map((o: any) => o.id)).toEqual([f.ids[1]]);
    const [order] = await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.id, f.ids[0]));
    expect(order).toMatchObject({ paymentStatus: "confirmed", grandTotal: "1000.00", status: "Processing" });
  });
  it("moves only an added quantity into the chosen batch while keeping the original reservation and payment", async () => {
    const { f, source, target, body } = await moveDestinationFixture();
    await store.db.insert(store.auditLogsTable).values({
      type: "order", action: "order_updated_by_customer", message: "Synthetic one-kit increase",
      metadata: { groupBuyId: f.id, orderId: f.ids[0],
        before: { lineItems: [{ productName: "Synthetic product", quantity: "99" }] },
        after: { lineItems: [{ productName: "Synthetic product", quantity: "100" }] } },
    });
    const result = await api.moveSupplierBatchOrders(f.id, source.id, admin, {
      ...body, mode: "additions", lines: [{ orderId: f.ids[0], productId: "synthetic-product", quantity: 1 }],
    });
    expect(result.batches).toHaveLength(2);
    expect(result.batches.find((b: any) => b.id === source.id).snapshot.kits).toBe(99);
    const destination = result.batches.find((b: any) => b.id === target.id);
    expect(destination.snapshot.kits).toBe(101);
    expect(destination.snapshot.orders.find((o: any) => o.id === f.ids[0]).kits).toBe(1);
    const [allocation] = await store.db.select().from(store.gbSupplierAllocationsTable)
      .where(eq(store.gbSupplierAllocationsTable.orderId, f.ids[0]));
    expect(allocation.batchId).toBe(source.id);
    const [order] = await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.id, f.ids[0]));
    expect(order).toMatchObject({ paymentStatus: "confirmed", grandTotal: "1000.00", status: "Processing" });
  });
  it.each(["stale", "submitted", "region", "missing", "packages"])("rejects an unsafe chosen destination: %s", async invalid => {
    const { f, source, target, body } = await moveDestinationFixture();
    if (invalid === "stale") body.expectedTargetToken = "outdated";
    if (invalid === "submitted") await api.orderSupplierBatch(f.id, target.id, admin, { confirm: true });
    if (invalid === "region") await store.db.update(store.gbSupplierBatchesTable).set({
      snapshot: { ...target.snapshot, region: { ...target.snapshot.region, id: "other" } },
    }).where(eq(store.gbSupplierBatchesTable.id, target.id));
    if (invalid === "missing") body.targetBatchId = randomUUID();
    if (invalid === "packages") await store.db.insert(store.gbSupplierShipmentsTable).values({
      id: randomUUID(), batchId: target.id, createdBy: "synthetic", label: "Protect destination",
      requestKey: randomUUID(), requestHash: randomUUID(), contents: [],
    });
    await expect(api.moveSupplierBatchOrders(f.id, source.id, admin, body)).rejects.toThrow(/destination/i);
    const current = await api.supplierData(f.id, admin);
    expect(current.batches.find((b: any) => b.id === source.id).snapshot.kits).toBe(100);
  });
  it("uses customer edits after preparation and refuses moving original kits", async () => {
    const f = await fixture([2, 100]);
    const prepared = await api.confirmSupplierBatch(f.id, admin, {
      regionId: "eu", token: f.result.proposals[0].allQueued.token, includeAll: true,
    });
    const batch = prepared.batches[0];
    await store.db.insert(store.auditLogsTable).values({
      type: "order", action: "order_updated_by_customer", message: "Synthetic quantity edit",
      metadata: { groupBuyId: f.id, orderId: f.ids[0],
        before: { lineItems: [{ productName: "Synthetic product", quantity: "1" }] },
        after: { lineItems: [{ productName: "Synthetic product", quantity: "2" }] } },
    });
    const submitted = await api.orderSupplierBatch(f.id, batch.id, admin, { confirm: true });
    const source = submitted.batches[0];
    expect(source.additions).toEqual([{
      orderId: f.ids[0], productId: "synthetic-product", productName: "Synthetic product", quantity: 1,
    }]);
    const request = { mode: "additions", confirm: true, reason: "Synthetic additional kit",
      expectedBatchToken: source.snapshot.token };
    await expect(api.moveSupplierBatchOrders(f.id, source.id, admin, {
      ...request, lines: [{ orderId: f.ids[0], productId: "synthetic-product", quantity: 2 }],
    })).rejects.toThrow(/Only the highlighted/);
    await expect(api.moveSupplierBatchOrders(f.id, source.id, admin, {
      ...request, lines: [{ orderId: f.ids[1], productId: "synthetic-product", quantity: 1 }],
    })).rejects.toThrow(/Only the highlighted/);
    const moved = await api.moveSupplierBatchOrders(f.id, source.id, admin, {
      ...request, lines: [{ orderId: f.ids[0], productId: "synthetic-product", quantity: 1 }],
    });
    const remaining = moved.batches.find((b: any) => b.id === source.id);
    const destination = moved.batches.find((b: any) => b.id !== source.id);
    expect(remaining.snapshot.orders.find((o: any) => o.id === f.ids[0]).kits).toBe(1);
    expect(destination.snapshot.kits).toBe(1);
    expect(remaining.additions).toEqual([]);
    expect(destination.additions).toEqual([]);
    await expect(api.undoSupplierBatchMove(f.id, source.id, { ...admin, adminGbId: "another-group" }, {
      confirm: true, reason: "Wrong scope", moveEventId: remaining.undoMoves[0].eventId,
      expectedBatchToken: remaining.snapshot.token, expectedTargetToken: destination.snapshot.token,
    })).rejects.toThrow(/another group/);
    const undone = await api.undoSupplierBatchMove(f.id, source.id, admin, {
      confirm: true, reason: "Synthetic undo of a partial quantity move", moveEventId: remaining.undoMoves[0].eventId,
      expectedBatchToken: remaining.snapshot.token, expectedTargetToken: destination.snapshot.token,
    });
    const original = undone.batches.find((b: any) => b.id === source.id);
    expect(original.snapshot.orders.find((o: any) => o.id === f.ids[0]).kits).toBe(2);
    expect(original.additions).toMatchObject([{ orderId: f.ids[0], quantity: 1 }]);
    expect(original.snapshot.orders.find((o: any) => o.id === f.ids[0]).fullOrder).toBeUndefined();
    const [unchanged] = await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.id, f.ids[0]));
    expect(unchanged.grandTotal).toBe("20.00");
    expect(unchanged.paymentStatus).toBe("confirmed");
  });

  it("exposes appended whole allocations separately and moves only those orders without changing payments", async () => {
    const f = await fixture([100, 2, 4]);
    await store.db.insert(store.auditLogsTable).values({
      type: "order", action: "order_updated_by_customer", message: "Synthetic pre-batch increase",
      metadata: { groupBuyId: f.id, orderId: f.ids[0],
        before: { lineItems: [{ productName: "Synthetic product", quantity: "90" }] },
        after: { lineItems: [{ productName: "Synthetic product", quantity: "100" }] } },
    });
    const prepared = await api.confirmSupplierBatch(f.id, admin, {
      regionId: "eu", token: f.result.proposals[0].token,
    });
    const source = prepared.batches[0];
    const queue = prepared.proposals.find((p: any) => p.region.id === "eu").allQueued;
    const appended = await api.appendSupplierBatch(f.id, source.id, admin, {
      regionId: "eu", token: queue.token, includeAll: true, expectedBatchToken: source.snapshot.token,
    });
    const allocated = appended.batches.find((b: any) => b.id === source.id);
    expect(allocated.additions).toEqual([]);
    expect(allocated.lateOrders.map((o: any) => [o.orderId, o.kits])).toEqual([[f.ids[1], 2], [f.ids[2], 4]]);
    expect(allocated.lateOrders.every((o: any) => Date.parse(o.addedAt) > Date.parse(source.createdAt))).toBe(true);
    const submitted = await api.orderSupplierBatch(f.id, source.id, admin, { confirm: true });
    const before = await store.db.select().from(store.ordersTable).where(inArray(store.ordersTable.id, f.ids));
    const moved = await api.moveSupplierBatchOrders(f.id, source.id, admin, {
      orderIds: [f.ids[1], f.ids[2]], confirm: true, reason: "Late whole orders not covered by this delivery",
      expectedBatchToken: submitted.batches.find((b: any) => b.id === source.id).snapshot.token,
    });
    expect(moved.batches.find((b: any) => b.id === source.id)).toMatchObject({ snapshot: { kits: 100 }, additions: [], lateOrders: [] });
    expect(moved.batches.find((b: any) => b.id !== source.id)).toMatchObject({ snapshot: { kits: 6 }, additions: [], lateOrders: [] });
    const after = await store.db.select().from(store.ordersTable).where(inArray(store.ordersTable.id, f.ids));
    const financials = (rows: any[]) => rows.map(o => [o.id, o.grandTotal, o.paymentStatus, o.paymentUsdAmount]).sort();
    expect(financials(after)).toEqual(financials(before));
  });
  it("moves only an added kit while retaining the original order, full payment, root reservation and split fulfilment", async () => {
    const f = await fixture([100]);
    const p = f.result.proposals[0];
    const prepared = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: p.token });
    const batch = prepared.batches[0];
    await store.db.update(store.orderLineItemsTable).set({ quantity: 102, lineSubtotal: "1020" }).where(eq(store.orderLineItemsTable.orderId, f.ids[0]));
    await store.db.update(store.ordersTable).set({ productSubtotal: "1020", grandTotal: "1020" }).where(eq(store.ordersTable.id, f.ids[0]));
    const preview = await api.previewSupplierBatchRefresh(f.id, batch.id, admin, { expectedBatchToken: batch.snapshot.token });
    const refreshed = await api.refreshSupplierBatch(f.id, batch.id, admin, {
      confirm: true, expectedBatchToken: batch.snapshot.token, token: preview.token,
    });
    expect(refreshed.batches[0].additions).toMatchObject([{ orderId: f.ids[0], quantity: 2 }]);
    const submitted = await api.orderSupplierBatch(f.id, batch.id, admin, { confirm: true });
    const source = submitted.batches[0], product = source.snapshot.orders[0].items[0];
    const shipmentId = randomUUID();
    await store.db.insert(store.gbSupplierShipmentsTable).values({
      id: shipmentId, batchId: source.id, label: "Quantity fixture", createdBy: admin.username,
      requestKey: randomUUID(), requestHash: "quantity-fixture",
      contents: [{ orderId: f.ids[0], productId: product.productId, productName: product.productName,
        quantity: 102, code: "test-0", username: "synthetic-0" }],
    });
    const lines = [{ orderId: f.ids[0], productId: product.productId, quantity: 1 }];
    const body = { mode: "additions", confirm: true, reason: "Extra kit not purchased",
      expectedBatchToken: source.snapshot.token, lines };
    await expect(api.moveSupplierBatchOrders(f.id, batch.id, admin, {
      ...body, lines: [{ ...lines[0], quantity: 3 }],
    })).rejects.toThrow(/highlighted/);
    const moved = await api.moveSupplierBatchOrders(f.id, batch.id, admin, body);
    const original = moved.batches.find((b: any) => b.id === batch.id);
    const next = moved.batches.find((b: any) => b.id !== batch.id);
    expect(original.snapshot.kits).toBe(101);
    expect(next.snapshot.kits).toBe(1);
    expect(original.additions[0].quantity).toBe(1);
    expect(original.exceptions).toEqual([]);
    expect(next.exceptions).toEqual([]);
    const [manifest] = await store.db.select().from(store.gbSupplierShipmentsTable).where(eq(store.gbSupplierShipmentsTable.id, shipmentId));
    expect(manifest.contents[0].quantity).toBe(101);
    expect(manifest.version).toBe(1);
    const [parent] = await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.id, f.ids[0]));
    expect([parent.grandTotal, parent.paymentStatus, parent.status]).toEqual(["1020.00", "confirmed", "Processing"]);
    const [item] = await store.db.select().from(store.orderLineItemsTable).where(eq(store.orderLineItemsTable.orderId, f.ids[0]));
    expect(Number(item.quantity)).toBe(102);
    const [root] = await store.db.select().from(store.gbSupplierAllocationsTable).where(eq(store.gbSupplierAllocationsTable.orderId, f.ids[0]));
    expect(root.batchId).toBe(batch.id);
    await api.orderSupplierBatch(f.id, next.id, admin, { confirm: true });
    const fulfilment = await import("./supplier-fulfilment");
    const view = await fulfilment.supplierFulfilmentDetail(f.id, next.id, admin);
    expect(view.orders[0].exceptions).not.toContain("Supplier batch reservation mismatch.");
    expect(view.orders[0].items[0].quantity).toBe(1);
    const replay = await api.moveSupplierBatchOrders(f.id, batch.id, admin, body);
    expect(replay.batches).toHaveLength(2);
    const movedSource = replay.batches.find((b: any) => b.id === batch.id);
    const [moveEvent] = await store.db.select().from(store.gbSupplierEventsTable)
      .where(and(eq(store.gbSupplierEventsTable.groupBuyId, f.id), eq(store.gbSupplierEventsTable.kind, "quantities_moved")));
    await expect(api.undoSupplierBatchMove(f.id, batch.id, admin, {
      confirm: true, reason: "Cannot undo a purchased destination", moveEventId: moveEvent.id,
      expectedBatchToken: movedSource.snapshot.token, expectedTargetToken: next.snapshot.token,
    })).rejects.toThrow(/destination still prepared/);
    await expect(api.releaseSupplierBatch(f.id, next.id, admin, { confirm: true, reason: "Not permitted" })).rejects.toThrow();
  });
  it("audits an Admin move from an ordered batch, preserves payments, cleans the unchecked manifest, and replays safely", async () => {
    const f = await fixture([58, 2, 4]);
    const configured = await api.saveSupplierConfig(f.id, admin, { expectedVersion: f.result.version,
      config: { ...f.result.config, regions: [{ ...f.result.config.regions[0], targetKits: 50 }] } });
    const p = configured.proposals[0].allQueued;
    const prepared = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: p.token, includeAll: true });
    const batch = prepared.batches[0];
    await api.orderSupplierBatch(f.id, batch.id, admin, { confirm: true });
    const shipmentId = randomUUID();
    await store.db.insert(store.gbSupplierShipmentsTable).values({
      id: shipmentId, batchId: batch.id, requestKey: randomUUID(), requestHash: "fixture",
      label: "Unchecked fixture", createdBy: admin.username,
      contents: f.ids.map((orderId, i) => ({ orderId, productId: "synthetic-product", quantity: [58, 2, 4][i] })),
    });
    const before = await store.db.select().from(store.ordersTable).where(inArray(store.ordersTable.id, f.ids));
    const body = { confirm: true, reason: "Excluded from the actual vendor purchase", expectedBatchToken: batch.snapshot.token, orderIds: f.ids.slice(1) };
    await expect(api.moveSupplierBatchOrders(f.id, batch.id, { username: "synthetic-organiser", admin: false }, body)).rejects.toThrow(/Admin/);
    await expect(api.moveSupplierBatchOrders(f.id, batch.id, admin, { ...body, expectedBatchToken: "stale" })).rejects.toThrow(/changed/);
    await store.db.update(store.ordersTable).set({ status: "Shipped" }).where(eq(store.ordersTable.id, f.ids[1]));
    await expect(api.moveSupplierBatchOrders(f.id, batch.id, admin, body)).rejects.toThrow(/unshipped/);
    await store.db.update(store.ordersTable).set({ status: "Processing" }).where(eq(store.ordersTable.id, f.ids[1]));
    await store.db.update(store.gbSupplierShipmentsTable).set({ receiptChecked: 1 }).where(eq(store.gbSupplierShipmentsTable.id, shipmentId));
    await expect(api.moveSupplierBatchOrders(f.id, batch.id, admin, body)).rejects.toThrow(/inspected/);
    await store.db.update(store.gbSupplierShipmentsTable).set({ receiptChecked: 0 }).where(eq(store.gbSupplierShipmentsTable.id, shipmentId));
    const [result, concurrent] = await Promise.all([
      api.moveSupplierBatchOrders(f.id, batch.id, admin, body),
      api.moveSupplierBatchOrders(f.id, batch.id, admin, body),
    ]);
    expect(concurrent.batches).toHaveLength(2);
    const source = result.batches.find((b: any) => b.id === batch.id);
    const destination = result.batches.find((b: any) => b.id !== batch.id);
    expect(source.state).toBe("ordered");
    expect(source.snapshot.kits).toBe(58);
    expect(source.snapshot.corrections[0]).toMatchObject({ direction: "out", kits: 6, reference: destination.reference });
    expect(destination).toMatchObject({ state: "prepared", snapshot: { kits: 6 } });
    const after = await store.db.select().from(store.ordersTable).where(inArray(store.ordersTable.id, f.ids));
    for (const o of after) {
      const previous = before.find((v: any) => v.id === o.id);
      expect([o.grandTotal, o.paymentStatus, o.creditsApplied]).toEqual([previous.grandTotal, previous.paymentStatus, previous.creditsApplied]);
      expect(o.status).toBe(o.id === f.ids[0] ? "Processing" : "Submitted");
    }
    const [shipment] = await store.db.select().from(store.gbSupplierShipmentsTable).where(eq(store.gbSupplierShipmentsTable.id, shipmentId));
    expect(shipment.contents.map((c: any) => c.orderId)).toEqual([f.ids[0]]);
    const replay = await api.moveSupplierBatchOrders(f.id, batch.id, admin, body);
    expect(replay.batches).toHaveLength(2);
    expect(replay.batches.find((b: any) => b.id === destination.id).snapshot.kits).toBe(6);
    const history = result.events.find((e: any) => e.kind === "orders_moved");
    expect(history.detail.beforeSnapshot.kits).toBe(64);
  });
  it.each([
    ["EU", ["IT", "DE"], "Italy"],
    ["US", ["US"], "United States"],
    ["GB", ["GB"], "United Kingdom"],
  ] as [string, string[], string][])("uses %s references for new and existing batches and CSV downloads", async (prefix, countries, country) => {
    const f = await fixture([100], [{ shippingCountry: country }]);
    const configured = await api.saveSupplierConfig(f.id, admin, { expectedVersion: f.result.version, config: {
      ...f.result.config, regions: [{ ...f.result.config.regions[0], countries, name: prefix }],
    } });
    const prepared = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: configured.proposals[0].token });
    const batch = prepared.batches[0], expected = `${prefix}-${f.id.slice(0, 8)} / 001`;
    expect(batch.reference).toBe(expected);
    await store.db.update(store.gbSupplierBatchesTable).set({ reference: `GB-${f.id.slice(0, 8)} / 001` })
      .where(eq(store.gbSupplierBatchesTable.id, batch.id));
    expect((await api.supplierData(f.id, admin)).batches[0]).toMatchObject({ id: batch.id, reference: expected });
    const exported = await api.exportSupplierBatch(f.id, batch.id, admin);
    expect(exported.reference).toBe(expected);
    expect(exported.csv).toContain(expected);
  });
  it("keeps member batch visibility off by default and persists an explicit choice", async () => {
    const f = await fixture([100]);
    const initial = await api.supplierData(f.id, admin);
    expect(initial.config.showToMembers).toBe(false);
    const saved = await api.saveSupplierConfig(f.id, admin, { expectedVersion: initial.version, config: { ...initial.config, showToMembers: true } });
    expect(saved.config.showToMembers).toBe(true);
    const { showToMembers, ...oldClient } = saved.config;
    const preserved = await api.saveSupplierConfig(f.id, admin, { expectedVersion: saved.version, config: oldClient });
    expect(preserved.config.showToMembers).toBe(true);
  });
  it("adds below-target queued orders to a prepared batch and updates its exports idempotently", async () => {
    const f = await fixture([100, 15]);
    const prepared = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: f.result.proposals[0].token });
    const batch = prepared.batches[0];
    const queued = prepared.proposals[0];
    expect(queued.ready).toBe(false);
    const body = { regionId: "eu", token: queued.token, expectedBatchToken: batch.snapshot.token };
    const result = await api.appendSupplierBatch(f.id, batch.id, admin, body);
    const merged = result.batches[0];
    expect(result.batches).toHaveLength(1);
    expect(merged.reference).toBe(batch.reference);
    expect(merged.snapshot.kits).toBe(115);
    expect(merged.snapshot.orders.map((o: any) => o.id)).toEqual(f.ids);
    expect(merged.exceptions).toEqual([]);
    expect(result.proposals[0].queuedKits).toBe(0);
    const exported = await api.exportSupplierBatch(f.id, batch.id, admin);
    for (const code of ["test-0", "test-1"]) expect(exported.csv).toContain(code);
    const replay = await api.appendSupplierBatch(f.id, batch.id, admin, body);
    expect(replay.batches[0].snapshot.orders).toHaveLength(2);
    const rows = await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.groupBuyId, f.id));
    expect(rows.every((o: any) => o.status === "Submitted" && o.paymentStatus === "confirmed")).toBe(true);
    const ordered = await api.orderSupplierBatch(f.id, batch.id, admin, { confirm: true });
    expect(ordered.batches[0].state).toBe("ordered");
    const processed = await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.groupBuyId, f.id));
    expect(processed.every((o: any) => o.status === "Processing")).toBe(true);
  });

  async function preparedWithChange() {
    const f = await fixture([3, 71, 7]);
    await store.db.update(store.ordersTable).set({ grandTotal: "453", productSubtotal: "450", deliveryPrice: "3" })
      .where(eq(store.ordersTable.id, f.ids[0]));
    await store.db.update(store.orderLineItemsTable).set({ unitPrice: "150", lineTotal: "450" })
      .where(eq(store.orderLineItemsTable.orderId, f.ids[0]));
    const config = await api.saveSupplierConfig(f.id, admin, { expectedVersion: f.result.version,
      config: { ...f.result.config, showToMembers: true, regions: [{ ...f.result.config.regions[0], targetKits: 50 }] } });
    const prepared = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: config.proposals[0].token });
    const batch = prepared.batches[0];
    await store.db.update(store.ordersTable).set({ grandTotal: "753", productSubtotal: "750", balancePaymentStatus: "confirmed", balanceConfirmedAt: new Date() })
      .where(eq(store.ordersTable.id, f.ids[0]));
    await store.db.update(store.orderLineItemsTable).set({ quantity: "5", lineTotal: "750" })
      .where(eq(store.orderLineItemsTable.orderId, f.ids[0]));
    return { ...f, batch };
  }
  const refreshBody = (preview: any) => ({ confirm: true, token: preview.token, expectedBatchToken: preview.expectedBatchToken });
  it("reviews 3→5 without writing; confirms 74→76 kits with the same batch, allocations and order data", async () => {
    const f = await preparedWithChange();
    const beforeOrders = await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.groupBuyId, f.id));
    const beforeLines = await store.db.select().from(store.orderLineItemsTable).where(inArray(store.orderLineItemsTable.orderId, f.ids));
    const beforeAlloc = await store.db.select().from(store.gbSupplierAllocationsTable).where(eq(store.gbSupplierAllocationsTable.batchId, f.batch.id));
    const preview = await api.previewSupplierBatchRefresh(f.id, f.batch.id, admin, { expectedBatchToken: f.batch.snapshot.token });
    expect(preview).toMatchObject({ canConfirm: true, before: { kits: 74, orderCount: 2 }, after: { kits: 76, orderCount: 2 } });
    expect(preview.orders).toBeUndefined();
    expect(preview.changes[0]).toMatchObject({ before: { kits: 3 }, after: { kits: 5 } });
    expect(preview.changes[0].before.money[0]).toBe("453.00");
    expect(preview.changes[0].after.money[0]).toBe("753.00");
    const unchanged = await store.db.select().from(store.gbSupplierBatchesTable).where(eq(store.gbSupplierBatchesTable.id, f.batch.id));
    expect(unchanged[0].snapshot.kits).toBe(74);
    const result = await api.refreshSupplierBatch(f.id, f.batch.id, admin, refreshBody(preview));
    expect(result.batches).toHaveLength(1);
    expect(result.batches[0]).toMatchObject({ id: f.batch.id, reference: f.batch.reference, state: "prepared",
      sequence: f.batch.sequence, createdBy: f.batch.createdBy, snapshot: { kits: 76, remainingKits: 0 }, exceptions: [] });
    expect(result.batches[0].createdAt).toEqual(f.batch.createdAt);
    expect(result.batches[0].snapshot.orders).toHaveLength(2);
    expect(result.proposals[0].queuedKits).toBe(7);
    expect(await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.groupBuyId, f.id))).toEqual(beforeOrders);
    expect(await store.db.select().from(store.orderLineItemsTable).where(inArray(store.orderLineItemsTable.orderId, f.ids))).toEqual(beforeLines);
    expect(await store.db.select().from(store.gbSupplierAllocationsTable).where(eq(store.gbSupplierAllocationsTable.batchId, f.batch.id))).toEqual(beforeAlloc);
    expect((await api.exportSupplierBatch(f.id, f.batch.id, admin)).csv).toContain('"5"');
    expect(result.events.filter((e: any) => e.kind === "refreshed")).toHaveLength(1);
    await store.db.update(store.groupBuysTable).set({ forcedUsernames: ["synthetic-0"] }).where(eq(store.groupBuysTable.id, f.id));
    const member = await import("./member-supplier-batches");
    const own = await member.memberSupplierBatches(f.id, "synthetic-0");
    expect(JSON.stringify(own)).toContain(f.batch.reference);
    expect(own.batches[0].kits).toBe(76);
  });
  it("serializes duplicate confirmations and replays without overwriting a later batch", async () => {
    const f = await preparedWithChange();
    const p = await api.previewSupplierBatchRefresh(f.id, f.batch.id, admin, { expectedBatchToken: f.batch.snapshot.token });
    const body = refreshBody(p);
    const results = await Promise.all([api.refreshSupplierBatch(f.id, f.batch.id, admin, body), api.refreshSupplierBatch(f.id, f.batch.id, admin, body)]);
    expect(results.every(r => r.batches[0].snapshot.kits === 76)).toBe(true);
    expect(results[1].events.filter((e: any) => e.kind === "refreshed")).toHaveLength(1);
    await api.orderSupplierBatch(f.id, f.batch.id, admin, { confirm: true });
    const replay = await api.refreshSupplierBatch(f.id, f.batch.id, admin, body);
    expect(replay.batches[0].state).toBe("ordered");
    expect(replay.batches[0].snapshot.kits).toBe(76);
  });
  it.each([
    { amountDue: "300" }, { paymentStatus: "unpaid" }, { refundStatus: "requested" },
    { shippingCountry: "United Kingdom" }, { routingType: "direct" }, { deletedAt: new Date() },
    { balancePaymentStatus: "pending_confirmation" },
  ])("blocks an unsafe order in a reviewed update: %j", async changes => {
    const f = await preparedWithChange();
    await store.db.update(store.ordersTable).set(changes).where(eq(store.ordersTable.id, f.ids[0]));
    const preview = await api.previewSupplierBatchRefresh(f.id, f.batch.id, admin, { expectedBatchToken: f.batch.snapshot.token });
    expect(preview.canConfirm).toBe(false); expect(preview.blockers.length).toBeGreaterThan(0);
    await expect(api.refreshSupplierBatch(f.id, f.batch.id, admin, refreshBody(preview))).rejects.toMatchObject({ status: 409 });
    const [row] = await store.db.select().from(store.gbSupplierBatchesTable).where(eq(store.gbSupplierBatchesTable.id, f.batch.id));
    expect(row.snapshot.kits).toBe(74);
  });
  it.each(["order", "routing", "settings", "refund", "allocation", "append", "release"] as const)(
    "rejects stale review after a concurrent %s change", async kind => {
      const f = await preparedWithChange();
      const p = await api.previewSupplierBatchRefresh(f.id, f.batch.id, admin, { expectedBatchToken: f.batch.snapshot.token });
      if (kind === "settings") await api.saveSupplierConfig(f.id, admin, {
        expectedVersion: f.result.version + 1, config: { ...f.result.config, telegramAlerts: false, regions: [{ ...f.result.config.regions[0], targetKits: 50 }] },
      });
      else if (kind === "allocation") await store.db.delete(store.gbSupplierAllocationsTable).where(eq(store.gbSupplierAllocationsTable.orderId, f.ids[0]));
      else if (kind === "release") await api.releaseSupplierBatch(f.id, f.batch.id, admin, { confirm: true, reason: "Synthetic stale review test" });
      else if (kind === "append") {
        // Simulate an append winning the lock before this confirmation, without bypassing its guards.
        await api.refreshSupplierBatch(f.id, f.batch.id, admin, refreshBody(p));
        const current = await api.supplierData(f.id, admin);
        await api.appendSupplierBatch(f.id, f.batch.id, admin, { regionId: "eu",
          token: current.proposals[0].token, expectedBatchToken: current.batches[0].snapshot.token });
        const staleDifferentRequest = { ...refreshBody(p), token: `${p.token}0` };
        await expect(api.refreshSupplierBatch(f.id, f.batch.id, admin, staleDifferentRequest)).rejects.toMatchObject({ status: 409 });
        return;
      } else {
        await store.db.update(store.ordersTable).set(kind === "routing" ? { reshipperUsername: "synthetic-new-reshipper" }
          : kind === "refund" ? { refundStatus: "requested" } : { grandTotal: "754" }).where(eq(store.ordersTable.id, f.ids[0]));
      }
      await expect(api.refreshSupplierBatch(f.id, f.batch.id, admin, refreshBody(p))).rejects.toMatchObject({ status: 409 });
    });
  it("requires the correct staff owner and explicit confirmation, and rejects terminal batches", async () => {
    const f = await preparedWithChange();
    const input = { expectedBatchToken: f.batch.snapshot.token };
    await expect(api.previewSupplierBatchRefresh(f.id, f.batch.id, { username: "intruder", admin: false }, input)).rejects.toMatchObject({ status: 403 });
    await expect(api.previewSupplierBatchRefresh(f.id, f.batch.id, { username: "synthetic-organiser", admin: false, adminGbId: "other" }, input)).rejects.toMatchObject({ status: 403 });
    const organiser = { username: "synthetic-organiser", admin: false };
    const p = await api.previewSupplierBatchRefresh(f.id, f.batch.id, organiser, input);
    await expect(api.refreshSupplierBatch(f.id, f.batch.id, organiser, { ...refreshBody(p), confirm: false })).rejects.toMatchObject({ status: 400 });
    await api.releaseSupplierBatch(f.id, f.batch.id, admin, { confirm: true, reason: "Synthetic terminal test" });
    await expect(api.refreshSupplierBatch(f.id, f.batch.id, organiser, refreshBody(p))).rejects.toThrow(/prepared/i);
    const other = await preparedWithChange();
    const p2 = await api.previewSupplierBatchRefresh(other.id, other.batch.id, organiser, { expectedBatchToken: other.batch.snapshot.token });
    await api.refreshSupplierBatch(other.id, other.batch.id, organiser, refreshBody(p2));
    await api.orderSupplierBatch(other.id, other.batch.id, admin, { confirm: true });
    await expect(api.previewSupplierBatchRefresh(other.id, other.batch.id, admin, { expectedBatchToken: p2.expectedBatchToken })).rejects.toThrow(/prepared/i);
    await expect(api.refreshSupplierBatch(other.id, other.batch.id, admin, { ...refreshBody(p2), token: "another" })).rejects.toThrow(/prepared/i);
  });

  it("rejects stale target snapshots, wrong regions, released and already ordered batches", async () => {
    const f = await fixture([100, 15]);
    const prepared = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: f.result.proposals[0].token });
    const batch = prepared.batches[0];
    const body = { regionId: "eu", token: prepared.proposals[0].token, expectedBatchToken: batch.snapshot.token };
    await expect(api.appendSupplierBatch(f.id, batch.id, admin, { ...body, expectedBatchToken: "stale" })).rejects.toThrow(/batch changed/i);
    await expect(api.appendSupplierBatch(f.id, batch.id, admin, { ...body, regionId: "uk" })).rejects.toThrow(/region|preview/i);
    await api.orderSupplierBatch(f.id, batch.id, admin, { confirm: true });
    await expect(api.appendSupplierBatch(f.id, batch.id, admin, body)).rejects.toThrow(/prepared/i);
    const other = await fixture([100, 15]);
    const otherPrepared = await api.confirmSupplierBatch(other.id, admin, { regionId: "eu", token: other.result.proposals[0].token });
    const otherBatch = otherPrepared.batches[0];
    await api.releaseSupplierBatch(other.id, otherBatch.id, admin, { confirm: true, reason: "Synthetic release" });
    await expect(api.appendSupplierBatch(other.id, otherBatch.id, admin, {
      regionId: "eu", token: otherPrepared.proposals[0].token, expectedBatchToken: otherBatch.snapshot.token,
    })).rejects.toThrow(/prepared/i);
  });

  it("does not append an outdated queue or bypass refund flags, permissions or group boundaries", async () => {
    const f = await fixture([100, 15]);
    const prepared = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: f.result.proposals[0].token });
    const batch = prepared.batches[0];
    const body = { regionId: "eu", token: prepared.proposals[0].token, expectedBatchToken: batch.snapshot.token };
    await expect(api.appendSupplierBatch(f.id, batch.id, { username: "stranger", admin: false }, body)).rejects.toMatchObject({ status: 403 });
    await expect(api.appendSupplierBatch(f.id, randomUUID(), admin, body)).rejects.toMatchObject({ status: 404 });
    await store.db.update(store.ordersTable).set({ paymentStatus: "unpaid" }).where(eq(store.ordersTable.id, f.ids[1]));
    await expect(api.appendSupplierBatch(f.id, batch.id, admin, body)).rejects.toThrow(/preview changed/i);
    await store.db.update(store.ordersTable).set({ paymentStatus: "confirmed", refundStatus: "requested" })
      .where(eq(store.ordersTable.id, f.ids[1]));
    await expect(api.appendSupplierBatch(f.id, batch.id, admin, body)).rejects.toThrow(/preview changed/i);
    const result = await api.supplierData(f.id, admin);
    expect(result.batches[0].snapshot.kits).toBe(100);
    expect(result.batches[0].snapshot.orders).toHaveLength(1);
  });
  it("serializes concurrent repeat additions and records the allocation once", async () => {
    const f = await fixture([100, 15]);
    const prepared = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: f.result.proposals[0].token });
    const batch = prepared.batches[0];
    const body = { regionId: "eu", token: prepared.proposals[0].token, expectedBatchToken: batch.snapshot.token };
    const results = await Promise.all([
      api.appendSupplierBatch(f.id, batch.id, admin, body),
      api.appendSupplierBatch(f.id, batch.id, admin, body),
    ]);
    expect(results.every(r => r.batches[0].snapshot.kits === 115)).toBe(true);
    const assigned = await store.db.select().from(store.gbSupplierAllocationsTable)
      .where(eq(store.gbSupplierAllocationsTable.batchId, batch.id));
    expect(assigned).toHaveLength(2);
  });
  it("rejects additions from a different configured region and destination batch exceptions", async () => {
    const f = await fixture([100, 15], [{ shippingCountry: "Italy" }, { shippingCountry: "UK" }]);
    const initial = await api.supplierData(f.id, admin);
    const configured = await api.saveSupplierConfig(f.id, admin, {
      expectedVersion: initial.version, config: { ...initial.config, regions: [
        { id: "eu", name: "EU", countries: ["IT"], targetKits: 100 },
        { id: "uk", name: "UK", countries: ["GB"], targetKits: 100 },
      ] },
    });
    const prepared = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: configured.proposals.find((p: any) => p.region.id === "eu").token });
    const batch = prepared.batches[0];
    const uk = prepared.proposals.find((p: any) => p.region.id === "uk");
    await expect(api.appendSupplierBatch(f.id, batch.id, admin, {
      regionId: "uk", token: uk.token, expectedBatchToken: batch.snapshot.token,
    })).rejects.toThrow(/same region/i);
    await store.db.update(store.ordersTable).set({ amountDue: "10" }).where(eq(store.ordersTable.id, f.ids[0]));
    await expect(api.appendSupplierBatch(f.id, batch.id, admin, {
      regionId: "uk", token: uk.token, expectedBatchToken: batch.snapshot.token,
    })).rejects.toThrow(/exceptions/i);
  });
  it("confirms all queued paid orders with its own stale-safe preview token", async () => {
    const f = await fixture([50, 50, 15]);
    const current = await api.supplierData(f.id, admin);
    const preview = current.proposals[0];
    expect(preview.orders).toHaveLength(2);
    expect(preview.allQueued.orders).toHaveLength(3);
    expect(preview.allQueued.kits).toBe(115);
    expect(preview.allQueued.region.targetKits).toBe(100);
    expect(preview.allQueued.token).not.toBe(preview.token);
    await expect(api.confirmSupplierBatch(f.id, admin, {
      regionId: "eu", token: preview.token, includeAll: true,
    })).rejects.toThrow(/preview changed/);
    const saved = await api.confirmSupplierBatch(f.id, admin, {
      regionId: "eu", token: preview.allQueued.token, includeAll: true,
    });
    expect(saved.batches).toHaveLength(1);
    expect(saved.batches[0].snapshot.kits).toBe(115);
    expect(saved.proposals[0].queuedKits).toBe(0);
    const replay = await api.confirmSupplierBatch(f.id, admin, {
      regionId: "eu", token: preview.allQueued.token, includeAll: true,
    });
    expect(replay.batches).toHaveLength(1);
  });
  it("rejects an all-queue preview if another paid order joins before confirmation", async () => {
    const f = await fixture([100, 15]);
    const current = await api.supplierData(f.id, admin);
    await store.db.update(store.orderLineItemsTable).set({ quantity: "16", lineTotal: "160" })
      .where(eq(store.orderLineItemsTable.orderId, f.ids[1]));
    await expect(api.confirmSupplierBatch(f.id, admin, {
      regionId: "eu", token: current.proposals[0].allQueued.token, includeAll: true,
    })).rejects.toThrow(/preview changed/);
    const after = await api.supplierData(f.id, admin);
    expect(after.batches).toHaveLength(0);
  });
  it("gates member summaries on membership and visibility, and highlights only active allocations", async () => {
    const { memberSupplierBatches } = await import("./member-supplier-batches");
    const f = await fixture([100]);
    await store.db.update(store.groupBuysTable).set({ forcedUsernames: ["synthetic-0"] }).where(eq(store.groupBuysTable.id, f.id));
    await expect(memberSupplierBatches(f.id, "synthetic-0")).rejects.toMatchObject({ status: 403 });
    const initial = await api.supplierData(f.id, admin);
    const visible = await api.saveSupplierConfig(f.id, admin, { expectedVersion: initial.version, config: { ...initial.config, showToMembers: true } });
    await expect(memberSupplierBatches(f.id, "not-a-member")).rejects.toMatchObject({ status: 404 });
    expect((await memberSupplierBatches(f.id, "synthetic-0")).batches).toEqual([]);
    const preview = visible.proposals[0];
    await api.confirmSupplierBatch(f.id, admin, { regionId: preview.region.id, token: preview.token });
    const summary = await memberSupplierBatches(f.id, "synthetic-0");
    expect(summary.batches).toHaveLength(1);
    expect(summary.batches[0]).toMatchObject({ isYourBatch: true, status: "Prepared", kits: 100 });
    expect(JSON.stringify(summary)).not.toMatch(/synthetic-0|grandTotal|trackingNumber|snapshot|productName|createdBy/);
    const joined = `batch-view-${f.id}`;
    await store.db.insert(store.accountsTable).values({ telegramUsername: joined });
    try {
      await store.db.insert(store.accountGroupBuysTable).values({ id: randomUUID(), accountId: joined, groupBuyId: f.id });
      const joinedView = await memberSupplierBatches(f.id, joined);
      expect(joinedView).toMatchObject({ batches: [], regions: [], countryRequired: true });
      await store.db.update(store.accountsTable).set({ country: "Germany" }).where(eq(store.accountsTable.telegramUsername, joined));
      const euView = await memberSupplierBatches(f.id, joined);
      expect(euView.batches).toEqual([]);
      expect(euView.regions[0].name).toBe("EU");
      expect(JSON.stringify(euView)).not.toContain(summary.batches[0].reference);
      await store.db.update(store.accountsTable).set({ country: "United States" }).where(eq(store.accountsTable.telegramUsername, joined));
      expect((await memberSupplierBatches(f.id, joined)).batches).toEqual([]);
    } finally {
      await store.db.delete(store.accountGroupBuysTable).where(and(eq(store.accountGroupBuysTable.accountId, joined), eq(store.accountGroupBuysTable.groupBuyId, f.id)));
      await store.db.delete(store.accountsTable).where(eq(store.accountsTable.telegramUsername, joined));
    }
    const current = await api.supplierData(f.id, admin);
    await api.saveSupplierConfig(f.id, admin, { expectedVersion: current.version, config: { ...current.config, showToMembers: false } });
    await expect(memberSupplierBatches(f.id, "synthetic-0")).rejects.toMatchObject({ status: 403 });
  });
  it("matches canonical member identities and shows only their allocated orders through vendor submission", async () => {
    const { memberSupplierBatches } = await import("./member-supplier-batches");
    const f = await fixture([50, 50, 100, 15], [
      { telegramUsername: "@Synthetic-Owner" }, { telegramUsername: "someone-else" },
      { telegramUsername: "synthetic-owner" }, { telegramUsername: "@SYNTHETIC-OWNER" },
    ]);
    await store.db.update(store.groupBuysTable).set({ forcedUsernames: ["@Synthetic-Owner", "someone-else", "synthetic-owner-other"] })
      .where(eq(store.groupBuysTable.id, f.id));
    let current = await api.saveSupplierConfig(f.id, admin, {
      expectedVersion: f.result.version, config: { ...f.result.config, showToMembers: true },
    });
    for (let i = 0; i < 2; i++) current = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: current.proposals[0].token });
    const first = current.batches.find((b: any) => b.snapshot.orders.some((o: any) => o.id === f.ids[0]));
    const before = await memberSupplierBatches(f.id, "synthetic-owner");
    expect(before.batches).toHaveLength(2);
    expect(before.batches.flatMap((b: any) => b.orders)).toEqual([
      { id: f.ids[0], code: "test-0", status: "Submitted" },
      { id: f.ids[2], code: "test-2", status: "Submitted" },
    ]);
    expect(before.regions).toEqual([expect.objectContaining({ kits: 15, yourOrderStatus: "included" })]);
    const similarName = await memberSupplierBatches(f.id, "synthetic-owner-other");
    expect(similarName.batches).toEqual([]);
    expect(JSON.stringify(similarName)).not.toContain(first.reference);
    await expect(memberSupplierBatches(f.id, "synthetic-owne")).rejects.toMatchObject({ status: 404 });
    await expect(memberSupplierBatches(f.id, "")).rejects.toMatchObject({ status: 404 });
    await api.orderSupplierBatch(f.id, first.id, admin, { confirm: true });
    const after = await memberSupplierBatches(f.id, "@SYNTHETIC-OWNER");
    expect(after.batches.find((b: any) => b.id === first.id)).toMatchObject({
      status: "Submitted to vendor", orders: [{ code: "test-0", status: "Processing" }],
    });
    expect(after.batches.find((b: any) => b.id !== first.id)).toMatchObject({
      status: "Prepared", orders: [{ code: "test-2", status: "Submitted" }],
    });
    expect(JSON.stringify(after)).not.toMatch(/someone-else|telegramUsername|snapshot|productName|test-1/);
    const persisted = await store.db.select().from(store.gbSupplierBatchesTable).where(eq(store.gbSupplierBatchesTable.id, first.id));
    expect(persisted[0]).toMatchObject({ state: "ordered", orderedBy: admin.username });
    expect(persisted[0].orderedAt).toBeInstanceOf(Date);
    await api.orderSupplierBatch(f.id, first.id, admin, { confirm: true });
    const [again] = await store.db.select().from(store.gbSupplierBatchesTable).where(eq(store.gbSupplierBatchesTable.id, first.id));
    expect(again.orderedAt).toEqual(persisted[0].orderedAt);
  });
  it("uses canonical identity for joined membership and profile fallback without bypassing sharing", async () => {
    const { memberSupplierBatches } = await import("./member-supplier-batches");
    const f = await fixture([100], [{ telegramUsername: "@SYNTHETIC-0" }]);
    const account = `Batch-Viewer-${f.id}`;
    await store.db.insert(store.accountsTable).values({ telegramUsername: account, country: "Germany" });
    try {
      await store.db.insert(store.accountGroupBuysTable).values({ id: randomUUID(), accountId: account, groupBuyId: f.id });
      const session = `@${account.toLowerCase()}`;
      await expect(memberSupplierBatches(f.id, session)).rejects.toMatchObject({ status: 403 });
      await api.saveSupplierConfig(f.id, admin, {
        expectedVersion: f.result.version, config: { ...f.result.config, showToMembers: true },
      });
      const view = await memberSupplierBatches(f.id, session);
      expect(view.countryRequired).toBe(false);
      expect(view.regions[0]).toMatchObject({ id: "eu" });
      expect(view.batches).toEqual([]);
    } finally {
      await store.db.delete(store.accountGroupBuysTable).where(and(eq(store.accountGroupBuysTable.accountId, account), eq(store.accountGroupBuysTable.groupBuyId, f.id)));
      await store.db.delete(store.accountsTable).where(eq(store.accountsTable.telegramUsername, account));
    }
  });
  it("returns only Direct shipping for a member's active direct order, without requiring a country", async () => {
    const { memberSupplierBatches } = await import("./member-supplier-batches");
    const f = await fixture([30, 100], [{ routingType: "direct", directShippingRequested: true, shippingCountry: null }]);
    await store.db.update(store.groupBuysTable).set({ forcedUsernames: ["synthetic-0"] }).where(eq(store.groupBuysTable.id, f.id));
    await expect(memberSupplierBatches(f.id, "synthetic-0")).rejects.toMatchObject({ status: 403 });
    const enabled = await api.saveSupplierConfig(f.id, admin, {
      expectedVersion: f.result.version, config: { ...f.result.config, showToMembers: true },
    });
    await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: enabled.proposals[0].token });
    const view = await memberSupplierBatches(f.id, "synthetic-0");
    expect(view).toMatchObject({ directShipping: true, directShippingOnly: true, countryRequired: false, batches: [], regions: [] });
    await expect(memberSupplierBatches(f.id, "outsider")).rejects.toMatchObject({ status: 404 });
  });
  it("does not mistake stale direct flags or cancelled direct orders for a direct-only member", async () => {
    const { memberSupplierBatches } = await import("./member-supplier-batches");
    const f = await fixture([30, 15], [
      { routingType: "direct", directShippingRequested: true, reshipperUsername: "synthetic-reshipper" },
      { routingType: "direct", directShippingRequested: true, status: "Cancelled", telegramUsername: "synthetic-0" },
    ]);
    await store.db.update(store.groupBuysTable).set({ forcedUsernames: ["synthetic-0"] }).where(eq(store.groupBuysTable.id, f.id));
    await api.saveSupplierConfig(f.id, admin, { expectedVersion: f.result.version, config: { ...f.result.config, showToMembers: true } });
    const view = await memberSupplierBatches(f.id, "synthetic-0");
    expect(view).toMatchObject({ directShipping: false, directShippingOnly: false });
    expect(view.regions[0]).toMatchObject({ kits: 30, yourOrderStatus: "included" });
  });
  it("shows mixed-route members only the non-direct order's regional progress", async () => {
    const { memberSupplierBatches } = await import("./member-supplier-batches");
    const f = await fixture([30, 15], [
      { routingType: "direct", directShippingRequested: true, shippingCountry: "UK" },
      { routingType: "reshipper", telegramUsername: "synthetic-0", shippingCountry: "Italy" },
    ]);
    await store.db.update(store.groupBuysTable).set({ forcedUsernames: ["synthetic-0"] }).where(eq(store.groupBuysTable.id, f.id));
    await api.saveSupplierConfig(f.id, admin, {
      expectedVersion: f.result.version, config: { ...f.result.config, showToMembers: true,
        regions: [...f.result.config.regions, { id: "uk", name: "UK", countries: ["GB"], targetKits: 100 }] },
    });
    const view = await memberSupplierBatches(f.id, "synthetic-0");
    expect(view).toMatchObject({ directShipping: true, directShippingOnly: false });
    expect(view.regions.map((r: any) => r.id)).toEqual(["eu"]);
    expect(view.regions[0].kits).toBe(15);
  });
  it("shares only each destination's queue and historical batches, without altering readiness or orders", async () => {
    const { memberSupplierBatches } = await import("./member-supplier-batches");
    const f = await fixture([100, 100, 100, 18.5, 34], [
      { shippingCountry: "Italy" }, { shippingCountry: "UK" }, { shippingCountry: "United States" },
      { shippingCountry: "Germany" }, { shippingCountry: "United Kingdom" },
    ]);
    await store.db.update(store.groupBuysTable).set({ forcedUsernames: ["synthetic-0", "synthetic-1", "synthetic-2", "synthetic-3", "synthetic-4"] })
      .where(eq(store.groupBuysTable.id, f.id));
    const initial = await api.supplierData(f.id, admin);
    await api.saveSupplierConfig(f.id, admin, { expectedVersion: initial.version, config: { ...initial.config, showToMembers: true,
      regions: [
        { id: "eu", name: "EU", countries: ["IT", "DE"], targetKits: 100 },
        { id: "uk", name: "UK", countries: ["GB"], targetKits: 100 },
        { id: "us", name: "US", countries: ["US"], targetKits: 100 },
      ] } });
    for (const regionId of ["eu", "uk", "us"]) {
      const current = await api.supplierData(f.id, admin);
      const proposal = current.proposals.find((p: any) => p.region.id === regionId);
      await api.confirmSupplierBatch(f.id, admin, { regionId, token: proposal.token });
    }
    const before = await store.db.select().from(store.gbSupplierSettingsTable).where(eq(store.gbSupplierSettingsTable.groupBuyId, f.id));
    const statusesBefore = await store.db.select({ id: store.ordersTable.id, status: store.ordersTable.status })
      .from(store.ordersTable).where(eq(store.ordersTable.groupBuyId, f.id));
    const eu = await memberSupplierBatches(f.id, "synthetic-0");
    const de = await memberSupplierBatches(f.id, "synthetic-3");
    const uk = await memberSupplierBatches(f.id, "synthetic-1");
    const us = await memberSupplierBatches(f.id, "synthetic-2");
    expect(eu.batches[0].orders.map((o: any) => o.id)).toEqual([f.ids[0]]);
    expect(uk.batches[0].orders.map((o: any) => o.id)).toEqual([f.ids[1]]);
    expect(us.batches[0].orders.map((o: any) => o.id)).toEqual([f.ids[2]]);
    expect(eu.regions).toEqual([]);
    expect(de.regions).toEqual([{ id: "eu", name: "EU", kits: 18.5, targetKits: 100, status: "Filling", yourOrderStatus: "included" }]);
    expect(uk.regions).toEqual([]);
    expect(us.regions).toEqual([]);
    const ukWaiting = await memberSupplierBatches(f.id, "synthetic-4");
    expect(ukWaiting.regions[0]).toMatchObject({ id: "uk", yourOrderStatus: "included" });
    for (const [view, region] of [[eu, "EU"], [uk, "UK"], [us, "US"]] as const) {
      expect(view.batches).toHaveLength(1);
      expect(view.batches[0]).toMatchObject({ region, kits: 100, targetKits: 100, isYourBatch: true, status: "Prepared" });
      expect(JSON.stringify(view)).not.toMatch(/synthetic-|snapshot|telegramUsername|trackingNumber|productName|token/);
    }
    expect(de.batches).toEqual([]);
    expect(await store.db.select().from(store.gbSupplierSettingsTable).where(eq(store.gbSupplierSettingsTable.groupBuyId, f.id))).toEqual(before);
    expect(await store.db.select({ id: store.ordersTable.id, status: store.ordersTable.status }).from(store.ordersTable)
      .where(eq(store.ordersTable.groupBuyId, f.id))).toEqual(statusesBefore);
  });
  it("does not let 30 direct kits make a 70-kit regional queue ready", async () => {
    const f = await fixture([70, 30], [{}, { routingType: "direct", directShippingRequested: true }]);
    const p = f.result.proposals[0];
    expect(p.queuedKits).toBe(70);
    expect(p.ready).toBe(false);
    expect(p.readyAt).toBeNull();
    expect(p.orders.map((o: any) => o.id)).toEqual([f.ids[0]]);
    expect(f.result.review.some((o: any) => o.id === f.ids[1])).toBe(false);
    expect(f.result.events.some((e: any) => e.kind === "ready")).toBe(false);
    await expect(api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: p.token })).rejects.toThrow(/no longer ready/);
  });
  it("returns only each member's assigned batches, never other batches in the same region", async () => {
    const { memberSupplierBatches } = await import("./member-supplier-batches");
    const f = await fixture([100, 100, 15], [{}, {}, { telegramUsername: "synthetic-0" }]);
    await store.db.update(store.groupBuysTable).set({ forcedUsernames: ["synthetic-0", "synthetic-1"] })
      .where(eq(store.groupBuysTable.id, f.id));
    let current = await api.saveSupplierConfig(f.id, admin, {
      expectedVersion: f.result.version, config: { ...f.result.config, showToMembers: true },
    });
    for (let i = 0; i < 2; i++) current = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: current.proposals[0].token });
    const first = current.batches.find((b: any) => b.snapshot.orders.some((o: any) => o.id === f.ids[0]));
    const second = current.batches.find((b: any) => b.id !== first.id);
    const a = await memberSupplierBatches(f.id, "synthetic-0");
    const b = await memberSupplierBatches(f.id, "synthetic-1");
    expect(a.batches.map((batch: any) => batch.reference)).toEqual([first.reference]);
    expect(b.batches.map((batch: any) => batch.reference)).toEqual([second.reference]);
    // Only the member with another unallocated order sees the filling queue.
    expect(a.regions).toEqual([expect.objectContaining({ id: "eu", kits: 15, yourOrderStatus: "included" })]);
    expect(b.regions).toEqual([]);
    expect(JSON.stringify(a)).not.toContain(second.reference);
    expect(JSON.stringify(b)).not.toContain(first.reference);
    await api.appendSupplierBatch(f.id, first.id, admin, {
      regionId: "eu", token: current.proposals[0].token, expectedBatchToken: first.snapshot.token,
    });
    const appended = await memberSupplierBatches(f.id, "synthetic-0");
    expect(appended.batches[0]).toMatchObject({ reference: first.reference, kits: 115 });
    expect(appended.regions).toEqual([]);
    // A new unpaid order still warrants progress, without claiming inclusion.
    await store.db.update(store.ordersTable).set({ telegramUsername: "synthetic-0", paymentStatus: "unpaid" })
      .where(eq(store.ordersTable.id, f.ids[1]));
    await api.releaseSupplierBatch(f.id, second.id, admin, { confirm: true, reason: "Synthetic new-order scenario" });
    const additional = await memberSupplierBatches(f.id, "synthetic-0");
    expect(additional.batches.map((batch: any) => batch.reference)).toEqual([first.reference]);
    expect(additional.regions).toEqual([expect.objectContaining({ id: "eu", yourOrderStatus: "not_included" })]);
    await store.db.update(store.ordersTable).set({ status: "Cancelled" }).where(eq(store.ordersTable.id, f.ids[1]));
    expect((await memberSupplierBatches(f.id, "synthetic-0")).regions).toEqual([]);
    await api.releaseSupplierBatch(f.id, first.id, admin, { confirm: true, reason: "Synthetic release" });
    expect((await memberSupplierBatches(f.id, "synthetic-0")).batches).toEqual([]);
    expect((await memberSupplierBatches(f.id, "synthetic-0")).regions).toHaveLength(1);
  });
  it("processes and exports 100 reshipper kits without including the separate direct order", async () => {
    const f = await fixture([70, 30, 30], [{}, { routingType: "direct", directShippingRequested: true }, { routingType: "reshipper" }]);
    const p = f.result.proposals[0];
    expect(p.kits).toBe(100);
    expect(p.orders.map((o: any) => o.id)).toEqual([f.ids[0], f.ids[2]]);
    const prepared = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: p.token });
    const b = prepared.batches[0];
    expect((await api.exportSupplierBatch(f.id, b.id, admin)).csv).not.toContain("test-1");
    await api.orderSupplierBatch(f.id, b.id, admin, { confirm: true });
    const [direct] = await store.db.select().from(store.ordersTable).where(eq(store.ordersTable.id, f.ids[1]));
    expect(direct.status).toBe("Submitted");
    const allocations = await store.db.select().from(store.gbSupplierAllocationsTable).where(eq(store.gbSupplierAllocationsTable.orderId, f.ids[1]));
    expect(allocations).toHaveLength(0);
  });
  it("blocks an unsent batch changed to Direct Shipping without rewriting its saved history", async () => {
    const f = await fixture([100, 10]);
    const prepared = await api.confirmSupplierBatch(f.id, admin, { regionId: "eu", token: f.result.proposals[0].token });
    const b = prepared.batches[0];
    await store.db.update(store.ordersTable).set({ routingType: "direct", directShippingRequested: true }).where(eq(store.ordersTable.id, f.ids[0]));
    const current = await api.supplierData(f.id, admin);
    expect(current.batches[0].exceptions[0].reason).toMatch(/Direct Shipping/);
    await expect(api.orderSupplierBatch(f.id, b.id, admin, { confirm: true })).rejects.toThrow(/exceptions/);
    await expect(api.exportSupplierBatch(f.id, b.id, admin)).rejects.toThrow(/blocked/);
    const released = await api.releaseSupplierBatch(f.id, b.id, admin, { confirm: true, reason: "Direct order must be handled separately" });
    expect(released.batches[0].snapshot.kits).toBe(100);
    expect(released.proposals[0].queuedKits).toBe(10);
  });
  it("reserves only a whole-order prefix, survives two concurrent confirmations, and starts the next queue", async () => {
    const f = await fixture();
    const p = f.result.proposals[0];
    expect(p.kits).toBe(105); expect(p.remainingKits).toBe(20);
    const results = await Promise.all([1,2].map(() => api.confirmSupplierBatch(f.id, admin, {regionId:"eu",token:p.token})));
    expect(results[0].batches).toHaveLength(1); expect(results[1].batches).toHaveLength(1);
    expect(results[0].batches[0].snapshot.orders.map((o: any) => o.id)).toEqual(f.ids.slice(0,2));
    expect(results[1].proposals[0].queuedKits).toBe(20);
    const rows = await store.db.select().from(store.gbSupplierAllocationsTable).where(inArray(store.gbSupplierAllocationsTable.orderId, f.ids));
    expect(rows).toHaveLength(2);
    await expect(protect.assertSupplierOrderEditable(store.db, [f.ids[0]])).rejects.toThrow(/Release the unsent batch/);
  });
  it("atomically marks only batch members Processing; payment fields and next queue stay unchanged; retry is idempotent", async () => {
    const f = await fixture();
    const prepared = await api.confirmSupplierBatch(f.id, admin, {regionId:"eu",token:f.result.proposals[0].token});
    const b = prepared.batches[0];
    const before = await store.db.select().from(store.ordersTable).where(inArray(store.ordersTable.id,f.ids));
    await Promise.all([1,2].map(() => api.orderSupplierBatch(f.id,b.id,admin,{confirm:true})));
    const after = await store.db.select().from(store.ordersTable).where(inArray(store.ordersTable.id,f.ids));
    for (const old of before) {
      const next = after.find((o:any)=>o.id===old.id);
      expect(next.status).toBe(old.id===f.ids[2]?"Submitted":"Processing");
      expect([next.grandTotal,next.paymentStatus,next.amountDue,next.paymentConfirmedAt]).toEqual([old.grandTotal,old.paymentStatus,old.amountDue,old.paymentConfirmedAt]);
    }
    const audits = await store.db.select().from(store.gbSupplierEventsTable).where(and(eq(store.gbSupplierEventsTable.groupBuyId,f.id),eq(store.gbSupplierEventsTable.kind,"ordered")));
    expect(audits).toHaveLength(1);
    await expect(api.releaseSupplierBatch(f.id,b.id,admin,{confirm:true,reason:"no"})).rejects.toThrow(/cannot be released/);
    const exported = await api.exportSupplierBatch(f.id,b.id,admin);
    expect(exported.csv).toContain("105");
  });
  it("rejects stale previews and stale settings without allocating anything", async () => {
    const f = await fixture();
    await store.db.update(store.ordersTable).set({amountDue:"1"}).where(eq(store.ordersTable.id,f.ids[0]));
    await expect(api.confirmSupplierBatch(f.id,admin,{regionId:"eu",token:f.result.proposals[0].token})).rejects.toThrow(/preview changed/);
    await expect(api.saveSupplierConfig(f.id,admin,{expectedVersion:0,config:f.result.config})).rejects.toThrow(/another session/);
    expect((await api.supplierData(f.id,admin)).batches).toHaveLength(0);
  });
  it("blocks send/export on a payment exception and rolls back supplier placement", async () => {
    const f = await fixture();
    const prepared = await api.confirmSupplierBatch(f.id,admin,{regionId:"eu",token:f.result.proposals[0].token});
    const b=prepared.batches[0];
    await store.db.update(store.ordersTable).set({amountDue:"5"}).where(eq(store.ordersTable.id,f.ids[0]));
    const state = await api.supplierData(f.id,admin);
    expect(state.batches[0].exceptions[0].reason).toMatch(/balance/);
    await expect(api.orderSupplierBatch(f.id,b.id,admin,{confirm:true})).rejects.toThrow(/exceptions/);
    await expect(api.exportSupplierBatch(f.id,b.id,admin)).rejects.toThrow(/blocked/);
    const [stored]=await store.db.select().from(store.gbSupplierBatchesTable).where(eq(store.gbSupplierBatchesTable.id,b.id));
    expect(stored.state).toBe("prepared"); expect(stored.orderedAt).toBeNull();
    const orders=await store.db.select().from(store.ordersTable).where(inArray(store.ordersTable.id,f.ids));
    expect(orders.every((o:any)=>o.status==="Submitted")).toBe(true);
  });
  it("flags cancelled, moved or modified orders; releases unsent snapshots without erasing history", async () => {
    const f = await fixture();
    const prepared=await api.confirmSupplierBatch(f.id,admin,{regionId:"eu",token:f.result.proposals[0].token});
    const b=prepared.batches[0];
    await store.db.update(store.ordersTable).set({status:"Cancelled"}).where(eq(store.ordersTable.id,f.ids[0]));
    expect((await api.supplierData(f.id,admin)).batches[0].exceptions[0].reason).toMatch(/Cancelled/);
    const released=await api.releaseSupplierBatch(f.id,b.id,admin,{confirm:true,reason:"Member cancelled before purchase"});
    expect(released.batches[0].state).toBe("released");
    expect(released.batches[0].snapshot.kits).toBe(105);
    await protect.assertSupplierOrderEditable(store.db,[f.ids[1]]);
    expect(released.proposals[0].queuedKits).toBe(30);
  });
  it("uses order destination, excludes tests/balances/history/OOS, and requires an explicit historical timestamp review", async () => {
    const f=await fixture([100,100,100]);
    await store.db.update(store.ordersTable).set({paymentStatus:"test_confirmed"}).where(eq(store.ordersTable.id,f.ids[0]));
    await store.db.update(store.ordersTable).set({status:"Processing"}).where(eq(store.ordersTable.id,f.ids[1]));
    await store.db.update(store.ordersTable).set({paymentConfirmedAt:null,shippingCountry:"UK"}).where(eq(store.ordersTable.id,f.ids[2]));
    let s=await api.saveSupplierConfig(f.id,admin,{expectedVersion:1,config:{...f.result.config,regions:[{id:"uk",name:"UK",countries:["GB"],targetKits:100}]}});
    expect(s.proposals[0].queuedKits).toBe(0);
    expect(s.review.find((r:any)=>r.id===f.ids[2]).canReviewHistorical).toBe(true);
    s=await api.reviewHistoricalSupplierOrder(f.id,f.ids[2],admin,{confirm:true});
    expect(s.proposals[0].kits).toBe(100);
    expect(s.proposals[0].orders[0]).toMatchObject({paidAt:null,historicalReviewed:true,country:"GB"});
    expect(s.proposals[0].orders[0].orderingAt).toBeTruthy();
    expect(s.review.some((r:any)=>r.id===f.ids[1])).toBe(false);
  });
  it("persists a single readiness event and timestamp across reads/reconciliation without sending member messages", async () => {
    const f=await fixture();
    await api.reconcileSupplierGroup(f.id); await api.reconcileSupplierGroup(f.id);
    const s=await api.supplierData(f.id,admin);
    expect(s.proposals[0].readyAt).toBe(f.result.proposals[0].readyAt);
    expect(s.events.filter((e:any)=>e.kind==="ready")).toHaveLength(1);
    expect(s.events.find((e:any)=>e.kind==="ready").recipient).toBe("synthetic-organiser");
    const logs=await store.db.select().from(store.telegramMessageLogsTable).where(eq(store.telegramMessageLogsTable.eventKey,`supplier-ready:${s.events.find((e:any)=>e.kind==="ready").id}`));
    expect(logs).toHaveLength(1);
    expect(logs[0].recipientUsername).toBe("synthetic-organiser");
  });
  it("enforces organiser ownership and admin-scoped sessions", async () => {
    const f=await fixture();
    await expect(api.supplierData(f.id,{username:"someone-else"})).rejects.toMatchObject({status:403});
    await expect(api.supplierData(f.id,{...admin,adminGbId:"other"})).rejects.toMatchObject({status:403});
    expect((await api.supplierData(f.id,{username:"@synthetic-organiser"})).groupBuy.id).toBe(f.id);
  });
  it("queues independent Admin and organiser alerts once when the enabled region fills", async () => {
    const f=await fixture([100],[],true);
    await api.reconcileSupplierGroup(f.id); await api.reconcileSupplierGroup(f.id);
    const s=await api.supplierData(f.id,admin);
    expect(s.events.filter((e:any)=>e.kind==="ready")).toHaveLength(1);
    const admins=s.events.filter((e:any)=>e.kind==="ready_admin");
    expect(admins).toHaveLength(1);
    expect(admins[0]).toMatchObject({telegram:"pending",recipient:null,detail:{
      region:"EU",kits:100,target:100,
    }});
    const {drainSupplierAlerts}=await import("./supplier-batch-worker");
    const {notifyUserFull,sendAdminMessageFull}=await import("./telegram");
    vi.mocked(notifyUserFull).mockClear();vi.mocked(sendAdminMessageFull).mockClear();
    await Promise.all([drainSupplierAlerts(f.id),drainSupplierAlerts(f.id)]);
    await drainSupplierAlerts(f.id);
    expect(notifyUserFull).toHaveBeenCalledTimes(1);
    expect(sendAdminMessageFull).toHaveBeenCalledTimes(1);
    expect(sendAdminMessageFull).toHaveBeenCalledWith(expect.stringContaining("100 kits / target 100"));
  });
  it("notifies Admin even when no organiser is assigned, but not below target", async () => {
    const f=await fixture([99],[],true);
    await store.db.update(store.groupBuysTable).set({organiserId:null}).where(eq(store.groupBuysTable.id,f.id));
    await api.reconcileSupplierGroup(f.id);
    expect((await api.supplierData(f.id,admin)).events.filter((e:any)=>e.kind.startsWith("ready"))).toHaveLength(0);
    await store.db.update(store.orderLineItemsTable).set({quantity:"100",lineTotal:"1000"}).where(eq(store.orderLineItemsTable.orderId,f.ids[0]));
    await store.db.update(store.ordersTable).set({productSubtotal:"1000",grandTotal:"1000"}).where(eq(store.ordersTable.id,f.ids[0]));
    await api.reconcileSupplierGroup(f.id);
    const s=await api.supplierData(f.id,admin);
    expect(s.events.find((e:any)=>e.kind==="ready_admin").telegram).toBe("pending");
    expect(s.events.find((e:any)=>e.kind==="ready").telegram).toBe("disabled");
  });
  it("respects the Telegram alert opt-out for both recipients", async () => {
    const f=await fixture([100]);
    const s=await api.supplierData(f.id,admin);
    expect(s.events.find((e:any)=>e.kind==="ready_admin").telegram).toBe("disabled");
    expect(s.events.find((e:any)=>e.kind==="ready").telegram).toBe("disabled");
  });
  it("retries a missing Admin destination independently without resending the organiser alert", async () => {
    const f=await fixture([100],[],true);
    const {drainSupplierAlerts}=await import("./supplier-batch-worker");
    const {notifyUserFull,sendAdminMessageFull}=await import("./telegram");
    vi.mocked(notifyUserFull).mockClear();vi.mocked(sendAdminMessageFull).mockClear();
    vi.mocked(sendAdminMessageFull).mockResolvedValueOnce({ok:false,chatId:""});
    await drainSupplierAlerts(f.id);
    const s=await api.supplierData(f.id,admin);
    const event=s.events.find((e:any)=>e.kind==="ready_admin");
    expect(event).toMatchObject({telegram:"retry",lastError:expect.stringContaining("not configured")});
    expect(s.events.find((e:any)=>e.kind==="ready").telegram).toBe("delivered");
    await store.db.update(store.gbSupplierEventsTable).set({availableAt:new Date(0)}).where(eq(store.gbSupplierEventsTable.id,event.id));
    await drainSupplierAlerts(f.id);
    expect(sendAdminMessageFull).toHaveBeenCalledTimes(2);
    expect(notifyUserFull).toHaveBeenCalledTimes(1);
    expect((await api.supplierData(f.id,admin)).events.find((e:any)=>e.kind==="ready_admin").telegram).toBe("delivered");
  });
  it("does not alert when supplier batching is disabled even if its queue is full", async () => {
    const f=await fixture([99],[],true);
    await api.saveSupplierConfig(f.id,admin,{expectedVersion:f.result.version,config:{...f.result.config,enabled:false}});
    await store.db.update(store.orderLineItemsTable).set({quantity:"100",lineTotal:"1000"}).where(eq(store.orderLineItemsTable.orderId,f.ids[0]));
    await api.reconcileSupplierGroup(f.id);
    expect((await api.supplierData(f.id,admin)).events.filter((e:any)=>e.kind.startsWith("ready"))).toHaveLength(0);
  });
  it("leases private readiness alerts across two workers without duplicate website or Telegram delivery", async () => {
    const f=await fixture();
    const event=f.result.events.find((e:any)=>e.kind==="ready");
    await store.db.update(store.gbSupplierEventsTable).set({telegram:"pending"}).where(eq(store.gbSupplierEventsTable.id,event.id));
    const {drainSupplierAlerts}=await import("./supplier-batch-worker");
    const {notifyUserFull}=await import("./telegram");
    vi.mocked(notifyUserFull).mockClear();
    await Promise.all([drainSupplierAlerts(f.id),drainSupplierAlerts(f.id)]);
    expect(notifyUserFull).toHaveBeenCalledTimes(1);
    expect(notifyUserFull).toHaveBeenCalledWith("synthetic-organiser","status",expect.any(String),undefined,
      expect.objectContaining({websiteAlreadyRecorded:true,eventKey:`supplier-ready:${event.id}`}));
    const [stored]=await store.db.select().from(store.gbSupplierEventsTable).where(eq(store.gbSupplierEventsTable.id,event.id));
    expect(stored.telegram).toBe("delivered");
  });
  it("does not blindly resend an interrupted Telegram delivery", async () => {
    const f=await fixture(); const event=f.result.events.find((e:any)=>e.kind==="ready");
    await store.db.update(store.gbSupplierEventsTable).set({telegram:"sending",availableAt:new Date(0)}).where(eq(store.gbSupplierEventsTable.id,event.id));
    const {drainSupplierAlerts}=await import("./supplier-batch-worker");
    const {notifyUserFull}=await import("./telegram");
    vi.mocked(notifyUserFull).mockClear();
    await drainSupplierAlerts(f.id);
    expect(notifyUserFull).not.toHaveBeenCalled();
    const [stored]=await store.db.select().from(store.gbSupplierEventsTable).where(eq(store.gbSupplierEventsTable.id,event.id));
    expect(stored.telegram).toBe("delivery_uncertain");
  });
});
