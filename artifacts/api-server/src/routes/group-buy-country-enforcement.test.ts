import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";
import { getTableName } from "drizzle-orm";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const state = vi.hoisted(() => ({
  country: "GB" as string | null,
  group: {} as Record<string, any>,
  order: {} as Record<string, any>,
  writes: [] as Record<string, any>[],
}));
vi.mock("@workspace/db", async () => ({
  ...await import("@workspace/db/schema"),
  pool: {},
  db: {
    select() {
      let table = "";
      const query = {
        from(value: any) { table = getTableName(value); return query; },
        where() { return query; },
        limit() { return query; },
        innerJoin() { return query; },
        leftJoin() { return query; },
        then(resolve: any, reject: any) {
          const rows = table === "accounts" ? [{ telegramUsername: "member", accountStatus: "active", country: state.country }]
            : table === "group_buys" ? [state.group]
            : table === "account_group_buys" ? [{ id: "membership", groupBuyId: "A94WA", countryLegId: null }]
            : table === "delivery_methods" ? [{ id: "post", name: "Post", price: "0" }]
            : table === "orders" ? [state.order] : [];
          return Promise.resolve(rows).then(resolve, reject);
        },
      };
      return query;
    },
    update() {
      let patch = {};
      const query = {
        set(value: any) { patch = value; state.writes.push(value); return query; },
        where() { return query; },
        returning() { return query; },
        then(resolve: any, reject: any) {
          return Promise.resolve([{ ...state.order, ...patch }]).then(resolve, reject);
        },
      };
      return query;
    },
  },
}));
vi.mock("../lib/audit-log", () => ({ writeLog: async () => undefined }));
vi.mock("../lib/activity-log", () => ({ logCustomerActivity: async () => undefined }));
vi.mock("../lib/supplier-batch-protection", () => ({ assertSupplierOrderEditable: async () => undefined }));

import orders from "./orders";
import account from "./account";
import { getJwtSecret } from "../middleware/account-auth";

let server: Server, base: string;
async function request(method: string, path: string, body: Record<string, unknown>, signedIn = true) {
  const cookie = jwt.sign({ telegramUsername: "member", jti: "country-test" }, getJwtSecret(), { expiresIn: "1h" });
  const response = await fetch(`${base}/api${path}`, {
    method, headers: { "Content-Type": "application/json", ...(signedIn ? { Cookie: `account_session=${cookie}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}
const checkout = (shippingCountry: unknown) => ({
  telegramUsername: "@member", code: "12345", groupBuyId: "A94WA", deliveryMethodId: "post",
  lineItems: [{ productId: "p1", productName: "Test product", quantity: 1, unitPrice: 10, lineTotal: 10 }],
  shippingCountry,
});
beforeAll(async () => {
  const app = express();
  app.use(cookieParser(), express.json());
  // Only the router serving this request runs; unrelated account middleware
  // must not change how the order router is authenticated.
  app.use("/api", (req, res, next) =>
    (req.path.startsWith("/account/") ? account : orders)(req, res, next));
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: error.message });
  });
  server = await new Promise(resolve => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
beforeEach(() => {
  state.country = "GB";
  state.group = { id: "A94WA", status: "active", allowedCountries: ["United Kingdom"], excludedCountries: [] };
  state.order = {
    id: "order-1", code: "12345", pin: "0000", telegramUsername: "@member",
    groupBuyId: "A94WA", shippingCountry: "United Kingdom", orderType: "group_buy",
    status: "Submitted", paymentStatus: "confirmed",
  };
  state.writes = [];
});

describe("group-buy countries at checkout", () => {
  it.each([
    ["GB", "Poland"], ["NL", "Netherlands"], ["NL", "GB"],
    [null, "GB"], ["GB", "  "], ["GB", "ZZ"],
  ])("rejects an existing member with profile %s and delivery %s before writes", async (profile, destination) => {
    state.country = profile;
    const response = await request("POST", "/orders", checkout(destination));
    expect(response.status, JSON.stringify(response.body)).toBe(403);
    expect(response.body.code).toBe("GROUP_BUY_COUNTRY_RESTRICTED");
    expect(state.writes).toEqual([]);
  });
  it("enforces excluded destinations as well as allowed destinations", async () => {
    state.group.allowedCountries = null;
    state.group.excludedCountries = ["NL"];
    const response = await request("POST", "/orders", checkout("Netherlands"));
    expect(response.status).toBe(403);
    expect(response.body.code).toBe("GROUP_BUY_COUNTRY_RESTRICTED");
  });
  it("does not bypass restrictions for direct shipping", async () => {
    const response = await request("POST", "/orders", {
      ...checkout("Poland"), deliveryMethodId: "__direct_shipping", directShippingRequested: true,
    });
    expect(response.status).toBe(403);
    expect(response.body.code).toBe("GROUP_BUY_COUNTRY_RESTRICTED");
  });
  it.each(["GB", "UK", "United Kingdom"])("lets an eligible %s checkout reach normal catalogue validation", async country => {
    const response = await request("POST", "/orders", checkout(country));
    expect(response.status, JSON.stringify(response.body)).toBe(400); // The fixture deliberately has no catalogue products.
    expect(response.body.code).not.toBe("GROUP_BUY_COUNTRY_RESTRICTED");
  });
});

describe("country changes on existing orders", () => {
  it("rejects an overseas country in a full customer order edit", async () => {
    const response = await request("PUT", "/orders/order-1", checkout("Poland"));
    expect(response.status).toBe(403);
    expect(response.body.code).toBe("GROUP_BUY_COUNTRY_RESTRICTED");
    expect(state.writes).toEqual([]);
  });
  it("rejects clearing a destination through a full order edit", async () => {
    const response = await request("PUT", "/orders/order-1", checkout(""));
    expect(response.status).toBe(403);
    expect(response.body.code).toBe("GROUP_BUY_COUNTRY_RESTRICTED");
    expect(state.writes).toEqual([]);
  });
  it("rejects overseas destinations through the signed-in address endpoint", async () => {
    const response = await request("POST", "/account/orders/order-1/shipping-address", {
      shippingName: "Test recipient", shippingAddress: "Test address", shippingCountry: "Poland",
    });
    expect(response.status).toBe(403);
    expect(response.body.code).toBe("GROUP_BUY_COUNTRY_RESTRICTED");
    expect(state.writes).toEqual([]);
  });
  it("preserves ordinary address corrections on already-existing overseas orders", async () => {
    state.country = "NL";
    state.order.shippingCountry = "Netherlands";
    const response = await request("POST", "/account/orders/order-1/shipping-address", {
      shippingName: "Corrected recipient", shippingAddress: "Corrected address", shippingCountry: "Netherlands",
    });
    expect(response.status).toBe(200);
    expect(state.writes).toHaveLength(1);
  });
  it("continues accepting UK aliases on address corrections", async () => {
    const response = await request("POST", "/account/orders/order-1/shipping-address", {
      shippingName: "Test recipient", shippingAddress: "Test address", shippingCountry: "UK",
    });
    expect(response.status).toBe(200);
  });
  it("does not restore anonymous access to the legacy address endpoint", async () => {
    const response = await request("POST", "/orders/order-1/shipping-address", {
      telegramUsername: "@member", pin: "0000", shippingName: "Test", shippingAddress: "Address", shippingCountry: "GB",
    }, false);
    expect(response.status).toBe(410);
    expect(state.writes).toEqual([]);
  });
});
