import { describe, expect, it } from "vitest";
import { chromium, expect as browserExpect } from "@playwright/test";

// Browser-only fixtures: every API request is intercepted. No real session or order is changed.
describe.skipIf(process.env.ORGANISER_EDIT_BROWSER_TESTS !== "1")("organiser section saves", () => {
  it("keeps unrelated drafts when saving each section on desktop and mobile", async () => {
    const browser = await chromium.launch({
      executablePath: "/repl/tools/bin/chromium", headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const errors: string[] = [], patches: Record<string, any>[] = [];
      let locked = false, swapCommits = 0;
      page.on("pageerror", error => errors.push(error.message));
      const group = {
        id: "FIXTURE", name: "Synthetic organiser save checks", organiserId: "fixture", currency: "USD",
        status: "active", approvalStatus: "approved", createdAt: "2026-11-01T10:00:00Z",
        shippingOptions: [], infoCards: [], organiserPayments: {}, memberCount: 1, orderCount: 1,
        organiserOrderEditEnabled: true, organiserCanEditStatus: true, organiserCanEditPaymentStatus: true,
        organiserCanEditTracking: true, organiserCanEditNotes: true, organiserCanEditTxId: true,
        organiserCanEditQuantities: true,
      };
      const order: Record<string, any> = {
        id: "O", code: "TEST100", telegramUsername: "fixture_member", status: "Submitted",
        paymentStatus: "confirmed", grandTotal: 100, productSubtotal: 100, deliveryPrice: 0, tip: 0,
        amountDue: 0, paymentMethod: "manual", createdAt: "2026-11-01T10:00:00Z",
        shippingCountry: "GB", accountCountry: "GB", deliveryMethod: "Post", shippingName: "Fixture",
        shippingAddress: "Synthetic address", trackingNumber: null, trackingNumbers: [],
        paymentTxHash: null, paymentTxHashes: [], inpostQrCode: null, adminNotes: null, notes: null,
        lineItems: [{ id: "L1", productId: "P1", productName: "Original product", quantity: 1, unitPrice: 100, lineTotal: 100 }],
      };
      await page.route("**/*", async route => {
        const path = new URL(route.request().url()).pathname;
        if (!path.startsWith("/api/")) return route.continue();
        let body: unknown = [];
        if (route.request().method() === "PATCH" && path === "/api/organiser/group-buys/FIXTURE/orders/O") {
          const patch = route.request().postDataJSON();
          patches.push(patch);
          if (locked && patch.lineItems) return route.fulfill({ status: 409, contentType: "application/json",
            body: JSON.stringify({ code: "supplier_batch_locked", error: "This order belongs to supplier batch GB-001." }) });
          Object.assign(order, patch);
          if (patch.lineItems) order.lineItems = patch.lineItems.map((line: any, index: number) => ({
            ...line, id: line.id ?? `saved-${index}`, productName: index ? "Added product" : "Original product",
            unitPrice: index ? 20 : 100, lineTotal: Number(line.quantity) * (index ? 20 : 100),
          }));
          body = { ok: true, order: { ...order }, paymentRequest: { requested: false } };
        } else if (route.request().method() === "POST" && path.includes("/stock-swap")) {
          const preview = { token: "fixture-preview", reference: "GB-001", orderCode: "TEST100", currency: "USD",
            before: [{ productName: "Original product", quantity: 2 }], after: [{ productName: "Added product", quantity: 1 }],
            difference: -180, amountDue: 0, refundDue: 180, grandTotal: 20 };
          if (path.endsWith("/preview")) body = preview;
          else {
            expect(route.request().postDataJSON()).toMatchObject({ token: "fixture-preview", confirm: true });
            swapCommits++;
            order.lineItems = [{ id: "SWAP-LINE", productId: "P2", productName: "Added product", quantity: 1, unitPrice: 20, lineTotal: 20 }];
            order.grandTotal = 20; order.productSubtotal = 20;
            body = { ok: true, order, stockSwap: preview, paymentRequest: { requested: false } };
          }
        } else if (route.request().method() !== "GET") {
          return route.fulfill({ status: 400, contentType: "application/json", body: '{"error":"Unexpected fixture mutation"}' });
        } else if (path === "/api/account/me") body = {
          telegramUsername: "fixture", verificationRequired: false, country: "GB", credits: 0, organiserStatus: "approved",
        };
        else if (path === "/api/organiser/me") body = { telegramUsername: "fixture", organiserStatus: "approved" };
        else if (path === "/api/organiser/group-buys") body = [group];
        else if (path === "/api/organiser/group-buys/FIXTURE/orders") body = [order];
        else if (path === "/api/organiser/group-buys/FIXTURE/products") body = [
          { id: "P1", name: "Original product", price: 100, active: true },
          { id: "P2", name: "Added product", price: 20, active: true },
        ];
        else if (path.includes("supplier-batches")) body = { config: { enabled: false }, batches: [], allocations: [], proposals: [], rules: [] };
        else if (path.includes("/onward-payments")) body = {
          settings: { enabled: false }, orders: [], payments: [], receipts: [], history: [], request: null,
        };
        else if (path === "/api/config") body = {};
        await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
      });
      // Use the existing Admin-view route with a deliberately invalid fixture nonce.
      // All API calls are fulfilled above, so this grants no real access.
      await page.goto(`${process.env.ORGANISER_EDIT_BROWSER_BASE_URL}/gborganiser?adminGbId=FIXTURE&adminToken=fixture-only`,
        { waitUntil: "domcontentloaded", timeout: 60000 });
      const edit = page.getByRole("button", { name: "Edit order TEST100", exact: true });
      await browserExpect(edit).toBeVisible({ timeout: 45000 }).catch(async error => {
        console.error((await page.locator("body").innerText()).slice(-3000), errors);
        throw error;
      });
      await edit.click();
      const items = page.locator(".oo-edit .oo-edit-items");
      const status = page.locator(".oo-edit .oo-edit-status");
      const payment = page.locator(".oo-edit .oo-edit-payment");
      const quantity = items.locator('input[type="number"]').first();
      await quantity.fill("2");
      await status.locator("select").first().selectOption("Processing");
      await payment.getByPlaceholder("Payment transaction hash…").fill("fixture-transaction");
      await status.getByRole("button", { name: "Save status & tracking", exact: true }).click();
      await browserExpect(status.getByRole("button", { name: "Status & tracking saved" })).toBeVisible();
      expect(patches[0]).not.toHaveProperty("lineItems");
      expect(patches[0]).not.toHaveProperty("paymentTxHashes");
      await browserExpect(quantity).toHaveValue("2");
      await browserExpect(payment.getByPlaceholder("Payment transaction hash…")).toHaveValue("fixture-transaction");
      await payment.getByRole("button", { name: "Save payment details", exact: true }).click();
      await browserExpect(payment.getByRole("button", { name: "Payment details saved" })).toBeVisible();
      expect(patches[1]).toEqual({ paymentTxHashes: ["fixture-transaction"] });
      await browserExpect(quantity).toHaveValue("2");
      await status.locator("select").first().selectOption("Shipped");
      await items.getByRole("button", { name: "Save items", exact: true }).click();
      await browserExpect(items.getByRole("button", { name: "Items saved" })).toBeVisible();
      expect(patches[2]).toEqual({ lineItems: [{ id: "L1", quantity: 2 }] });
      await browserExpect(status.locator("select").first()).toHaveValue("Shipped");
      await browserExpect(page.getByRole("button", { name: "Save all changes", exact: true })).toBeVisible();
      await page.setViewportSize({ width: 390, height: 844 });
      await quantity.scrollIntoViewIfNeeded();
      await browserExpect(quantity).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      // A batched product swap requires review; cancelling cannot mutate the order.
      locked = true;
      await quantity.fill("0");
      await items.getByRole("combobox").fill("Added product");
      await items.getByRole("option", { name: /Added product/ }).click();
      page.once("dialog", async dialog => {
        expect(dialog.message()).toContain("Supplier batch GB-001");
        expect(dialog.message()).toContain("Refund due: USD 180.00");
        await dialog.dismiss();
      });
      await items.getByRole("button", { name: "Save items", exact: true }).click();
      await browserExpect(items.getByText("Stock swap cancelled. No products or payments were changed.", { exact: true })).toBeVisible();
      expect(swapCommits).toBe(0);
      const dialogs: string[] = [];
      page.on("dialog", async dialog => { dialogs.push(dialog.message()); await dialog.accept(); });
      await items.getByRole("button", { name: "Save items", exact: true }).click();
      await browserExpect(items.getByRole("button", { name: "Items saved" })).toBeVisible();
      expect(swapCommits).toBe(1);
      expect(dialogs).toHaveLength(2);
      // The admin-view nonce is deliberately scrubbed from the URL after load.
      // Re-enter the same intercepted fixture route for a fresh-page read.
      await page.goto(`${process.env.ORGANISER_EDIT_BROWSER_BASE_URL}/gborganiser?adminGbId=FIXTURE&adminToken=fixture-only`,
        { waitUntil: "domcontentloaded", timeout: 60000 });
      await page.getByRole("button", { name: "Edit order TEST100", exact: true }).click();
      await browserExpect(page.locator(".oo-edit .oo-edit-items").getByText("Added product", { exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 120000);
});
