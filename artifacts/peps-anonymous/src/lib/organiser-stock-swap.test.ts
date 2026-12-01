import { describe, expect, it, vi } from "vitest";
import { confirmOrganiserStockSwap } from "./organiser-stock-swap";

const body = { lineItems: [{ id: "old", quantity: 0 }, { productId: "new", quantity: 1 }] };
const preview = { token: "fresh", reference: "GB-001", orderCode: "123", currency: "USD",
  before: [{ productName: "Original", quantity: 1 }], after: [{ productName: "Replacement", quantity: 1 }],
  difference: 20, amountDue: 20, refundDue: 0, grandTotal: 120 };
function setup(accept = true, review = preview) {
  const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(fetcher.mock.calls.length === 1
    ? review : { ok: true, order: { id: "order", amountDue: review.amountDue }, stockSwap: review }), { status: 200 }));
  const confirm = vi.fn<(message: string) => boolean>(() => accept), notify = vi.fn<(message: string) => void>();
  return { fetcher, confirm, notify };
}
describe("organiser confirms stock-swap preview", () => {
  it("shows the exact items, batch and net balance before committing", async () => {
    const deps = setup();
    const result = await confirmOrganiserStockSwap("/api/organiser/group-buys/G/orders/O", body, deps);
    expect(deps.confirm).toHaveBeenCalledOnce();
    const message = deps.confirm.mock.calls[0][0];
    expect(message).toMatch(/Original × 1/);
    expect(message).toMatch(/Replacement × 1/);
    expect(message).toMatch(/GB-001/);
    expect(message).toMatch(/USD 20.00/);
    expect(message).toMatch(/not.*purchased again/i);
    expect(JSON.parse(deps.fetcher.mock.calls[1][1]!.body as string)).toEqual({ ...body, token: "fresh", confirm: true });
    expect(result.order.amountDue).toBe(20);
  });
  it("does not save when the confirmation is cancelled", async () => {
    const deps = setup(false);
    await expect(confirmOrganiserStockSwap("/api/order", body, deps)).rejects.toThrow(/cancelled/i);
    expect(deps.fetcher).toHaveBeenCalledOnce();
  });
  it("shows refunds as due, not paid, before and after saving", async () => {
    const deps = setup(true, { ...preview, difference: -20, refundDue: 20, amountDue: 0 });
    await confirmOrganiserStockSwap("/api/order", body, deps);
    expect(deps.confirm.mock.calls[0][0]).toMatch(/Refund due.*20.00.*not.*paid/i);
    expect(deps.notify.mock.calls[0][0]).toMatch(/Refund due.*20.00/i);
  });
  it("keeps mixed status/payment edits out of the stock-swap transaction", async () => {
    const deps = setup();
    await expect(confirmOrganiserStockSwap("/api/order", { ...body, paymentStatus: "confirmed" }, deps)).rejects.toThrow(/separately/i);
    expect(deps.fetcher).not.toHaveBeenCalled();
  });
  it("does not confirm if the server rejects the preview", async () => {
    const deps = setup();
    deps.fetcher.mockImplementationOnce(async () => new Response(JSON.stringify({ error: "Editing is disabled" }), { status: 403 }));
    await expect(confirmOrganiserStockSwap("/api/order", body, deps)).rejects.toThrow(/disabled/);
    expect(deps.confirm).not.toHaveBeenCalled();
  });
});
