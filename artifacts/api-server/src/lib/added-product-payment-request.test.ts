import { describe, expect, it } from "vitest";
import {
  AddedProductPaymentError,
  addedProductPaymentMessage,
  balanceNoteBody,
  parseBalanceNote,
  parseAddedProductPaymentRequest,
  planAddedProductPayment,
} from "./added-product-payment-request";

describe("parseAddedProductPaymentRequest", () => {
  it("treats absent and none as no request", () => {
    expect(parseAddedProductPaymentRequest(undefined)).toBeNull();
    expect(parseAddedProductPaymentRequest(null)).toBeNull();
    expect(parseAddedProductPaymentRequest({ mode: "none" })).toBeNull();
  });

  it("accepts the products total and a custom amount rounded to cents", () => {
    expect(parseAddedProductPaymentRequest({ mode: "products" })).toEqual({ mode: "products" });
    expect(parseAddedProductPaymentRequest({ mode: "custom", amount: 12.345 })).toEqual({ mode: "custom", amount: 12.35 });
  });

  it.each([
    [{ mode: "custom" }],
    [{ mode: "custom", amount: 0 }],
    [{ mode: "custom", amount: -5 }],
    [{ mode: "custom", amount: "10" }],
    [{ mode: "custom", amount: Number.NaN }],
    [{ mode: "custom", amount: 1_000_000 }],
    [{ mode: "everything" }],
    ["products"],
    [[{ mode: "products" }]],
  ])("rejects %j", value => {
    expect(() => parseAddedProductPaymentRequest(value)).toThrow(AddedProductPaymentError);
  });
});

describe("planAddedProductPayment", () => {
  const paid = { paymentStatus: "confirmed", balancePaymentStatus: null, currentAmountDue: 0, addedProductsTotal: 45.5 };

  it("does nothing without a request", () => {
    expect(planAddedProductPayment({ ...paid, request: null })).toEqual({ requested: false, reason: "no_request" });
  });

  it("requests the total of the added products on a paid order", () => {
    expect(planAddedProductPayment({ ...paid, request: { mode: "products" } })).toEqual({
      requested: true, requestedAmount: 45.5, amountDue: 45.5, balancePaymentStatus: "unpaid",
    });
  });

  it("requests the organiser's own amount instead of the products total", () => {
    expect(planAddedProductPayment({ ...paid, request: { mode: "custom", amount: 20 } })).toEqual({
      requested: true, requestedAmount: 20, amountDue: 20, balancePaymentStatus: "unpaid",
    });
  });

  it("adds to an existing unpaid balance without float drift", () => {
    const plan = planAddedProductPayment({ ...paid, currentAmountDue: 0.1, addedProductsTotal: 0.2, request: { mode: "products" } });
    expect(plan).toMatchObject({ requested: true, amountDue: 0.3 });
  });

  it("re-opens a previously settled balance", () => {
    const plan = planAddedProductPayment({ ...paid, balancePaymentStatus: "confirmed", request: { mode: "products" } });
    expect(plan).toMatchObject({ requested: true, amountDue: 45.5, balancePaymentStatus: "unpaid" });
  });

  it("treats a test-confirmed order as paid", () => {
    expect(planAddedProductPayment({ ...paid, paymentStatus: "test_confirmed", request: { mode: "products" } }).requested).toBe(true);
  });

  it.each(["unpaid", "pending_confirmation", "failed", null])(
    "leaves a %s order to its recalculated total so the customer is not charged twice", paymentStatus => {
      expect(planAddedProductPayment({ ...paid, paymentStatus, request: { mode: "custom", amount: 20 } }))
        .toEqual({ requested: false, reason: "included_in_order_total" });
    });

  it("makes no request when no product was actually added", () => {
    expect(planAddedProductPayment({ ...paid, addedProductsTotal: 0, request: { mode: "custom", amount: 20 } }))
      .toEqual({ requested: false, reason: "no_products_added" });
  });

  it.each(["pending", "pending_confirmation", "verifying"])(
    "refuses to change a balance the customer is paying (%s)", balancePaymentStatus => {
      expect(() => planAddedProductPayment({ ...paid, balancePaymentStatus, currentAmountDue: 10, request: { mode: "products" } }))
        .toThrow(/awaiting confirmation/);
    });
});

describe("addedProductPaymentMessage", () => {
  it("escapes names and shows the requested and outstanding amounts", () => {
    const text = addedProductPaymentMessage({
      groupBuyName: "Spring <GB>", orderCode: "GB-12", currency: "GBP",
      products: [{ productName: "Reta & Co", quantity: 2 }], requestedAmount: 20, amountDue: 30,
    });
    expect(text).toContain("Spring &lt;GB&gt;");
    expect(text).toContain("• Reta &amp; Co × 2");
    expect(text).toContain("<b>Amount requested:</b> £20.00");
    expect(text).toContain("<b>Outstanding balance:</b> £30.00");
  });
});

describe("balance notes", () => {
  it("records what a payment request was for and reads it back", () => {
    const body = balanceNoteBody({
      currency: "USDT", requestedAmount: 55, actor: "@lead",
      items: [{ name: "Crystagen 20mg", quantity: 1, amount: 120 }, { name: "Bac  water × 30ml", quantity: 2.5, amount: 18.75 }],
    });
    expect(body.split("\n")[0]).toBe("Payment requested · USDT 55.00 · @lead");
    expect(parseBalanceNote(body)).toEqual({
      requestedAmount: 55,
      items: [{ name: "Crystagen 20mg", quantity: 1, amount: 120 }, { name: "Bac water × 30ml", quantity: 2.5, amount: 18.75 }],
    });
  });

  it("ignores notes that are not payment requests", () => {
    expect(parseBalanceNote("Manual balance payment confirmed · 55.00 · @lead")).toBeNull();
    expect(parseBalanceNote("")).toBeNull();
  });
});
