// Draft state for an organiser asking a customer to pay for products the
// organiser added to an existing order. The server only creates a request on
// orders whose original payment is already confirmed; unpaid orders simply pay
// their recalculated total.

export type PaymentRequestDraft = { mode: "none" | "products" | "custom"; amount: string };

export const NO_PAYMENT_REQUEST: PaymentRequestDraft = { mode: "none", amount: "" };

export const MAX_PAYMENT_REQUEST = 100_000;

export function isPaidLike(paymentStatus: string | null | undefined): boolean {
  return paymentStatus === "confirmed" || paymentStatus === "test_confirmed";
}

function customAmount(draft: PaymentRequestDraft): number {
  const text = draft.amount.trim();
  return /^\d+(\.\d{1,2})?$/.test(text) ? Number(text) : Number.NaN;
}

/** A message when the draft cannot be submitted, otherwise null. */
export function paymentRequestError(draft: PaymentRequestDraft | undefined, productsTotal: number): string | null {
  if (!draft || draft.mode === "none") return null;
  if (draft.mode === "products") {
    return productsTotal > 0 ? null : "Add a product before requesting payment.";
  }
  const amount = customAmount(draft);
  if (!Number.isFinite(amount) || amount <= 0) return "Enter the amount to request, e.g. 25.00.";
  if (amount > MAX_PAYMENT_REQUEST) return "That amount is too large.";
  return null;
}

/** The `requestPayment` API field, or undefined when nothing is requested. */
export function paymentRequestBody(
  draft: PaymentRequestDraft | undefined,
): { mode: "products" } | { mode: "custom"; amount: number } | undefined {
  if (!draft || draft.mode === "none") return undefined;
  if (draft.mode === "products") return { mode: "products" };
  const amount = customAmount(draft);
  return Number.isFinite(amount) && amount > 0 ? { mode: "custom", amount } : undefined;
}

/** The amount the customer will be asked for with this draft (0 when none). */
export function requestedAmount(draft: PaymentRequestDraft | undefined, productsTotal: number): number {
  if (!draft || draft.mode === "none") return 0;
  if (draft.mode === "products") return Math.round(Math.max(0, productsTotal) * 100) / 100;
  const amount = customAmount(draft);
  return Number.isFinite(amount) && amount > 0 ? amount : 0;
}
