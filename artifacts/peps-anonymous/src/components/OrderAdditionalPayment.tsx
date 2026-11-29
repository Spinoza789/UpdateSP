import { MarkOrdersPaid } from "./MarkOrdersPaid";

export function OrderAdditionalPayment({ groupBuyId, orderId, amountDue = 0, currency, balancePaymentStatus, allowed, orderStatus, onSaved, items = [] }: {
  groupBuyId: string; orderId: string; amountDue?: number; currency: string;
  balancePaymentStatus?: string | null; allowed: boolean; orderStatus?: string;
  onSaved: () => void | Promise<void>;
  /** The added products behind the outstanding amount, when known. */
  items?: Array<{ name: string; quantity: number; amount: number }>;
}) {
  const outstanding = Number.isFinite(amountDue) && amountDue > 0;
  if (!outstanding && balancePaymentStatus !== "confirmed") return null;
  return <section className="my-3 rounded-xl border p-3" data-testid={`additional-payment-${orderId}`}
    style={{ background: "var(--t-surface2)", borderColor: "var(--t-border)", color: "var(--t-text)" }}>
    <h4 className="text-xs font-bold uppercase tracking-wide">Additional payment</h4>
    {outstanding ? <>
      <p className="mt-1 text-sm font-semibold" data-testid={`additional-amount-${orderId}`}>
        Outstanding: {currency} {amountDue.toFixed(2)}
      </p>
      {items.length > 0 && <ul className="my-2 space-y-0.5 text-xs" data-testid={`additional-items-${orderId}`} style={{ color: "var(--t-muted)" }}>
        {items.map((item, index) => <li key={`${item.name}:${index}`} className="flex justify-between gap-3">
          <span>{item.name} × {item.quantity}</span>
          <span className="shrink-0 tabular-nums">{currency} {item.amount.toFixed(2)}</span>
        </li>)}
      </ul>}
      {!["Cancelled", "Refunded", "Draft"].includes(orderStatus ?? "") && <div className="mt-2"><MarkOrdersPaid
        groupBuyId={groupBuyId} orderIds={[orderId]} allowed={allowed}
        label={`Mark additional ${currency} ${amountDue.toFixed(2)} paid`}
        balance={{ amount: amountDue, currency }} onSaved={onSaved} /></div>}
    </> : <p className="mt-1 text-sm font-semibold text-emerald-600" data-testid={`additional-paid-${orderId}`}>Additional payment paid</p>}
  </section>;
}
