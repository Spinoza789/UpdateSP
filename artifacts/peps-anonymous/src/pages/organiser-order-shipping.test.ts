import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { isPaidLike, paymentRequestBody, paymentRequestError } from "../lib/added-product-payment-request";

// Execute the actual editor save handler without importing the entire dashboard
// (and all its unrelated page/session side effects) into a unit test.
const source = readFileSync(new URL("./GbOrganiser.tsx", import.meta.url), "utf8");
const start = source.indexOf("  const saveEdit = async (");
const end = source.indexOf("\n  const sendMsg =", start);
if (start < 0 || end < start) throw new Error("Organiser editor save handler not found");
const javascript = ts.transpileModule(`${source.slice(start, end)}\nreturn saveEdit;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

type Line = { id?: string; productId?: string; quantity: number };
async function save({ original, edited = original, locked = false, canEditQuantities = true, section = "all", draft = {} }: {
  original: Line[]; edited?: Line[]; locked?: boolean; canEditQuantities?: boolean;
  section?: "all" | "items" | "status" | "payment"; draft?: Record<string, unknown>;
}) {
  const order = {
    id: "order-1", status: "Processing", paymentStatus: "confirmed",
    adminNotes: null, trackingNumbers: null, paymentTxHashes: null,
    grandTotal: 125, productSubtotal: 120, lineItems: original,
  };
  const edit = {
    ...order, status: "Shipped", adminNotes: "", trackingNumbers: [],
    paymentTxHashes: [], lineItems: edited, ...draft,
  };
  let savedDrafts = { [order.id]: edit };
  let savedOrders = [order];
  let errors: Record<string, string> = {};
  let savedFeedback: Record<string, unknown> = {};
  const closeEdit = vi.fn();
  const fetch = vi.fn(async (_url: string, options: RequestInit) => {
    const body = JSON.parse(options.body as string);
    if (locked && body.lineItems !== undefined) {
      return { ok: false, json: async () => ({
        error: "This order belongs to supplier batch GB-001. It has already been ordered from the supplier. Contact Admin to resolve the exception; do not change the purchased items.",
      }) };
    }
    return { ok: true, json: async () => ({ order: { ...order, ...body,
      lineItems: body.lineItems?.map((line: Line, i: number) => ({ ...line, id: line.id ?? `saved-${i}` })) ?? order.lineItems,
    } }) };
  });
  // The handler also uses the real payment-request helpers for added products.
  const handler = new Function("edits", "gb", "fetch", "setSaving", "setSaveErr", "setOrders", "setSaveOk", "closeEdit", "setTimeout",
    "isPaidLike", "paymentRequestError", "paymentRequestBody", "addedProductsTotal", "setEdits", "NO_PAYMENT_REQUEST", javascript)(
    savedDrafts, { id: "gb-1", organiserCanEditQuantities: canEditQuantities, organiserCanEditPaymentStatus: true }, fetch,
    () => {}, (update: (value: typeof errors) => typeof errors) => { errors = update(errors); },
    (update: (value: typeof savedOrders) => typeof savedOrders) => { savedOrders = update(savedOrders); },
    (update: (value: typeof savedFeedback) => typeof savedFeedback) => { savedFeedback = update(savedFeedback); }, closeEdit, () => {},
    isPaidLike, paymentRequestError, paymentRequestBody, () => 20,
    (update: (value: typeof savedDrafts) => typeof savedDrafts) => { savedDrafts = update(savedDrafts); },
    { mode: "none", amount: "" },
  );
  await handler(order, section);
  return {
    payload: JSON.parse(fetch.mock.calls[0][1].body as string),
    url: fetch.mock.calls[0][0], errors, savedOrders, savedDrafts, savedFeedback, closeEdit,
  };
}

describe("organiser marks an edited order shipped", () => {
  it("does not resend unchanged quantities or trigger the purchased-batch lock", async () => {
    const result = await save({ original: [{ id: "line-1", quantity: 1 }], locked: true });
    expect(result.errors["order-1"]).toBe("");
    expect(result.closeEdit).toHaveBeenCalledWith("order-1");
    expect(result.savedOrders[0].status).toBe("Shipped");
    expect(result.payload.status).toBe("Shipped");
    expect(result.payload).not.toHaveProperty("lineItems");
    expect(result.url).toBe("/api/organiser/group-buys/gb-1/orders/order-1");
  });

  it("does not treat reordered, unchanged lines as a product edit", async () => {
    const first = { id: "line-1", quantity: 0.5 }, second = { id: "line-2", quantity: 2 };
    const result = await save({ original: [first, second], edited: [second, first], locked: true });
    expect(result.errors["order-1"]).toBe("");
    expect(result.payload).not.toHaveProperty("lineItems");
  });

  it.each([
    { name: "quantity", edited: [{ id: "line-1", quantity: 2 }] },
    { name: "addition", edited: [{ id: "line-1", quantity: 1 }, { productId: "new-product", quantity: 1 }] },
    { name: "removal", edited: [] },
  ])("still sends a real $name change", async ({ edited }) => {
    const result = await save({ original: [{ id: "line-1", quantity: 1 }], edited });
    expect(result.payload.lineItems).toEqual(edited);
  });

  it("keeps real product edits blocked for an ordered supplier batch", async () => {
    const result = await save({
      original: [{ id: "line-1", quantity: 1 }], edited: [{ id: "line-1", quantity: 2 }], locked: true,
    });
    expect(result.errors["order-1"]).toContain("Contact Admin");
    expect(result.closeEdit).not.toHaveBeenCalled();
    expect(result.savedFeedback["order-1"]).not.toBe(true);
  });

  it("does not submit quantities without quantity-edit permission", async () => {
    const result = await save({
      original: [{ id: "line-1", quantity: 1 }], edited: [{ id: "line-1", quantity: 2 }],
      canEditQuantities: false, locked: true,
    });
    expect(result.payload).not.toHaveProperty("lineItems");
    expect(result.savedOrders[0].status).toBe("Shipped");
  });
});

describe("independent organiser editor saves", () => {
  const original = [{ id: "line-1", quantity: 1 }];
  const edited = [...original, { productId: "new-product", quantity: 1 }];
  const dirty = { status: "Shipped", paymentStatus: "failed", adminNotes: "Unfinished note",
    trackingNumbers: ["NEW-TRACK"], paymentTxHashes: ["NEW-TX"],
    requestPayment: { mode: "custom", amount: "invalid" } };

  it("saves status without submitting dirty products, payment hashes or validating their request", async () => {
    const result = await save({ original, edited, section: "status", locked: true, draft: dirty });
    expect(result.payload).toEqual({ status: "Shipped", paymentStatus: "failed", adminNotes: "Unfinished note", trackingNumbers: ["NEW-TRACK"] });
    expect(result.savedDrafts["order-1"].lineItems).toEqual(edited);
    expect(result.savedDrafts["order-1"].paymentTxHashes).toEqual(["NEW-TX"]);
    expect(result.closeEdit).not.toHaveBeenCalled();
    expect(result.savedFeedback["order-1"]).not.toBe(true);
  });

  it("saves only transaction references from payment details", async () => {
    const result = await save({ original, edited, section: "payment", locked: true, draft: dirty });
    expect(result.payload).toEqual({ paymentTxHashes: ["NEW-TX"] });
    expect(result.savedDrafts["order-1"].status).toBe("Shipped");
    expect(result.savedDrafts["order-1"].lineItems).toEqual(edited);
    expect(result.closeEdit).not.toHaveBeenCalled();
  });

  it("saves items using the persisted paid status, not an unfinished status edit", async () => {
    const result = await save({ original, edited, section: "items",
      draft: { ...dirty, requestPayment: { mode: "products", amount: "" } } });
    expect(result.payload).toEqual({ lineItems: edited, requestPayment: { mode: "products" } });
    expect(result.savedDrafts["order-1"].status).toBe("Shipped");
    expect(result.savedDrafts["order-1"].paymentStatus).toBe("failed");
    expect(result.savedDrafts["order-1"].paymentTxHashes).toEqual(["NEW-TX"]);
    expect(result.savedDrafts["order-1"].lineItems[1].id).toBe("saved-1");
    expect(result.savedDrafts["order-1"].requestPayment).toEqual({ mode: "none", amount: "" });
    expect(result.closeEdit).not.toHaveBeenCalled();
  });

  it("wires each section button to its own save scope", () => {
    for (const section of ["items", "status", "payment"]) {
      expect(source.includes(`saveEdit(o, "${section}")`)).toBe(true);
    }
    expect(source.includes("Save all changes")).toBe(true);
  });
});
