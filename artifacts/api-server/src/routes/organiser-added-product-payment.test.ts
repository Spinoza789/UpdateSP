import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { getTableName } from "drizzle-orm";

// Each table has a queue of SELECT results, consumed in the order the route
// reads them; the last entry repeats. Writes are recorded for assertions.
const state = vi.hoisted(() => ({
  selects: {} as Record<string, unknown[][]>,
  inserts: [] as Array<{ table: string; values: any }>,
  updates: [] as Array<{ table: string; values: any }>,
  notifications: [] as Array<{ username: string; pref: string; text: string }>,
}));
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  const next = (table: string) => {
    const queue = state.selects[table] ?? [];
    return (queue.length > 1 ? queue.shift() : queue[0]) ?? [];
  };
  const tx = {
    select() {
      let table = "";
      const query: any = {
        from(t: any) { table = getTableName(t); return query; },
        innerJoin() { return query; }, where() { return query; }, for() { return query; }, limit() { return query; },
        then(resolve: any, reject: any) { return Promise.resolve(next(table)).then(resolve, reject); },
      };
      return query;
    },
    insert(t: any) {
      return { values: async (values: any) => { state.inserts.push({ table: getTableName(t), values }); } };
    },
    update(t: any) {
      const table = getTableName(t);
      let values: any;
      const query: any = {
        set(v: any) { values = v; state.updates.push({ table, values }); return query; },
        where() { return query; },
        returning(fields?: Record<string, unknown>) {
          const row = {
            id: "O1", code: "GB-1", status: "Submitted", paymentStatus: "confirmed", adminNotes: null, trackingNumber: null,
            paymentTxHash: null, grandTotal: values.grandTotal ?? "100.00", productSubtotal: values.productSubtotal ?? "100.00",
            amountDue: values.amountDue ?? "0.00", balancePaymentStatus: values.balancePaymentStatus ?? null,
            trackingNumbers: null, paymentTxHashes: null, ...values,
          };
          return Promise.resolve([fields
            ? Object.fromEntries(Object.keys(fields).map(key => [key, row[key as keyof typeof row]]))
            : row]);
        },
        then(resolve: any, reject: any) { return Promise.resolve([]).then(resolve, reject); },
      };
      return query;
    },
  };
  return { ...schema, pool: {}, db: { ...tx, transaction: async (action: any) => action(tx) } };
});
vi.mock("../middleware/require-organiser", () => ({
  requireOrganiser(req: any, _res: any, next: any) { req.organiser = { telegramUsername: "lead" }; next(); },
}));
vi.mock("../lib/refund-mutation-guard", () => ({
  assertNoActiveRefund: vi.fn(async () => {}),
  assertNoActiveRefunds: vi.fn(async () => {}),
  refundMutableOrderWhere: (where: unknown) => where,
  RefundMutationBlockedError: class extends Error {},
  withRefundMutationGuard: async (database: any, _ids: string[], mutate: any) => database.transaction(mutate),
}));
vi.mock("../lib/audit-log", () => ({ writeLog: vi.fn(async () => {}) }));
vi.mock("../lib/activity-log", () => ({ logCustomerActivity: vi.fn(async () => {}) }));
vi.mock("../lib/telegram", () => ({
  notifyUser: vi.fn(async (username: string, pref: string, text: string) => { state.notifications.push({ username, pref, text }); }),
  notifyUserFromTemplate: vi.fn(async () => {}),
  sendTelegramMessage: vi.fn(async () => {}),
  sendAdminFromTemplate: vi.fn(async () => {}),
}));
import organiser from "./organiser";

let server: Server, base: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json(), organiser);
  await new Promise<void>(resolve => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

const group = {
  id: "G", name: "Spring GB", currency: "GBP", organiserOrderEditEnabled: true, organiserCanEditQuantities: true,
  organiserCanEditStatus: true, organiserCanEditPaymentStatus: true, organiserCanEditTracking: true,
  organiserCanEditNotes: true, organiserCanEditTxId: true,
  adminFeeEnabled: false, adminFeeType: null, adminFeeAmount: null, adminFeeLabel: null,
};
const product = { productId: "P2", priceOverride: null, productName: "Added Kit", basePrice: "20.00" };
function order(overrides: Record<string, unknown> = {}) {
  return {
    id: "O1", code: "GB-1", telegramUsername: "member", orderType: "group_buy", grandTotal: "100.00",
    paymentStatus: "confirmed", balancePaymentStatus: null, amountDue: "0.00",
    deliveryPrice: "0", vendorShipping: "0", tip: "0", testingContribution: "0", adminFee: "0", adminFeeLabel: null,
    ...overrides,
  };
}
const existingLine = { id: "L1", productId: "P1", productName: "Original Kit", quantity: "1", unitPrice: "100.00", lineTotal: "100.00", isOos: false };
const addedLine = { id: "L2", productId: "P2", productName: "Added Kit", quantity: "2", unitPrice: "20.00", lineTotal: "40.00", isOos: false };

beforeEach(() => {
  state.inserts = []; state.updates = []; state.notifications = [];
  state.selects = { group_buys: [[group]], group_buy_products: [[product]], gb_half_kit_claims: [[]] };
});
const orderUpdate = () => state.updates.filter(update => update.table === "orders").at(-1)?.values;
const lineInserts = () => state.inserts.filter(insert => insert.table === "order_line_items");
const balanceNotes = () => state.inserts.filter(insert => insert.table === "order_notes").map(insert => insert.values);
async function call(method: string, path: string, body: unknown) {
  const response = await fetch(`${base}${path}`, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}

describe("organiser order edit: payment request for added products", () => {
  const edit = (requestPayment?: unknown, current = order()) => {
    state.selects.orders = [[current], [current]];
    // current items, existing product ids, then the refreshed list
    state.selects.order_line_items = [[existingLine], [existingLine], [existingLine, addedLine]];
    return call("PATCH", "/organiser/group-buys/G/orders/O1", {
      lineItems: [{ id: "L1", quantity: 1 }, { productId: "P2", quantity: 2 }],
      ...(requestPayment === undefined ? {} : { requestPayment }),
    });
  };

  it("adds the products total to a paid order's outstanding balance and notifies the customer", async () => {
    const result = await edit({ mode: "products" });
    expect(result.status).toBe(200);
    expect(lineInserts()).toHaveLength(1);
    expect(orderUpdate()).toMatchObject({ grandTotal: "140", amountDue: "40.00", balancePaymentStatus: "unpaid", balanceCryptoQuote: null });
    expect(result.body.order).toMatchObject({ amountDue: 40, balancePaymentStatus: "unpaid" });
    expect(result.body.paymentRequest).toEqual({ requested: true, amount: 40, amountDue: 40 });
    // A staff note records which products the balance is for.
    expect(balanceNotes()).toHaveLength(1);
    expect(balanceNotes()[0]).toMatchObject({ orderId: "O1", author: "lead" });
    expect(balanceNotes()[0].id).toMatch(/^payment-request:/);
    expect(balanceNotes()[0].body).toBe("Payment requested · GBP 40.00 · @lead\n• Added Kit × 2 — 40.00");
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0]).toMatchObject({ username: "member", pref: "payment" });
    expect(state.notifications[0].text).toContain("<b>Amount requested:</b> £40.00");
  });

  it("requests the organiser's own amount on top of an existing balance", async () => {
    const result = await edit({ mode: "custom", amount: 25 }, order({ amountDue: "10.00", balancePaymentStatus: "unpaid" }));
    expect(result.status).toBe(200);
    expect(orderUpdate()).toMatchObject({ amountDue: "35.00", balancePaymentStatus: "unpaid" });
    expect(result.body.paymentRequest).toEqual({ requested: true, amount: 25, amountDue: 35 });
  });

  it("leaves the balance alone when no payment is requested", async () => {
    const result = await edit();
    expect(result.status).toBe(200);
    expect(orderUpdate()).not.toHaveProperty("amountDue");
    expect(orderUpdate()).not.toHaveProperty("balancePaymentStatus");
    expect(result.body.paymentRequest).toEqual({ requested: false, reason: "no_request" });
    expect(balanceNotes()).toHaveLength(0);
    expect(state.notifications).toHaveLength(0);
  });

  it("does not double-charge an unpaid order: the new total already covers the products", async () => {
    const result = await edit({ mode: "products" }, order({ paymentStatus: "unpaid" }));
    expect(result.status).toBe(200);
    expect(orderUpdate()).toMatchObject({ grandTotal: "140" });
    expect(orderUpdate()).not.toHaveProperty("amountDue");
    expect(result.body.paymentRequest).toEqual({ requested: false, reason: "included_in_order_total" });
    expect(state.notifications).toHaveLength(0);
  });

  it("refuses while the customer's balance payment awaits confirmation, with no notification", async () => {
    const result = await edit({ mode: "products" }, order({ amountDue: "10.00", balancePaymentStatus: "pending_confirmation" }));
    expect(result.status).toBe(409);
    expect(result.body.code).toBe("balance_payment_pending");
    expect(orderUpdate()).toBeUndefined();
    expect(state.notifications).toHaveLength(0);
  });

  it.each([{ mode: "custom", amount: 0 }, { mode: "custom", amount: "25" }, { mode: "all" }])(
    "rejects the invalid request %j before any write", async requestPayment => {
      const result = await edit(requestPayment);
      expect(result.status).toBe(400);
      expect(state.inserts).toHaveLength(0);
      expect(state.updates).toHaveLength(0);
    });

  it("refuses a request on an order with an active half-kit claim", async () => {
    state.selects.gb_half_kit_claims = [[{ id: "claim" }]];
    const result = await edit({ mode: "products" });
    expect(result.status).toBe(409);
    expect(state.updates).toHaveLength(0);
  });
});

describe("organiser section save response", () => {
  it("returns all saved transaction references so the UI can retain them", async () => {
    state.selects.orders = [[order()], [order()]];
    const result = await call("PATCH", "/organiser/group-buys/G/orders/O1", { paymentTxHashes: ["tx-1", "tx-2"] });
    expect(result.status).toBe(200);
    expect(result.body.order.paymentTxHashes).toEqual(["tx-1", "tx-2"]);
  });

  it("returns the saved tracking array, not only its first number", async () => {
    state.selects.orders = [[order()], [order()]];
    const result = await call("PATCH", "/organiser/group-buys/G/orders/O1", { trackingNumbers: ["TRACK1", "TRACK2"] });
    expect(result.status).toBe(200);
    expect(result.body.order.trackingNumbers).toEqual(["TRACK1", "TRACK2"]);
  });
});

describe("organiser order edit: custom items", () => {
  const customLine = { id: "L3", productId: "", productName: "Bac water 30ml", quantity: "2", unitPrice: "7.50", lineTotal: "15.00", isOos: false };
  const editCustom = (item: Record<string, unknown>, requestPayment?: unknown) => {
    const current = order();
    state.selects.orders = [[current], [current]];
    // current items, then the refreshed list (no catalogue product is added, so no "existing ids" read)
    state.selects.order_line_items = [[existingLine], [existingLine, customLine]];
    return call("PATCH", "/organiser/group-buys/G/orders/O1", {
      lineItems: [{ id: "L1", quantity: 1 }, { custom: true, ...item }],
      ...(requestPayment === undefined ? {} : { requestPayment }),
    });
  };

  it("adds a typed item with its own price, outside the group buy's catalogue", async () => {
    const result = await editCustom({ productName: "  Bac water 30ml ", unitPrice: 7.5, quantity: 2 });
    expect(result.status).toBe(200);
    expect(lineInserts()).toHaveLength(1);
    expect(lineInserts()[0]).toMatchObject({
      table: "order_line_items",
      values: { orderId: "O1", productId: "", productName: "Bac water 30ml", quantity: "2", unitPrice: "7.50", lineTotal: "15.00" },
    });
    expect(orderUpdate()).toMatchObject({ productSubtotal: "115", grandTotal: "115" });
  });

  it("can request payment for a custom item on a paid order", async () => {
    const result = await editCustom({ productName: "Bac water 30ml", unitPrice: 7.5, quantity: 2 }, { mode: "products" });
    expect(result.status).toBe(200);
    expect(orderUpdate()).toMatchObject({ amountDue: "15.00", balancePaymentStatus: "unpaid" });
    expect(state.notifications[0].text).toContain("• Bac water 30ml × 2");
  });

  it.each([
    [{ productName: "", unitPrice: 5, quantity: 1 }],
    [{ productName: "x".repeat(201), unitPrice: 5, quantity: 1 }],
    [{ productName: "Item", unitPrice: -1, quantity: 1 }],
    [{ productName: "Item", unitPrice: "abc", quantity: 1 }],
    [{ productName: "Item", unitPrice: 5, quantity: 0 }],
    [{ productName: "Item", unitPrice: 1_000_000, quantity: 1 }],
  ])("rejects the invalid custom item %j without writing anything", async item => {
    const result = await editCustom(item);
    expect(result.status).toBe(400);
    expect(state.inserts).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
  });
});

describe("organiser bulk add product: payment request", () => {
  const bulk = (orders: ReturnType<typeof order>[], requestPayment?: unknown) => {
    state.selects.orders = orders.map(row => [row]);
    // per order: "already has it?" (no), then all lines after the insert
    state.selects.order_line_items = orders.flatMap(() => [[], [{ lineTotal: "100.00" }, { lineTotal: "40.00" }]]);
    return call("POST", "/organiser/group-buys/G/orders/bulk-add-product", {
      orderIds: orders.map(row => row.id), productId: "P2", quantity: 2,
      ...(requestPayment === undefined ? {} : { requestPayment }),
    });
  };
  const orderUpdates = () => state.updates.filter(update => update.table === "orders").map(update => update.values);

  it("requests payment only from orders that are already paid", async () => {
    const result = await bulk([
      order({ id: "O1", code: "GB-1", telegramUsername: "paid_member" }),
      order({ id: "O2", code: "GB-2", telegramUsername: "unpaid_member", paymentStatus: "unpaid" }),
    ], { mode: "products" });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ added: 2, skipped: 0, paymentRequested: 1, paymentRequestedTotal: 40 });
    const [paid, unpaid] = orderUpdates();
    expect(paid).toMatchObject({ grandTotal: "140", amountDue: "40.00", balancePaymentStatus: "unpaid" });
    expect(unpaid).toMatchObject({ grandTotal: "140" });
    expect(unpaid).not.toHaveProperty("amountDue");
    expect(state.notifications.map(n => n.username)).toEqual(["paid_member"]);
  });

  it("applies the organiser's own amount to each paid order", async () => {
    const result = await bulk([order({ id: "O1" }), order({ id: "O2", amountDue: "5.00", balancePaymentStatus: "unpaid" })],
      { mode: "custom", amount: 12.5 });
    expect(result.body).toMatchObject({ paymentRequested: 2, paymentRequestedTotal: 25 });
    expect(orderUpdates().map(values => values.amountDue)).toEqual(["12.50", "17.50"]);
  });

  it("keeps the previous behaviour without a request", async () => {
    const result = await bulk([order()]);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ added: 1, paymentRequested: 0 });
    expect(orderUpdates()[0]).not.toHaveProperty("amountDue");
    expect(state.notifications).toHaveLength(0);
  });

  it("stops with a conflict naming the order whose balance payment is pending", async () => {
    const result = await bulk([order({ id: "O1", code: "GB-9", amountDue: "10.00", balancePaymentStatus: "verifying" })], { mode: "products" });
    expect(result.status).toBe(409);
    expect(result.body.error).toContain("GB-9");
    expect(state.notifications).toHaveLength(0);
  });
});
