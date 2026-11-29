// Payment requests for products an organiser adds to an existing order.
//
// An unpaid order simply carries the new products in its payable total, so no
// separate request is created. A paid order has nothing left to collect the
// extra money with, so the request is added to the order's outstanding balance
// (`amountDue`), which the customer settles from their order page.

export type AddedProductPaymentRequest =
  | { mode: "products" }
  | { mode: "custom"; amount: number };

export const MAX_ADDED_PRODUCT_PAYMENT_REQUEST = 100_000;

export class AddedProductPaymentError extends Error {
  constructor(
    readonly code: "invalid_request" | "balance_payment_pending",
    message: string,
  ) {
    super(message);
    this.name = "AddedProductPaymentError";
  }
}

const cents = (value: number) => Math.round(value * 100);

/** Parses the optional `requestPayment` body field. Absent/none means no request. */
export function parseAddedProductPaymentRequest(value: unknown): AddedProductPaymentRequest | null {
  if (value === undefined || value === null || value === false) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new AddedProductPaymentError("invalid_request", "requestPayment must be an object");
  }
  const { mode, amount } = value as { mode?: unknown; amount?: unknown };
  if (mode === undefined || mode === "none") return null;
  if (mode === "products") return { mode: "products" };
  if (mode === "custom") {
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0
      || amount > MAX_ADDED_PRODUCT_PAYMENT_REQUEST) {
      throw new AddedProductPaymentError("invalid_request", "Enter a payment request amount greater than zero");
    }
    return { mode: "custom", amount: cents(amount) / 100 };
  }
  throw new AddedProductPaymentError("invalid_request", "requestPayment.mode must be none, products or custom");
}

export type AddedProductPaymentPlan =
  | { requested: false; reason: "no_request" | "no_products_added" | "included_in_order_total" }
  | { requested: true; requestedAmount: number; amountDue: number; balancePaymentStatus: "unpaid" };

/**
 * Decides what an organiser's payment request does to the outstanding balance.
 * `addedProductsTotal` is the line total of the products actually inserted.
 */
export function planAddedProductPayment(input: {
  request: AddedProductPaymentRequest | null;
  paymentStatus: string | null | undefined;
  balancePaymentStatus: string | null | undefined;
  currentAmountDue: number;
  addedProductsTotal: number;
}): AddedProductPaymentPlan {
  if (!input.request) return { requested: false, reason: "no_request" };
  if (cents(input.addedProductsTotal) <= 0) return { requested: false, reason: "no_products_added" };

  const paidLike = input.paymentStatus === "confirmed" || input.paymentStatus === "test_confirmed";
  // The original payment has not been collected yet: the customer pays the
  // recalculated order total, and a separate balance would charge them twice.
  if (!paidLike) return { requested: false, reason: "included_in_order_total" };

  if (["pending", "pending_confirmation", "verifying"].includes(input.balancePaymentStatus ?? "")) {
    throw new AddedProductPaymentError(
      "balance_payment_pending",
      "A balance payment for this order is awaiting confirmation. Confirm or reject it before requesting more.",
    );
  }

  const requestedCents = input.request.mode === "custom"
    ? cents(input.request.amount)
    : cents(input.addedProductsTotal);
  const currentCents = Math.max(0, cents(Number.isFinite(input.currentAmountDue) ? input.currentAmountDue : 0));
  return {
    requested: true,
    requestedAmount: requestedCents / 100,
    amountDue: (currentCents + requestedCents) / 100,
    balancePaymentStatus: "unpaid",
  };
}

export function addedProductPaymentMessage(input: {
  groupBuyName: string | null | undefined;
  orderCode: string | null | undefined;
  currency: string | null | undefined;
  products: Array<{ productName: string; quantity: number }>;
  requestedAmount: number;
  amountDue: number;
}): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const currency = input.currency ?? "";
  const sym = currency === "GBP" ? "£" : currency === "USD" ? "$" : currency === "EUR" ? "€" : currency ? `${currency} ` : "";
  const lines = input.products.map(p => `• ${esc(p.productName)} × ${p.quantity}`).join("\n");
  return `🧾 <b>Payment Requested</b>\n\n`
    + `Your organiser added to your order${input.orderCode ? ` <b>${esc(input.orderCode)}</b>` : ""}`
    + ` in <b>${esc(input.groupBuyName ?? "the group buy")}</b>:\n${lines}\n\n`
    + `<b>Amount requested:</b> ${sym}${input.requestedAmount.toFixed(2)}\n`
    + `<b>Outstanding balance:</b> ${sym}${input.amountDue.toFixed(2)}\n\n`
    + `Open your order to pay the outstanding balance.`;
}

// ── What an outstanding balance is for ──────────────────────────────────────
// Each payment request leaves a staff note listing the products behind it, so the
// organiser can later see what the amount owed is made of.

export const BALANCE_NOTE_PREFIX = "payment-request:";
export interface BalanceItem { name: string; quantity: number; amount: number }

export function balanceNoteBody(input: {
  currency: string | null | undefined; requestedAmount: number; actor: string; items: BalanceItem[];
}): string {
  const header = `Payment requested · ${input.currency ?? ""} ${input.requestedAmount.toFixed(2)} · @${input.actor.replace(/^@/, "")}`.replace(/\s+/g, " ");
  return [header, ...input.items.map(item => `• ${item.name.replace(/\s+/g, " ").trim()} × ${item.quantity} — ${item.amount.toFixed(2)}`)].join("\n");
}

export function parseBalanceNote(body: string): { requestedAmount: number; items: BalanceItem[] } | null {
  const [header, ...lines] = body.split("\n");
  const amount = /^Payment requested · (?:\S+ )?(\d+(?:\.\d+)?) ·/.exec(header ?? "");
  if (!amount) return null;
  const items = lines.flatMap(line => {
    const match = /^• (.+) × (\d+(?:\.\d+)?) — (\d+(?:\.\d+)?)$/.exec(line);
    return match ? [{ name: match[1], quantity: Number(match[2]), amount: Number(match[3]) }] : [];
  });
  return { requestedAmount: Number(amount[1]), items };
}
