type SwapPreview = {
  token: string; reference: string; orderCode: string; currency: string;
  before: { productName: string; quantity: number }[]; after: { productName: string; quantity: number }[];
  amountDue: number; refundDue: number; difference: number; grandTotal: number;
};

/** Shared by both organiser dashboards; only an explicit confirmation can commit. */
export async function confirmOrganiserStockSwap(
  orderUrl: string,
  body: Record<string, unknown>,
  { fetcher = fetch, confirm = (message: string) => window.confirm(message), notify = (message: string) => window.alert(message) }:
    { fetcher?: typeof fetch; confirm?: (message: string) => boolean; notify?: (message: string) => void } = {},
): Promise<any> {
  if (Object.keys(body).some(key => !["lineItems", "requestPayment"].includes(key) && body[key] !== undefined)) {
    throw new Error("Save status, tracking, notes and payment changes separately, then use Save items to confirm the stock swap.");
  }
  const post = async (suffix: string, input: unknown) => {
    const response = await fetcher(`${orderUrl}/stock-swap${suffix}`, {
      method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error ?? "Could not save the stock swap.");
    return data;
  };
  const preview: SwapPreview = await post("/preview", { lineItems: body.lineItems });
  const list = (items: SwapPreview["before"]) => items.map(i => `${i.productName} × ${i.quantity}`).join("\n");
  const money = (value: number) => `${preview.currency} ${value.toFixed(2)}`;
  const settlement = preview.refundDue > 0
    ? `Refund due: ${money(preview.refundDue)} — not yet paid.`
    : preview.amountDue > 0 ? `Additional payment due: ${money(preview.amountDue)} — not yet paid.` : "No additional payment or refund.";
  if (!confirm(`Confirm replacement from spare stock for order #${preview.orderCode}?\n\n`
    + `Before:\n${list(preview.before)}\n\nAfter:\n${list(preview.after)}\n\n${settlement}\n`
    + `New order total: ${money(preview.grandTotal)}.\n\n`
    + `Supplier batch ${preview.reference} and its original purchase stay unchanged. This order will not be purchased again.\n`
    + "Confirm only if you have the replacement products available from spares.")) {
    throw new Error("Stock swap cancelled. No products or payments were changed.");
  }
  const result = await post("", { lineItems: body.lineItems, token: preview.token, confirm: true });
  notify(`Stock swap saved. ${settlement}\nSupplier batch ${preview.reference} is unchanged.`);
  return result;
}
