// Combining two of one customer's orders in the same group buy.
//
// "merge": the other order's items and payments move into the kept order and the
//          other order is retired. Only when nothing else depends on either order.
// "link":  the other order becomes an add-on shown under the kept order's number.
//          Nothing about items, money, payments or supplier batches changes.
//
// Money is never recalculated: a merge adds the two orders' recorded amounts
// together, so what the customer was charged and has paid stays exactly the same.

export const MERGED_ORDER_MARKER = "merged";
export const isMergedAwayOrder = (deletedBy: string | null | undefined) =>
  typeof deletedBy === "string" && (deletedBy === MERGED_ORDER_MARKER || deletedBy.startsWith(`${MERGED_ORDER_MARKER}:`));

export const COMBINE_DELIVERY_FIELDS = [
  "shippingName", "shippingAddress", "shippingCountry", "shippingCity", "shippingPostcode",
  "shippingPhone", "shippingEmail", "shippingCarrier", "deliveryMethod", "deliveryMethodId",
  "countryLegId", "reshipperUsername", "reshipperCleared", "routingType", "reshipperHubCountry",
  "directShippingRequested", "requiresAddressOverride", "requiresQrCodeOverride",
  "inpostQrCode", "royalMailQrCode", "qrCodes",
] as const;

type DeliverySnapshot = Partial<Record<typeof COMBINE_DELIVERY_FIELDS[number], unknown>>;
const deliveryValue = (value: unknown): string => {
  if (value == null) return "";
  if (typeof value === "object" && !Array.isArray(value)) {
    return JSON.stringify(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
  }
  return typeof value === "string" ? value.trim() : String(value);
};

export interface CombineOrderFacts {
  id: string; code: string | null; groupBuyId: string | null; telegramUsername: string;
  deletedAt: Date | string | null; status: string; orderType: string | null;
  sharedOrderId: string | null; additionOfOrderId: string | null;
  paymentStatus: string; balancePaymentStatus: string | null;
  trackingNumber: string | null;
  /** In a saved supplier batch (prepared or ordered). */
  hasSupplierAllocation: boolean;
  hasHalfKitClaim: boolean;
  /** Any refund record, in any state. */
  hasRefund: boolean;
  hasActiveRefund: boolean;
  /** Invoices, COA requests, change requests or dispatch photos attached to the order. */
  hasAttachedRecords: boolean;
  hasAdditions: boolean;
  /** Read from both locked order rows; unavailable snapshots must not permit a full merge. */
  delivery?: DeliverySnapshot;
}

export type CombinePlan =
  | { mode: "merge"; reasons: [] }
  | { mode: "link"; reasons: string[] }
  | { mode: "blocked"; reasons: string[] };

const personKey = (username: string) => username.trim().replace(/^@+/, "").toLowerCase();
const ref = (order: CombineOrderFacts) => `#${order.code ?? order.id}`;
const SETTLED = ["confirmed", "unpaid"];
const BALANCE_IN_FLIGHT = ["pending", "pending_confirmation", "verifying"];

/** Decides whether `other` can be combined into `kept`, and how. */
export function planCombine(kept: CombineOrderFacts, other: CombineOrderFacts): CombinePlan {
  const blocked: string[] = [];
  if (kept.id === other.id) blocked.push("Choose two different orders.");
  if (!kept.groupBuyId || kept.groupBuyId !== other.groupBuyId) blocked.push("Both orders must be in the same group buy.");
  if (!personKey(kept.telegramUsername) || personKey(kept.telegramUsername) !== personKey(other.telegramUsername)) {
    blocked.push("Both orders must belong to the same customer.");
  }
  for (const order of [kept, other]) {
    if (order.deletedAt) blocked.push(`${ref(order)} has been deleted.`);
    if (["Cancelled", "Draft", "Refunded"].includes(order.status) || order.paymentStatus === "refunded") {
      blocked.push(`${ref(order)} is ${order.paymentStatus === "refunded" ? "refunded" : order.status.toLowerCase()}.`);
    }
    if (order.orderType === "test") blocked.push(`${ref(order)} is a test order.`);
    if (order.sharedOrderId) blocked.push(`${ref(order)} belongs to a shared order.`);
    if (order.hasActiveRefund) blocked.push(`${ref(order)} has a refund in progress.`);
  }
  if (kept.additionOfOrderId) blocked.push(`${ref(kept)} is itself an add-on. Open its main order and combine from there.`);
  if (other.additionOfOrderId) blocked.push(`${ref(other)} is already an add-on of another order.`);
  if (other.hasAdditions) blocked.push(`${ref(other)} has add-on orders of its own, so it cannot be moved under another order.`);
  if (blocked.length) return { mode: "blocked", reasons: [...new Set(blocked)] };

  // Anything below prevents moving items and money, but the orders can still be linked.
  const link: string[] = [];
  if (!kept.delivery || !other.delivery || COMBINE_DELIVERY_FIELDS.some(field =>
    deliveryValue(kept.delivery![field]) !== deliveryValue(other.delivery![field]))) {
    link.push("Delivery details or parcel labels differ or are unavailable. Link the orders to preserve each delivery.");
  }
  for (const order of [kept, other]) {
    if (order.hasSupplierAllocation) link.push(`${ref(order)} is in a saved supplier batch, so its items cannot change.`);
    if (order.hasHalfKitClaim) link.push(`${ref(order)} has a half-kit claim.`);
    if (["Shipped", "Completed"].includes(order.status) || order.trackingNumber) link.push(`${ref(order)} has already been shipped.`);
    if (!SETTLED.includes(order.paymentStatus)) link.push(`${ref(order)} has a payment in progress (${order.paymentStatus.replace(/_/g, " ")}).`);
    if (BALANCE_IN_FLIGHT.includes(order.balancePaymentStatus ?? "")) link.push(`${ref(order)} has a balance payment awaiting confirmation.`);
    if (order.hasRefund) link.push(`${ref(order)} has refund history.`);
  }
  if (other.hasAttachedRecords) link.push(`${ref(other)} has invoices, COA requests, change requests or dispatch photos attached.`);
  if (kept.paymentStatus === "unpaid" && other.paymentStatus === "confirmed") {
    link.push(`${ref(kept)} is unpaid but ${ref(other)} is paid. For a full merge, open ${ref(other)} and combine from there.`);
  }
  return link.length ? { mode: "link", reasons: [...new Set(link)] } : { mode: "merge", reasons: [] };
}

const cents = (value: unknown) => Math.round(Number(value ?? 0) * 100);
const money = (value: number) => (value / 100).toFixed(2);

export interface MergeMoneyInput {
  productSubtotal: unknown; deliveryPrice: unknown; vendorShipping: unknown; tip: unknown; testingContribution: unknown;
  adminFee: unknown; adminAdjustmentFee: unknown; kitFees: unknown; organiserFee: unknown; couponDiscount: unknown;
  creditsApplied: unknown; grandTotal: unknown; amountDue: unknown;
  paymentStatus: string; balancePaymentStatus: string | null;
  paymentTxHash: string | null; paymentTxHashes: string[] | null; testPaymentTxHash: string | null; balanceTxHash: string | null;
}

const SUMMED = ["productSubtotal", "deliveryPrice", "vendorShipping", "tip", "testingContribution", "adminFee",
  "adminAdjustmentFee", "kitFees", "organiserFee", "couponDiscount", "grandTotal"] as const;

/**
 * The kept order's money after a merge. Every recorded amount is added together.
 * A paid order absorbing an unpaid one gains the unpaid amount as outstanding balance.
 */
export function mergeOrderMoney(kept: MergeMoneyInput, other: MergeMoneyInput) {
  const sums = Object.fromEntries(SUMMED.map(field => [field, money(cents(kept[field]) + cents(other[field]))])) as Record<typeof SUMMED[number], string>;
  const creditsApplied = (cents(kept.creditsApplied) + cents(other.creditsApplied)) / 100;

  // What the other order still owes: its own balance, plus its whole payable total if it was never paid.
  const otherUnpaid = other.paymentStatus === "confirmed" ? 0
    : Math.max(0, cents(other.grandTotal) - cents(other.creditsApplied));
  const keptPaid = kept.paymentStatus === "confirmed";
  const amountDueCents = cents(kept.amountDue) + cents(other.amountDue) + (keptPaid ? otherUnpaid : 0);
  const balancePaymentStatus = amountDueCents > 0 ? "unpaid"
    : kept.balancePaymentStatus === "confirmed" || other.balancePaymentStatus === "confirmed" ? "confirmed"
    : kept.balancePaymentStatus;

  // Keep every recorded transaction reference, the kept order's first, without duplicates.
  const seen = new Set<string>();
  const hashes = [kept.paymentTxHash, ...(kept.paymentTxHashes ?? []), other.paymentTxHash, ...(other.paymentTxHashes ?? []),
    other.testPaymentTxHash, other.balanceTxHash]
    .filter((hash): hash is string => typeof hash === "string" && !!hash.trim())
    .filter(hash => {
      const key = /^0x/i.test(hash) ? hash.toLowerCase() : hash;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

  return {
    ...sums,
    creditsApplied,
    amountDue: money(amountDueCents),
    balancePaymentStatus,
    paymentTxHash: kept.paymentTxHash ?? hashes[0] ?? null,
    paymentTxHashes: hashes.length > 1 ? hashes : kept.paymentTxHashes,
    /** True when the kept order is unpaid, so any locked crypto amount must be re-quoted for the new total. */
    resetPaymentLock: !keptPaid,
  };
}

export interface MergeLine { id: string; productId: string; productName?: string; quantity: unknown; unitPrice: unknown; lineTotal: unknown }

/** How the other order's lines fold into the kept order: same product at the same price is added together. */
export function mergeLineItems(kept: MergeLine[], other: MergeLine[]) {
  const updates = new Map<string, { quantity: string; lineTotal: string }>();
  const move: string[] = [];
  const remove: string[] = [];
  const working = kept.map(line => ({ ...line }));
  for (const line of other) {
    // Custom rows have no catalogue identity. Even the same typed name is not
    // sufficient evidence to discard one of those original lines.
    const match = line.productId?.trim() ? working.find(candidate =>
      candidate.productId === line.productId && cents(candidate.unitPrice) === cents(line.unitPrice)) : undefined;
    if (!match) { move.push(line.id); continue; }
    match.quantity = (Math.round((Number(match.quantity) + Number(line.quantity)) * 100) / 100).toFixed(2);
    match.lineTotal = money(cents(match.lineTotal) + cents(line.lineTotal));
    updates.set(match.id, { quantity: String(match.quantity), lineTotal: String(match.lineTotal) });
    remove.push(line.id);
  }
  return { updates: [...updates].map(([id, values]) => ({ id, ...values })), move, remove };
}
