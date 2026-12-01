import { describe, expect, it } from "vitest";
import { planStockSwap, acknowledgedStockSwap } from "./supplier-stock-swap-model";
import { snapshotOrder, fingerprint } from "./supplier-batches-model";

const order = {
  id: "O", code: "123", telegramUsername: "member", groupBuyId: "G", currency: "USD",
  shippingCountry: "GB", paymentStatus: "confirmed", status: "Submitted", amountDue: "0",
  productSubtotal: "100", grandTotal: "113", kitFees: "3", adminFee: "0", creditsApplied: 0,
  paymentConfirmedAt: new Date("2026-01-01"), vendorShipping: "10",
};
const old = { id: "L", productId: "A", productName: "Original", quantity: "1", unitPrice: "100", lineTotal: "100", isOos: false };
const catalogue = [
  { productId: "A", productName: "Original", price: "100", feePerKit: "3" },
  { productId: "B", productName: "Replacement", price: "120", feePerKit: "3" },
];
const swap = [{ id: "L", quantity: 0 }, { productId: "B", quantity: 1 }];
describe("confirmed swaps from spare stock", () => {
  it("charges only the net price difference, retaining shipping and paid status", () => {
    const plan = planStockSwap(order, [old], swap, catalogue, {}, []);
    expect(plan.patch).toMatchObject({ grandTotal: "133.00", productSubtotal: "120.00", amountDue: "20.00", balancePaymentStatus: "unpaid" });
    expect(plan.patch).not.toHaveProperty("paymentStatus");
    expect(plan.patch).not.toHaveProperty("paymentTxHash");
    expect(plan.refundDue).toBe(0);
    expect(plan.lines).toHaveLength(1);
    expect(plan.lines[0]).toMatchObject({ productId: "B", quantity: "1", lineTotal: "120.00" });
  });
  it("records a cheaper replacement as a refund due, never a completed refund or negative balance", () => {
    const plan = planStockSwap(order, [old], swap, [catalogue[0], { ...catalogue[1], price: "80" }], {}, []);
    expect(plan.refundDue).toBe(20);
    expect(plan.patch).toMatchObject({ grandTotal: "93.00", amountDue: "0.00" });
    expect(plan.patch).not.toHaveProperty("refundStatus");
  });
  it("supports equal-value swaps without requesting another payment", () => {
    const plan = planStockSwap(order, [old], swap, [catalogue[0], { ...catalogue[1], price: "100" }], {}, []);
    expect(plan.patch).toMatchObject({ grandTotal: "113.00", amountDue: "0.00" });
    expect(plan.refundDue).toBe(0);
  });
  it("applies half-kit fee rules without repricing historical charges", () => {
    const plan = planStockSwap({ ...order, kitFees: "7", grandTotal: "117" }, [old],
      [{ id: "L", quantity: 0 }, { productId: "B", quantity: 0.5 }],
      [catalogue[0], { ...catalogue[1], chargeFullFeeOnHalfKit: true }], {}, []);
    expect(plan.patch.kitFees).toBe("7.00");
    expect(plan.patch.grandTotal).toBe("77.00");
  });
  it("retains a country-exempt admin fee instead of introducing a charge", () => {
    const plan = planStockSwap(order, [old], swap, catalogue, {
      adminFeeEnabled: true, adminFeeType: "percent", adminFeeAmount: 10,
      adminFeeCountries: [{ country: "GB", amount: 0, enabled: true }],
    }, []);
    expect(plan.patch.adminFee).toBe("0.00");
    expect(plan.patch.grandTotal).toBe("133.00");
  });
  it("includes the percentage fee difference in the net outstanding balance", () => {
    const plan = planStockSwap({ ...order, adminFee: "10", grandTotal: "123" }, [old], swap, catalogue,
      { adminFeeEnabled: true, adminFeeType: "percent", adminFeeAmount: 10 }, []);
    expect(plan.patch).toMatchObject({ adminFee: "12.00", grandTotal: "145.00", amountDue: "22.00" });
  });
  it.each([
    [[{ productId: "B", quantity: 1 }], /drop.*add/i],
    [[{ id: "unknown", quantity: 0 }, { productId: "B", quantity: 1 }], /belong/i],
    [[{ id: "L", quantity: 0 }, { productId: "outside", quantity: 1 }], /available/i],
    [[{ id: "L", quantity: 0 }, { productId: "B", quantity: -1 }], /quantity/i],
    [[{ id: "L", quantity: 0 }, { productId: "B", quantity: 0.1 }], /quantity/i],
    [[{ id: "L", quantity: 0 }, { custom: true, productName: "Fake", quantity: 1 }], /catalogue/i],
  ])("rejects invalid or non-swap requests %#", (input, error) => {
    expect(() => planStockSwap(order, [old], input, catalogue, {}, [])).toThrow(error);
  });
  it("does not permit changing a reserved half-kit claim", () => {
    expect(() => planStockSwap(order, [old], swap, catalogue, {}, ["L"])).toThrow(/half-kit/i);
  });
  it.each([
    { amountDue: "1" }, { balancePaymentStatus: "verifying" }, { paymentStatus: "unpaid" },
    { status: "Shipped" }, { dispatchConfirmedAt: new Date() }, { deletedAt: new Date() }, { couponDiscount: "5" },
  ])("blocks unresolved payment, dispatched, deleted or discounted orders %#", extra => {
    expect(() => planStockSwap({ ...order, ...extra }, [old], swap, catalogue, {}, [])).toThrow();
  });
  it("acknowledges only the reviewed member changes, not later unapproved changes", () => {
    const before = snapshotOrder({ ...order, lineItems: [old] });
    const plan = planStockSwap(order, [old], swap, catalogue, {}, []);
    const live = { ...order, ...plan.patch, lineItems: plan.lines };
    const batch = { id: "batch", snapshot: { orders: [before] } };
    const event = { kind: "stock_swap", detail: {
      batchId: "batch", orderId: "O", supplierOrderHash: fingerprint(before),
      after: snapshotOrder(live),
    } };
    expect(acknowledgedStockSwap(batch, live, [event])).toBe(true);
    expect(acknowledgedStockSwap(batch, { ...live, amountDue: "0", balanceConfirmedAt: new Date() }, [event])).toBe(true);
    expect(acknowledgedStockSwap(batch, { ...live, shippingCountry: "IT" }, [event])).toBe(false);
    expect(acknowledgedStockSwap(batch, { ...live, grandTotal: "1" }, [event])).toBe(false);
    expect(acknowledgedStockSwap(batch, { ...live, amountDue: "21" }, [event])).toBe(false);
    expect(acknowledgedStockSwap({ ...batch, id: "other" }, live, [event])).toBe(false);
  });
});
