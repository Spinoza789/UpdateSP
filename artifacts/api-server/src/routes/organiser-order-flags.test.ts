import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { getTableName } from "drizzle-orm";

const state = vi.hoisted(() => ({
  group: true as boolean, order: { flaggedAt: null as Date | null } as { flaggedAt: Date | null } | null,
  updates: [] as any[],
}));
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  const db = {
    select() {
      let table = "";
      const query: any = {
        from(t: any) { table = getTableName(t); return query; }, where() { return query; },
        then(resolve: any, reject: any) {
          const rows = table === "group_buys" ? (state.group ? [{ id: "G" }] : []) : (state.order ? [state.order] : []);
          return Promise.resolve(rows).then(resolve, reject);
        },
      };
      return query;
    },
    update() {
      let values: any;
      const query: any = {
        set(v: any) { values = v; state.updates.push(v); return query; }, where() { return query; },
        returning() { return Promise.resolve([{ flaggedAt: values.organiserFlaggedAt, flagNote: values.organiserFlagNote }]); },
      };
      return query;
    },
  };
  return { ...schema, pool: {}, db };
});
vi.mock("../middleware/require-organiser", () => ({
  requireOrganiser(req: any, _res: any, next: any) { req.organiser = { telegramUsername: "lead" }; next(); },
}));
import router from "./organiser-order-flags";

let server: Server, base: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json(), router);
  await new Promise<void>(resolve => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
beforeEach(() => { state.group = true; state.order = { flaggedAt: null }; state.updates = []; });
async function flag(body: unknown) {
  const response = await fetch(`${base}/organiser/group-buys/G/orders/O1/flag`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}

describe("organiser order flags", () => {
  it("flags an order with a trimmed note", async () => {
    const result = await flag({ flagged: true, note: "  Check address with customer " });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true, flagged: true, flagNote: "Check address with customer" });
    expect(state.updates[0].organiserFlaggedAt).toBeInstanceOf(Date);
  });

  it("keeps the original flag time when only the note changes", async () => {
    const first = new Date("2026-11-01T10:00:00Z");
    state.order = { flaggedAt: first };
    await flag({ flagged: true, note: "Updated note" });
    expect(state.updates[0]).toEqual({ organiserFlaggedAt: first, organiserFlagNote: "Updated note" });
  });

  it("flags without a note and clears both fields when unflagged", async () => {
    expect((await flag({ flagged: true })).body).toMatchObject({ flagged: true, flagNote: null });
    const cleared = await flag({ flagged: false, note: "ignored" });
    expect(cleared.body).toMatchObject({ flagged: false, flagNote: null });
    expect(state.updates[1]).toEqual({ organiserFlaggedAt: null, organiserFlagNote: null });
  });

  it.each([[{}], [{ flagged: "yes" }], [{ flagged: true, note: 5 }], [{ flagged: true, note: "x".repeat(501) }]])(
    "rejects %j without writing", async body => {
      expect((await flag(body)).status).toBe(400);
      expect(state.updates).toHaveLength(0);
    });

  it("refuses another organiser's group buy and unknown orders", async () => {
    state.group = false;
    expect((await flag({ flagged: true })).status).toBe(404);
    state.group = true; state.order = null;
    expect((await flag({ flagged: true })).status).toBe(404);
    expect(state.updates).toHaveLength(0);
  });
});
