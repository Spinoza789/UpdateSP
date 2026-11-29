import { describe, expect, it } from "vitest";
import {
  NO_PAYMENT_REQUEST, isPaidLike, paymentRequestBody, paymentRequestError, requestedAmount,
} from "./added-product-payment-request";

describe("added product payment request draft", () => {
  it("sends nothing when no payment is requested", () => {
    expect(paymentRequestBody(undefined)).toBeUndefined();
    expect(paymentRequestBody(NO_PAYMENT_REQUEST)).toBeUndefined();
    expect(paymentRequestError(NO_PAYMENT_REQUEST, 0)).toBeNull();
    expect(requestedAmount(NO_PAYMENT_REQUEST, 40)).toBe(0);
  });

  it("requests the total of the added products", () => {
    const draft = { mode: "products" as const, amount: "" };
    expect(paymentRequestBody(draft)).toEqual({ mode: "products" });
    expect(requestedAmount(draft, 45.5)).toBe(45.5);
    expect(paymentRequestError(draft, 45.5)).toBeNull();
    expect(paymentRequestError(draft, 0)).toMatch(/Add a product/);
  });

  it("requests the organiser's own amount", () => {
    const draft = { mode: "custom" as const, amount: " 20.50 " };
    expect(paymentRequestBody(draft)).toEqual({ mode: "custom", amount: 20.5 });
    expect(requestedAmount(draft, 45.5)).toBe(20.5);
    expect(paymentRequestError(draft, 45.5)).toBeNull();
  });

  it.each(["", "0", "-5", "abc", "1.234", "1e3", "10,50"])("rejects the custom amount %j", amount => {
    const draft = { mode: "custom" as const, amount };
    expect(paymentRequestError(draft, 45.5)).toMatch(/Enter the amount/);
    expect(paymentRequestBody(draft)).toBeUndefined();
  });

  it("rejects an implausibly large custom amount", () => {
    expect(paymentRequestError({ mode: "custom", amount: "100001" }, 1)).toMatch(/too large/);
  });

  it("only treats confirmed and test-confirmed orders as paid", () => {
    expect(isPaidLike("confirmed")).toBe(true);
    expect(isPaidLike("test_confirmed")).toBe(true);
    for (const status of ["unpaid", "pending_confirmation", "failed", "refunded", null, undefined]) {
      expect(isPaidLike(status)).toBe(false);
    }
  });
});
