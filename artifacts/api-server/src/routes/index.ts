import vendorWalletsRouter, { vendorWalletSetupGate } from "./vendor-wallets";
import managedTelegramRouter from "./managed-telegram";
import vendorPaymentsRouter from "./vendor-payments";
import vendorAuthRouter from "./vendor-auth";
import vendorEmailSettingsRouter from "./vendor-email-settings";
import vendorAccountsAdminRouter from "./vendor-accounts-admin";
import { Router, type IRouter } from "express";
import {
  strictLimiter,
  adminLimiter,
  adminAuthLimiter,
  adminTwoFactorLimiter,
  orderCreateLimiter,
  feedbackLimiter,
  signupLimiter,
} from "../middleware/rate-limits";
import healthRouter from "./health";
import helpVideosRouter from "./help-videos";
import hghBatchGuideRouter from "./hgh-batch-guide";
import productsRouter from "./products";
import jbgYtCatalogueImportRouter from "./jbg-yt-catalogue-import";
import wholesaleVendorMessagesRouter from "./wholesale-vendor-messages";
import deliveryMethodsRouter from "./delivery-methods";
import configRouter from "./config";
import wholesaleUpdatesRouter from "./wholesale-updates";
import groupBuyUpdatesRouter from "./group-buy-updates";
import gbOnwardDeliveryRouter from "./gb-onward-delivery";
import gbOnwardPaymentsRouter from "./gb-onward-payments";
import ordersRouter from "./orders";
import sheetsSyncRouter from "./sheets-sync";
import adminRouter from "./admin";
import paymentsRouter from "./payments";
import feedbackRouter from "./feedback";
import labTestsRouter from "./lab-tests";
import shipmentsRouter from "./shipments";
import vialShopRouter from "./vial-shop";
import accountRouter from "./account";
import orderReceiptRouter from "./order-receipt";
import accountVerificationRouter from "./account-verification";
import groupBuysRouter from "./group-buys";
import groupBuysAdminRouter from "./group-buys-admin";
import telegramRouter from "./telegram";
import bloodTestsRouter from "./blood-tests";
import compoundsRouter from "./compounds";
import glp1Router from "./glp1";
import gbParcelsRouter from "./gb-parcels";
import plotterRouter from "./plotter";
import organiserRouter from "./organiser";
import organiserMarkPaidRouter from "./organiser-mark-paid";
import organiserTransactionDetailsRouter from "./organiser-transaction-details";
import organiserCombineOrdersRouter from "./organiser-combine-orders";
import organiserOrderFlagsRouter from "./organiser-order-flags";
import organiserAdminRouter from "./organiser-admin";
import reshipperRouter from "./reshipper";
import reshipperAdminRouter from "./reshipper-admin";
import reshipperPayoutsRouter from "./reshipper-payouts";
import organiserReshippersRouter from "./organiser-reshippers";
import couriersRouter from "./couriers";
import healthInsightsRouter from "./health-insights";
import telegramTemplatesRouter from "./telegram-templates";
import trackingLinksRouter from "./tracking-links";
import gbTestingRouter from "./gb-testing";
import testingPoolsRouter from "./testing-pools";
import supplierTestingRouter from "./supplier-testing";
import shippingRouter from "./shipping";
import intlShippingRouter from "./intl-shipping";
import gbCountryLegsRouter from "./gb-country-legs";
import couponCodesRouter from "./coupon-codes";
import qiyunleRouter from "./qiyunle";
import adminSystemRouter from "./admin-system";
import orderMessagesRouter from "./order-messages";
import ticketsRouter from "./tickets";
import adminAiChatbotRouter from "./admin-ai-chatbot";
import adminBtChatRouter from "./admin-bt-chat";
import adminSageSettingsRouter from "./admin-sage-settings";
import adminDispatchRouter from "./admin-dispatch";
import { reshipperDispatchRouter, organiserDispatchRouter } from "./dispatch-scoped";
import wholesaleSharesRouter from "./wholesale-shares";
import discordRouter from "./discord";
import gbEntryFeeRouter from "./gb-entry-fee";
import organiserTodosRouter from "./organiser-todos";
import organiserTestingRouter from "./organiser-testing";
import peppysRouter from "./peppys";
import emailTemplatesRouter from "./email-templates";
import groupBuyBreakdownRouter from "./group-buy-breakdown";
import groupBuyRefundsRouter from "./group-buy-refunds";
import groupBuyCoaRouter from "./group-buy-coa";
import halfKitOffersRouter from "./half-kit-offers";
import { halfKitProtection } from "../middleware/half-kit-protection";
import groupBuyOrderRevisionsRouter from "./group-buy-order-revisions";
import supplierBatchesRouter from "./supplier-batches";
import supplierFulfilmentRouter from "./supplier-fulfilment";
import { requestSupplierReconciliation } from "../lib/supplier-batch-worker";
import wholesaleTrackingRouter from "./wholesale-tracking";
import adminAuthRouter from "./admin-auth";
import adminInvoicesRouter from "./admin-invoices";
import vendorPortalRouter from "./vendor-portal";
import vendorPortalExtrasRouter from "./vendor-portal-extras";
import vendorTelegramRouter from "./vendor-telegram";
import vendorThreadsRouter from "./vendor-threads";
import vendorSecurityRouter from "./vendor-security";
import vendorNotificationsRouter from "./vendor-notifications";
import { adminAuthorizationMiddleware } from "../middleware/require-admin";

import testmedaddyRouter from "./testmedaddy";

const router: IRouter = Router();

// Dedicated namespace must run before legacy, path-less account guards.
router.use("/tmd", testmedaddyRouter);

router.use(healthRouter);
router.use(hghBatchGuideRouter);
router.use(helpVideosRouter);

// Tight rate limit on admin auth-check (on top of brute-force lockout)
router.use("/admin/auth-check", adminAuthLimiter);

// Strict rate limiting on sensitive write endpoints
router.use("/orders/lookup", strictLimiter);
router.use("/orders/claim-pin", strictLimiter);
router.use("/orders/:id/generate-test", strictLimiter);
router.use("/orders/:id/submit-test", strictLimiter);
router.use("/orders/:id/pay", strictLimiter);
router.use("/orders/:id/pin", strictLimiter);
router.use("/orders/:id/confirm-fiat", strictLimiter);

// Rate limit order creation (10 per hour per IP) — POST /orders only, not lookups
router.post("/orders", orderCreateLimiter);

// Admin routes get their own limiter
router.use("/admin", adminLimiter);
router.use("/admin/security/enable", adminTwoFactorLimiter);
router.use("/admin/auth/login", adminTwoFactorLimiter);
router.use("/admin/auth/verify", adminTwoFactorLimiter);
router.use("/admin/auth/legacy-login", adminTwoFactorLimiter);
router.use("/admin/auth/step-up", adminTwoFactorLimiter);
router.use("/admin/security/disable", adminTwoFactorLimiter);
router.use("/admin/security/recovery-codes", adminTwoFactorLimiter);
// Authentication endpoints are intentionally mounted before the protected
// boundary; every other /admin route gets its mode from the database.
router.use(adminAuthRouter);
router.use("/admin", adminAuthorizationMiddleware);
// The half-kit guard calls requireAdmin for protected order mutations.
// Validate session/CSRF first; otherwise session-only admins are rejected as
// if they had not logged in, before routing and other writes can reach handlers.
router.use(halfKitProtection);
// Successful mutations schedule a bounded server-side reconciliation. Automatic
// payment workers are also covered by the periodic scheduler.
router.use((req, res, next) => {
  if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method) && !req.path.includes("/supplier-batches") && !req.path.includes("/supplier-fulfilment")) {
    res.once("finish", () => { if (res.statusCode < 400) requestSupplierReconciliation(); });
  }
  next();
});
router.use(supplierBatchesRouter);
router.use(supplierFulfilmentRouter);
router.use(adminInvoicesRouter);
router.use(vendorAuthRouter);
router.use(vendorEmailSettingsRouter);
router.use("/vendor", vendorWalletSetupGate);
router.use(vendorWalletsRouter);
router.use(vendorPaymentsRouter);
router.use(vendorAccountsAdminRouter);
router.use(vendorPortalRouter);
router.use(vendorPortalExtrasRouter);
router.use(vendorTelegramRouter);
router.use(vendorThreadsRouter);
router.use(vendorSecurityRouter);
router.use(vendorNotificationsRouter);

// These routers expose both public and admin-prefixed endpoints. Mount them
// after the scoped admin boundary so their /admin handlers receive the
// authenticated session while their public handlers remain unaffected.
router.use(productsRouter);
router.use(jbgYtCatalogueImportRouter);
router.use(wholesaleVendorMessagesRouter);
router.use(deliveryMethodsRouter);
router.use(configRouter);
router.use(wholesaleUpdatesRouter);
router.use(groupBuyUpdatesRouter);
router.use(gbOnwardDeliveryRouter);
router.use(gbOnwardPaymentsRouter);

// Feedback submission rate limiting
router.use("/feedback", feedbackLimiter);

// Account auth endpoints get strict rate limiting
router.use("/account/signup", signupLimiter);
router.use("/vial/seller/signup", signupLimiter);
router.post("/wholesale-invite/:code/register", signupLimiter);
router.use("/account/login", strictLimiter);
router.use("/account/smart-login", strictLimiter);
router.use("/account/order-login", strictLimiter);
router.use("/account/forgot-password", strictLimiter);
router.use("/account/reset-password", strictLimiter);
router.use("/account/join-gb", strictLimiter);
router.use("/account/entry-fee", strictLimiter);

router.use(ordersRouter);
router.use(sheetsSyncRouter);
router.use(adminRouter);
router.use(paymentsRouter);
router.use(feedbackRouter);
router.use(labTestsRouter);
router.use(shipmentsRouter);
router.use(vialShopRouter);
router.use(accountVerificationRouter);
router.use(orderReceiptRouter);
router.use(accountRouter);
router.use(groupBuysRouter);
router.use(groupBuysAdminRouter);
router.use(gbParcelsRouter);
router.use(telegramRouter);
router.use(bloodTestsRouter);
router.use(compoundsRouter);
router.use(glp1Router);
router.use(plotterRouter);
router.use(managedTelegramRouter);
router.use(organiserRouter);
router.use(groupBuyOrderRevisionsRouter);
router.use(organiserMarkPaidRouter);
router.use(organiserTransactionDetailsRouter);
router.use(organiserCombineOrdersRouter);
router.use(organiserOrderFlagsRouter);
router.use(organiserAdminRouter);
router.use(reshipperRouter);
router.use(reshipperAdminRouter);
router.use(reshipperPayoutsRouter);
router.use(organiserReshippersRouter);
router.use(couriersRouter);
router.use(healthInsightsRouter);
router.use(telegramTemplatesRouter);
router.use(trackingLinksRouter);
router.use(gbTestingRouter);
router.use(testingPoolsRouter);
router.use(supplierTestingRouter);
router.use(shippingRouter);
router.use(intlShippingRouter);
router.use(gbCountryLegsRouter);
router.use(couponCodesRouter);
router.use(qiyunleRouter);
router.use(adminSystemRouter);
router.use(orderMessagesRouter);
router.use(ticketsRouter);
router.use(adminAiChatbotRouter);
router.use(adminBtChatRouter);
router.use(adminSageSettingsRouter);
router.use(adminDispatchRouter);
router.use(reshipperDispatchRouter);
router.use(organiserDispatchRouter);
router.use(wholesaleSharesRouter);
router.use(discordRouter);
router.use(gbEntryFeeRouter);
router.use(organiserTodosRouter);
router.use(organiserTestingRouter);
router.use(peppysRouter);
router.use(emailTemplatesRouter);
router.use(groupBuyBreakdownRouter);
router.use(groupBuyRefundsRouter);
router.use(groupBuyCoaRouter);
router.use(halfKitOffersRouter);
router.use(wholesaleTrackingRouter);

// ── GET /fx-rates — server-side proxy for frankfurter.app FX rates ──────────
// Proxies GBP→USD/EUR rates so the browser avoids CORS restrictions.
// Caches the upstream response for 1 hour via Cache-Control headers.
router.get("/fx-rates", async (_req, res) => {
  try {
    const upstream = await fetch("https://api.frankfurter.app/latest?from=GBP&to=USD,EUR", {
      signal: AbortSignal.timeout(5000),
    });
    if (!upstream.ok) { res.status(502).json({ error: "Upstream FX API error" }); return; }
    const data = await upstream.json() as { rates?: Record<string, number> };
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.json({ rates: data.rates ?? {} });
  } catch {
    res.status(502).json({ error: "Failed to fetch FX rates" });
  }
});

export default router;
