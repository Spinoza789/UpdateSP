import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getTableName } from "drizzle-orm";
import express from "express";
import type { Server } from "node:http";

const state = vi.hoisted(() => ({
  orders: [] as any[], lines: [] as any[], writes: [] as Array<{ table: string; values: any }>,
}));
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  const tx = {
    select() {
      let table = "";
      const query: any = {
        from(t: any) { table = getTableName(t); return query; },
        where() { return query; }, orderBy() { return query; }, for() { return query; },
        then(resolve: any, reject: any) {
          const rows = table === "group_buys"
            ? [{ id: "G", name: "Group", currency: "USD", editEnabled: true, canEditQuantities: true }]
            : table === "orders" ? state.orders : table === "order_line_items" ? state.lines : [];
          return Promise.resolve(rows).then(resolve, reject);
        },
      };
      return query;
    },
    execute: async () => ({ rows: state.orders.map(order => ({ id: order.id })) }),
    update(t: any) {
      const table = getTableName(t);
      const query: any = {
        set(values: any) { state.writes.push({ table, values }); return query; },
        where() { return query; }, returning: async () => [{ id: "saved" }],
        then(resolve: any, reject: any) { return Promise.resolve([]).then(resolve, reject); },
      };
      return query;
    },
    insert(t: any) {
      return { values: async (values: any) => { state.writes.push({ table: getTableName(t), values }); } };
    },
    delete(t: any) {
      state.writes.push({ table: getTableName(t), values: { deleted: true } });
      return { where: async () => [] };
    },
  };
  return { ...schema, db: { ...tx, transaction: async (fn: any) => fn(tx) } };
});
vi.mock("../middleware/require-organiser", () => ({
  requireOrganiser(req: any, _res: any, next: any) { req.organiser = { telegramUsername: "lead" }; next(); },
}));
vi.mock("../lib/addition-order-references", () => ({ ensureAdditionReferences: vi.fn(async () => {}) }));
vi.mock("../lib/audit-log", () => ({ writeLog: vi.fn(async () => {}) }));
import router from "./organiser-combine-orders";

let server: Server, base: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json(), router);
  await new Promise<void>(resolve => { server = app.listen(0, "127.0.0.1", resolve); });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
beforeEach(() => {
  const order = {
    id: "A", code: "100", groupBuyId: "G", telegramUsername: "member", status: "Submitted", deletedAt: null,
    orderType: "group_buy", paymentStatus: "confirmed", grandTotal: "10", productSubtotal: "10",
    shippingAddress: "10 Example Road", shippingCountry: "GB", deliveryMethod: "Post",
  };
  state.orders = [order, { ...order, id: "B", code: "101" }];
  state.lines = [
    { id: "L1", orderId: "A", productId: "", productName: "Custom A", quantity: "1", unitPrice: "10", lineTotal: "10" },
    { id: "L2", orderId: "B", productId: "", productName: "Custom B", quantity: "1", unitPrice: "10", lineTotal: "10" },
  ];
  state.writes = [];
});
async function combine(confirm = false, expectedMode = "merge") {
  const response = await fetch(`${base}/organiser/group-buys/G/orders/A/combine`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ otherOrderId: "B", confirm, expectedMode }),
  });
  return { status: response.status, body: await response.json() as any };
}

describe("organiser combine delivery and custom-item safeguards", () => {
  it("previews different destinations as link-only without writes", async () => {
    state.orders[1].shippingAddress = "20 Other Road";
    const result = await combine();
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ mode: "link", done: false });
    expect(state.writes).toEqual([]);
  });

  it("rejects a previously previewed full merge after the delivery details change", async () => {
    expect((await combine()).body.mode).toBe("merge");
    state.orders[1].shippingCountry = "NL";
    expect((await combine(true)).status).toBe(409);
    expect(state.writes).toEqual([]);
  });

  it("links different deliveries without overwriting addresses, money or line items", async () => {
    state.orders[1].inpostQrCode = "different-label";
    const result = await combine(true, "link");
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ mode: "link", done: true });
    expect(state.writes.filter(write => write.table === "orders")).toEqual([
      { table: "orders", values: { additionOfOrderId: "A" } },
    ]);
    expect(state.writes.some(write => write.table === "order_line_items")).toBe(false);
  });

  it("moves the other custom line intact instead of deleting it during a safe merge", async () => {
    const result = await combine(true);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ mode: "merge", done: true });
    expect(state.writes.filter(write => write.table === "order_line_items")).toEqual([
      { table: "order_line_items", values: { orderId: "A" } },
    ]);
  });
});
