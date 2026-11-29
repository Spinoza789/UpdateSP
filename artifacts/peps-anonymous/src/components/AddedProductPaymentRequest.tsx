import {
  type PaymentRequestDraft, paymentRequestError, requestedAmount,
} from "@/lib/added-product-payment-request";

/**
 * Lets an organiser ask the customer to pay for products the organiser is
 * adding to an order: nothing, the total of the added products, or their own
 * amount. The request becomes the order's outstanding balance, which the
 * customer pays from their order page.
 */
export function AddedProductPaymentRequest({ idPrefix, currency, productsTotal, value, onChange, scope = "order" }: {
  idPrefix: string;
  currency: string;
  /** Line total of the products being added (per order when `scope` is "bulk"). */
  productsTotal: number;
  value: PaymentRequestDraft;
  onChange: (next: PaymentRequestDraft) => void;
  /** "bulk" words the copy for several orders, where only paid orders get a request. */
  scope?: "order" | "bulk";
}) {
  const error = paymentRequestError(value, productsTotal);
  const amount = requestedAmount(value, productsTotal);
  const money = (n: number) => `${currency} ${n.toFixed(2)}`.trim();
  const options: { mode: PaymentRequestDraft["mode"]; label: string }[] = [
    { mode: "none", label: "Don't request payment" },
    { mode: "products", label: `Total of added products${productsTotal > 0 ? ` (${money(productsTotal)}${scope === "bulk" ? " per order" : ""})` : ""}` },
    { mode: "custom", label: scope === "bulk" ? "My own amount per order" : "My own amount" },
  ];
  return (
    <fieldset className="rounded-xl border p-3 space-y-2" data-testid={`${idPrefix}-payment-request`}
      style={{ background: "var(--t-surface2)", borderColor: "var(--t-border)", color: "var(--t-text)" }}>
      <legend className="px-1 text-[11px] font-bold uppercase tracking-wide" style={{ color: "var(--t-muted)" }}>
        Request payment for added products
      </legend>
      <div className="space-y-1.5">
        {options.map(option => (
          <label key={option.mode} className="flex items-center gap-2 text-xs font-medium cursor-pointer">
            <input type="radio" name={`${idPrefix}-payment-request-mode`} value={option.mode}
              checked={value.mode === option.mode}
              onChange={() => onChange({ ...value, mode: option.mode })} />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
      {value.mode === "custom" && (
        <label className="flex items-center gap-2 text-xs font-medium">
          <span style={{ color: "var(--t-muted)" }}>Amount ({currency})</span>
          <input type="text" inputMode="decimal" placeholder="0.00" value={value.amount}
            aria-label="Amount to request" aria-invalid={Boolean(error)}
            onChange={event => onChange({ ...value, amount: event.target.value })}
            className="h-8 w-28 rounded-lg px-2 text-xs font-mono"
            style={{ background: "var(--t-surface)", border: "1px solid var(--t-border)", color: "var(--t-text)", outline: "none" }} />
        </label>
      )}
      {error && <p className="text-[11px] font-medium" role="alert" style={{ color: "#dc2626" }}>{error}</p>}
      {value.mode !== "none" && !error && (
        <p className="text-[11px]" style={{ color: "var(--t-muted)" }} data-testid={`${idPrefix}-payment-request-summary`}>
          {scope === "bulk"
            ? `Each already-paid order that receives the product will owe ${money(amount)} as an outstanding balance, and the customer is notified. Unpaid orders just pay their new total.`
            : `The customer will owe ${money(amount)} as an outstanding balance, payable from their order page, and is notified when you save.`}
        </p>
      )}
    </fieldset>
  );
}
