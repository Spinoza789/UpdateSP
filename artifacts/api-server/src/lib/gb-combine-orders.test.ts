import { describe, expect, it } from "vitest";
import {
  isMergedAwayOrder, mergeLineItems, mergeOrderMoney, planCombine, type CombineOrderFacts, type MergeMoneyInput,
} from "./gb-combine-orders";

const order = (overrides: Partial<CombineOrderFacts> = {}): CombineOrderFacts => ({
  id: "A", code: "100", groupBuyId: "G", telegramUsername: "@Member", deletedAt: null, status: "Submitted", orderType: null,
  sharedOrderId: null, additionOfOrderId: null, paymentStatus: "confirmed", balancePaymentStatus: null, trackingNumber: null,
  hasSupplierAllocation: false, hasHalfKitClaim: false, hasRefund: false, hasActiveRefund: false, hasAttachedRecords: false,
  hasAdditions: false, ...overrides,
  delivery: overrides.delivery ?? { shippingAddress: "10 Example Road", shippingCountry: "GB", deliveryMethod: "Post" },
});
const other = (overrides: Partial<CombineOrderFacts> = {}) => order({ id: "B", code: "101", telegramUsername: "member", ...overrides });

describe("planCombine", () => {
  it("fully merges two untouched paid orders from the same customer", () => {
    expect(planCombine(order(), other())).toEqual({ mode: "merge", reasons: [] });
  });

  it("merges two unpaid orders, and an unpaid order into a paid one", () => {
    expect(planCombine(order({ paymentStatus: "unpaid" }), other({ paymentStatus: "unpaid" })).mode).toBe("merge");
    expect(planCombine(order(), other({ paymentStatus: "unpaid" })).mode).toBe("merge");
  });

  it.each<[string, Partial<CombineOrderFacts>, RegExp]>([
    ["a saved supplier batch", { hasSupplierAllocation: true }, /saved supplier batch/],
    ["a half-kit claim", { hasHalfKitClaim: true }, /half-kit claim/],
    ["a shipped order", { status: "Shipped" }, /already been shipped/],
    ["a tracking number", { trackingNumber: "TRACK1" }, /already been shipped/],
    ["a payment in progress", { paymentStatus: "pending_confirmation" }, /payment in progress/],
    ["a test-paid order", { paymentStatus: "test_confirmed" }, /payment in progress/],
    ["a balance payment awaiting confirmation", { balancePaymentStatus: "verifying" }, /balance payment awaiting confirmation/],
    ["refund history", { hasRefund: true }, /refund history/],
  ])("links instead of merging when the kept order has %s", (_name, facts, reason) => {
    const plan = planCombine(order(facts), other());
    expect(plan.mode).toBe("link");
    expect(plan.reasons.join(" ")).toMatch(reason);
    // The same condition on the other order has the same effect.
    expect(planCombine(order(), other(facts)).mode).toBe("link");
  });

  it("links when the other order has attached records that cannot move", () => {
    expect(planCombine(order(), other({ hasAttachedRecords: true })).mode).toBe("link");
  });

  it.each(["shippingAddress", "shippingName", "shippingCountry", "shippingPostcode", "shippingPhone",
    "shippingEmail", "deliveryMethod", "deliveryMethodId", "countryLegId", "reshipperUsername",
    "routingType", "reshipperHubCountry", "inpostQrCode", "royalMailQrCode"])(
    "links instead of discarding different %s details", field => {
      const kept = order();
      const moving = other({ delivery: { ...kept.delivery, [field]: "Different destination or label" } });
      expect(planCombine(kept, moving)).toMatchObject({ mode: "link" });
      expect(planCombine(kept, moving).reasons.join(" ")).toMatch(/delivery/i);
    },
  );

  it("compares saved QR maps independently of key order", () => {
    expect(planCombine(order({ delivery: { qrCodes: { a: "A", b: "B" } } }),
      other({ delivery: { qrCodes: { b: "B", a: "A" } } })).mode).toBe("merge");
    expect(planCombine(order({ delivery: { qrCodes: { a: "A" } } }),
      other({ delivery: { qrCodes: { a: "B" } } })).mode).toBe("link");
  });

  it("links when either delivery snapshot is unavailable", () => {
    const kept = order();
    delete kept.delivery;
    expect(planCombine(kept, other()).mode).toBe("link");
  });

  it("will not fold a paid order into an unpaid one, and says which way round to do it", () => {
    const plan = planCombine(order({ paymentStatus: "unpaid" }), other());
    expect(plan.mode).toBe("link");
    expect(plan.reasons.join(" ")).toContain("open #101 and combine from there");
  });

  it.each<[string, CombineOrderFacts, CombineOrderFacts, RegExp]>([
    ["the same order twice", order(), order(), /two different orders/],
    ["another group buy", order(), other({ groupBuyId: "H" }), /same group buy/],
    ["another customer", order(), other({ telegramUsername: "someone_else" }), /same customer/],
    ["a deleted order", order(), other({ deletedAt: new Date() }), /deleted/],
    ["a cancelled order", order(), other({ status: "Cancelled" }), /cancelled/],
    ["a refunded order", order({ paymentStatus: "refunded" }), other(), /refunded/],
    ["a test order", order(), other({ orderType: "test" }), /test order/],
    ["a shared order", order({ sharedOrderId: "S" }), other(), /shared order/],
    ["a refund in progress", order(), other({ hasActiveRefund: true }), /refund in progress/],
    ["a kept order that is an add-on", order({ additionOfOrderId: "P" }), other(), /itself an add-on/],
    ["an order that is already an add-on", order(), other({ additionOfOrderId: "P" }), /already an add-on/],
    ["an order with its own add-ons", order(), other({ hasAdditions: true }), /add-on orders of its own/],
  ])("refuses %s outright", (_name, kept, moving, reason) => {
    const plan = planCombine(kept, moving);
    expect(plan.mode).toBe("blocked");
    expect(plan.reasons.join(" ")).toMatch(reason);
  });
});

const amounts = (overrides: Partial<MergeMoneyInput> = {}): MergeMoneyInput => ({
  productSubtotal: "140.00", deliveryPrice: "3.00", vendorShipping: "0", tip: "0", testingContribution: "0", adminFee: "15.00",
  adminAdjustmentFee: "0", kitFees: "0", organiserFee: "0", couponDiscount: "0", creditsApplied: 0, grandTotal: "158.00", amountDue: "0",
  paymentStatus: "confirmed", balancePaymentStatus: null, paymentTxHash: "0xAAA", paymentTxHashes: null, testPaymentTxHash: null, balanceTxHash: null,
  ...overrides,
});

describe("mergeOrderMoney", () => {
  it("adds every recorded amount without recalculating fees", () => {
    const merged = mergeOrderMoney(amounts(), amounts({ productSubtotal: "130.00", deliveryPrice: "0", tip: "5.00", grandTotal: "150.00", paymentTxHash: "0xBBB" }));
    expect(merged).toMatchObject({
      productSubtotal: "270.00", deliveryPrice: "3.00", tip: "5.00", adminFee: "30.00", grandTotal: "308.00", amountDue: "0.00",
      paymentTxHash: "0xAAA", paymentTxHashes: ["0xAAA", "0xBBB"], resetPaymentLock: false,
    });
  });

  it("carries both orders' outstanding balances and reopens the balance", () => {
    const merged = mergeOrderMoney(amounts({ balancePaymentStatus: "confirmed" }), amounts({ amountDue: "5.98", balancePaymentStatus: "unpaid" }));
    expect(merged).toMatchObject({ amountDue: "5.98", balancePaymentStatus: "unpaid" });
  });

  it("turns an absorbed unpaid order into outstanding balance on the paid one, net of its credits", () => {
    const merged = mergeOrderMoney(amounts(), amounts({ paymentStatus: "unpaid", paymentTxHash: null, grandTotal: "100.00", creditsApplied: 20 }));
    expect(merged).toMatchObject({ grandTotal: "258.00", creditsApplied: 20, amountDue: "80.00", balancePaymentStatus: "unpaid" });
  });

  it("keeps two unpaid orders unpaid with one total and asks for the payment amount to be re-quoted", () => {
    const merged = mergeOrderMoney(amounts({ paymentStatus: "unpaid", paymentTxHash: null }), amounts({ paymentStatus: "unpaid", paymentTxHash: null }));
    expect(merged).toMatchObject({ grandTotal: "316.00", amountDue: "0.00", paymentTxHash: null, resetPaymentLock: true });
  });

  it("keeps every transaction reference once, including test and balance payments", () => {
    const merged = mergeOrderMoney(
      amounts({ paymentTxHash: "0xAAA", paymentTxHashes: ["0xAAA", "0xCCC"] }),
      amounts({ paymentTxHash: "0xaaa", testPaymentTxHash: "0xDDD", balanceTxHash: "fiat:revolut" }),
    );
    expect(merged.paymentTxHashes).toEqual(["0xAAA", "0xCCC", "0xDDD", "fiat:revolut"]);
  });

  it("stays exact in cents", () => {
    expect(mergeOrderMoney(amounts({ grandTotal: "0.10" }), amounts({ grandTotal: "0.20" })).grandTotal).toBe("0.30");
  });
});

describe("mergeLineItems", () => {
  const line = (id: string, productId: string, quantity: string, unitPrice: string) =>
    ({ id, productId, quantity, unitPrice, lineTotal: (Number(quantity) * Number(unitPrice)).toFixed(2) });

  it("adds the same product at the same price together and moves everything else", () => {
    const plan = mergeLineItems(
      [line("K1", "P1", "2", "70.00")],
      [line("O1", "P1", "1", "70.00"), line("O2", "P2", "1", "60.00")],
    );
    expect(plan).toEqual({ updates: [{ id: "K1", quantity: "3.00", lineTotal: "210.00" }], move: ["O2"], remove: ["O1"] });
  });

  it("keeps the same product as a separate line when it was sold at a different price", () => {
    const plan = mergeLineItems([line("K1", "P1", "1", "70.00")], [line("O1", "P1", "1", "65.00")]);
    expect(plan).toEqual({ updates: [], move: ["O1"], remove: [] });
  });

  it("handles half quantities", () => {
    const plan = mergeLineItems([line("K1", "P1", "0.5", "70.00")], [line("O1", "P1", "1.5", "70.00")]);
    expect(plan.updates).toEqual([{ id: "K1", quantity: "2.00", lineTotal: "140.00" }]);
  });

  it("never collapses custom products with empty IDs, even at the same price", () => {
    const plan = mergeLineItems(
      [{ ...line("K1", "", "1", "10"), productName: "Custom item A" }],
      [{ ...line("O1", "", "1", "10"), productName: "Custom item B" }],
    );
    expect(plan).toEqual({ updates: [], move: ["O1"], remove: [] });
  });
});

describe("isMergedAwayOrder", () => {
  it("recognises orders retired by a merge and nothing else", () => {
    expect(isMergedAwayOrder("merged:order-1")).toBe(true);
    expect(isMergedAwayOrder("merged")).toBe(true);
    for (const value of ["admin", "customer", "leave_gb", null, undefined, "mergedish"]) expect(isMergedAwayOrder(value)).toBe(false);
  });
});
