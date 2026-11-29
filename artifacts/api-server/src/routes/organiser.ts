import { qrOrderBatches } from "../lib/qr-order-batches";
import { parseKitFeeSettings, updateGroupKitFees } from "../lib/group-buy-kit-fees";
import { qrPostedOrderUpdate } from "../lib/qr-posted-order";
import { withAdditionReferences } from "../lib/addition-order-references";
import { validateGroupProductLabReport } from "../lib/group-product-lab-report";
import { parseBankTransfer } from "@workspace/api-zod/bank-transfer";
import { getGbOrderCounts, gbOrderPersonKey } from "../lib/gb-multiple-orders";
import { editOrderWithHalfKits } from "../lib/half-kit-order-edit";
import { organiserHalfKitEditInput } from "../lib/half-kit-organiser-edit";
import { gbHalfKitClaimsTable } from "@workspace/db";
import { assertNoActiveRefund, assertNoActiveRefunds, RefundMutationBlockedError, refundMutableOrderWhere, withRefundMutationGuard } from "../lib/refund-mutation-guard";
import { Router, type IRouter, type Request } from "express";
import { validAllowCreditsSetting } from "../lib/group-buy-credit-policy";
import { lockGroupStock, setGroupStockCap, stockQuantity, stockSelection, updateGroupStock, GroupStockError, type StockMode } from "../lib/group-buy-stock";
import bcrypt from "bcryptjs";
import { db } from "@workspace/db";
import {
  accountsTable,
  accountGroupBuysTable,
  groupBuysTable,
  groupBuyProductsTable,
  gbCountryLegsTable,
  productsTable,
  labTestsTable,
  ordersTable,
  orderLineItemsTable,
  orderNotesTable,
  gbParcelsTable,
  intlShippingRatesTable,
  testingPoolsTable,
  poolParticipantsTable,
  gbEntryFeePaymentsTable,
  type GroupBuy,
} from "@workspace/db";
import { eq, and, or, sql, desc, asc, inArray, ilike, isNull, isNotNull, gt } from "drizzle-orm";
import { parseLabTestBatchCode } from "../lib/lab-test-warehouse";
import { randomUUID, randomBytes } from "crypto";
import { requireAccount } from "../middleware/account-auth";
import { requireOrganiser } from "../middleware/require-organiser";
import { validateAdminOrganiserSession } from "../lib/admin-organiser-sessions";
import { writeLog } from "../lib/audit-log";
import { notifyUser, notifyUserFromTemplate, sendTelegramMessage, sendAdminFromTemplate } from "../lib/telegram";
import { GoogleGenAI } from "../lib/google-genai";
import { confirmEntryFeePayment, rejectEntryFeePayment } from "../lib/gb-entry-fee";
import { callSageAI, type ContentPart } from "../lib/sage-ai";
import { toSageContentParts, type LabFilePart } from "../lib/gemini-lab-extract";
import { parseGroupBuyAdminFeeCountries, resolveGroupBuyAdminFee } from "../lib/group-buy-admin-fee";
import { validateGroupBuyShippingOptions } from "../lib/group-buy-shipping-options";
import {
  allocateShipping,
  reconcileShippingAdjustment,
  ShippingAdjustmentError,
} from "../lib/group-buy-shipping-adjustment";
import { halfKitShippingSnapshots, preserveHalfKitShipping } from "../lib/half-kit-shipping";
import { isMergedAwayOrder } from "../lib/gb-combine-orders";
import {
  AddedProductPaymentError, addedProductPaymentMessage, parseAddedProductPaymentRequest, planAddedProductPayment,
  BALANCE_NOTE_PREFIX, balanceNoteBody, parseBalanceNote, type BalanceItem,
  type AddedProductPaymentPlan, type AddedProductPaymentRequest,
} from "../lib/added-product-payment-request";
import { prepareTrackingWrite } from "../lib/tracking-write";
import { getTrackingPackages } from "@workspace/shipping/tracking";
import { formatTrackingNumbersForNotification } from "../lib/tracking-notification";
import { unchangedTrackingWriteFields } from "../lib/tracking-write-cas";
import { validateParcelDestination } from "../lib/parcel-destination-service";

const router: IRouter = Router();
const BCRYPT_ROUNDS = 10;

// ── Admin fee resolution helper ────────────────────────────────────────────────
// Mirrors the customer-facing edit logic in orders.ts: fixed fees keep the stored
// amount, percentage fees track the current product subtotal. A fee is only ever
// recomputed (never newly added) when the order already carries one — organiser
// total-recompute paths must never introduce a fee an order never had.
function resolveAdminFeeOnRecompute(
  storedAdminFeeRaw: unknown,
  storedAdminFeeLabel: string | null | undefined,
  gbFeeSettings: { adminFeeEnabled?: boolean | null; adminFeeType?: string | null; adminFeeAmount?: unknown; adminFeeLabel?: string | null },
  newProductSubtotal: number,
): { resolvedAdminFee: number; resolvedAdminFeeLabel: string | null } {
  const storedAdminFee = parseFloat(String(storedAdminFeeRaw ?? "0"));
  let resolvedAdminFee = storedAdminFee;
  let resolvedAdminFeeLabel = storedAdminFeeLabel ?? null;
  if (storedAdminFee > 0 && gbFeeSettings.adminFeeEnabled && gbFeeSettings.adminFeeType === "percent" && gbFeeSettings.adminFeeAmount != null) {
    resolvedAdminFee = Number(((newProductSubtotal * parseFloat(String(gbFeeSettings.adminFeeAmount))) / 100).toFixed(2));
    resolvedAdminFeeLabel = resolvedAdminFee > 0 ? (gbFeeSettings.adminFeeLabel ?? null) : null;
  }
  return { resolvedAdminFee, resolvedAdminFeeLabel };
}

// ── Lab-test duplicate helper ─────────────────────────────────────────────────
async function findLabTestDuplicate(
  url: string | null | undefined,
  batchCode: string | null | undefined,
  testDate: string | null | undefined,
  peptideName: string | null | undefined,
): Promise<number | null> {
  const conditions: ReturnType<typeof eq>[] = [];
  const trimmedUrl = url?.trim();
  if (trimmedUrl) conditions.push(eq(labTestsTable.url, trimmedUrl));
  const trimmedBatch = batchCode?.trim();
  const trimmedDate = testDate?.trim();
  const trimmedName = peptideName?.trim();
  if (trimmedBatch && trimmedDate && trimmedName) {
    conditions.push(
      and(
        isNotNull(labTestsTable.batchCode),
        eq(labTestsTable.batchCode, trimmedBatch),
        isNotNull(labTestsTable.testDate),
        eq(labTestsTable.testDate, trimmedDate),
        eq(labTestsTable.peptideName, trimmedName),
      ) as ReturnType<typeof eq>,
    );
  }
  if (conditions.length === 0) return null;
  const [found] = await db
    .select({ id: labTestsTable.id })
    .from(labTestsTable)
    .where(or(...conditions))
    .limit(1);
  return found?.id ?? null;
}

function escapeHtml(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Returns the Drizzle WHERE condition for GB ownership.
 * When admin organiser mode is active, bypasses ownership filter and
 * returns only the target GB (adminGbId) instead.
 * @param req Express request (with req.organiser set)
 * @param gbId The GB id param from the route (if filtering by specific GB)
 */
export function gbOwner(req: Request, gbId?: string | null) {
  if (req.organiser?.isAdmin) {
    const targetId = gbId ?? req.organiser.adminGbId;
    return targetId ? eq(groupBuysTable.id, targetId) : sql`true`;
  }
  const username = req.organiser!.telegramUsername;
  return gbId
    ? and(eq(groupBuysTable.id, gbId), eq(groupBuysTable.organiserId, username))
    : eq(groupBuysTable.organiserId, username);
}

// ─── Gemini client (reuse env vars already used by gemini-lab-extract) ─────────
const gemini = new GoogleGenAI({
  apiKey: process.env["AI_INTEGRATIONS_GEMINI_API_KEY"],
  httpOptions: {
    apiVersion: "",
    baseUrl: process.env["AI_INTEGRATIONS_GEMINI_BASE_URL"],
  },
});

// ─── Helpers ───────────────────────────────────────────────────────────────────

function shortId(len = 5): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(len);
  let s = "";
  for (let i = 0; i < len; i++) s += chars[bytes[i] % chars.length];
  return s;
}

async function uniqueGroupBuyId(): Promise<string> {
  for (let i = 0; i < 10; i++) {
    const id = shortId(5);
    const [existing] = await db.select({ id: groupBuysTable.id }).from(groupBuysTable).where(eq(groupBuysTable.id, id));
    if (!existing) return id;
  }
  return randomUUID().slice(0, 8);
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function formatGb(gb: GroupBuy) {
  return {
    ...gb,
    infoCards: parseJson(gb.infoCards, []),
    shippingOptions: parseJson(gb.shippingOptions, []),
    adminFeeCountries: parseJson((gb as Record<string, unknown>).adminFeeCountries as string, []),
    sharedShippingCountries: parseJson((gb as Record<string, unknown>).sharedShippingCountries as string, []),
    // organiserPayments and pnlCosts are JSONB — returned as-is
    organiserPayments: gb.organiserPayments ?? null,
    pnlCosts: gb.pnlCosts ?? null,
    vendorShippingAmount: gb.vendorShippingAmount != null ? parseFloat(String(gb.vendorShippingAmount)) : null,
  };
}

function validateShippingOptions(opts: unknown): string | null {
  return validateGroupBuyShippingOptions(opts);
}

// ─── Profile Routes ─────────────────────────────────────────────────────────────

class InvalidCustomItemError extends Error {
  constructor() { super("A custom item needs a name (up to 200 characters), a price and a quantity."); }
}

// GET /api/organiser/me — profile + organiser status (no organiser role required)
router.get("/organiser/me", requireAccount, async (req, res): Promise<void> => {
  const username = req.account!.telegramUsername;
  const [account] = await db
    .select({
      telegramUsername: accountsTable.telegramUsername,
      email: accountsTable.email,
      organiserStatus: accountsTable.organiserStatus,
      organiserApprovedAt: accountsTable.organiserApprovedAt,
      organiserPaymentMethods: accountsTable.organiserPaymentMethods,
      organiserAllowedVendors: accountsTable.organiserAllowedVendors,
    })
    .from(accountsTable)
    .where(eq(accountsTable.telegramUsername, username));

  if (!account) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  res.json(account);
});

// GET /api/organiser/search-users?q= — autocomplete: usernames starting with q
router.get("/organiser/search-users", requireOrganiser, async (req, res): Promise<void> => {
  const q = String(req.query["q"] ?? "").toLowerCase().trim().replace(/^@/, "");
  if (!q) { res.json([]); return; }
  const rows = await db
    .select({ telegramUsername: accountsTable.telegramUsername })
    .from(accountsTable)
    .where(ilike(accountsTable.telegramUsername, `${q}%`))
    .limit(6);
  res.json(rows.map(r => r.telegramUsername));
});

// GET /api/organiser/check-user/:username — check if an account exists
router.get("/organiser/check-user/:username", requireOrganiser, async (req, res): Promise<void> => {
  const username = String(req.params["username"]).toLowerCase().trim().replace(/^@/, "");
  const [account] = await db
    .select({ telegramUsername: accountsTable.telegramUsername })
    .from(accountsTable)
    .where(sql`lower(${accountsTable.telegramUsername}) = ${username}`);
  res.json({ exists: !!account });
});

// POST /api/organiser/apply — apply to become a GB organiser
router.post("/organiser/apply", requireAccount, async (req, res): Promise<void> => {
  const username = req.account!.telegramUsername;

  const [account] = await db
    .select({ organiserStatus: accountsTable.organiserStatus })
    .from(accountsTable)
    .where(eq(accountsTable.telegramUsername, username));

  if (!account) {
    res.status(404).json({ error: "Account not found" });
    return;
  }

  if (account.organiserStatus === "approved") {
    res.status(409).json({ error: "You are already an approved GB Organiser." });
    return;
  }
  if (account.organiserStatus === "applied") {
    res.status(409).json({ error: "Your application is already pending review." });
    return;
  }
  if (account.organiserStatus === "suspended") {
    res.status(403).json({ error: "Your GB Organiser account has been suspended. Contact admin to appeal." });
    return;
  }

  await db
    .update(accountsTable)
    .set({ organiserStatus: "applied" })
    .where(eq(accountsTable.telegramUsername, username));

  writeLog("change", "info", "organiser_applied", `Account @${username} applied to become a GB Organiser`, { username }).catch(() => {});
  sendAdminFromTemplate("admin_role_application_organiser", { username }).catch(() => {});

  res.json({ ok: true, organiserStatus: "applied" });
});

// PUT /api/organiser/me/payment-methods — update global payment methods
router.put("/organiser/me/payment-methods", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const { usdtWallet, revolutHandle, paypalHandle, cryptoCurrency, cryptoNetwork, cryptoWalletAddress } = req.body as {
    usdtWallet?: string | null;
    revolutHandle?: string | null;
    paypalHandle?: string | null;
    cryptoCurrency?: string | null;
    cryptoNetwork?: string | null;
    cryptoWalletAddress?: string | null;
  };

  const methods = {
    usdtWallet: usdtWallet ? String(usdtWallet).trim() : undefined,
    revolutHandle: revolutHandle ? String(revolutHandle).trim() : undefined,
    paypalHandle: paypalHandle ? String(paypalHandle).trim() : undefined,
    cryptoCurrency: cryptoCurrency ? String(cryptoCurrency).trim() : undefined,
    cryptoNetwork: cryptoNetwork ? String(cryptoNetwork).trim() : undefined,
    cryptoWalletAddress: cryptoWalletAddress ? String(cryptoWalletAddress).trim() : undefined,
  };

  const [updated] = await db
    .update(accountsTable)
    .set({ organiserPaymentMethods: methods })
    .where(eq(accountsTable.telegramUsername, username))
    .returning({ organiserPaymentMethods: accountsTable.organiserPaymentMethods });

  res.json({ ok: true, organiserPaymentMethods: updated.organiserPaymentMethods });
});

// ─── Group Buy Routes ───────────────────────────────────────────────────────────

// GET /api/organiser/group-buys — list own GBs
router.get("/organiser/group-buys", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;

  const rows = await db
    .select()
    .from(groupBuysTable)
    .where(gbOwner(req))
    .orderBy(desc(groupBuysTable.createdAt));

  res.json(rows.map(formatGb));
});

// POST /api/organiser/group-buys — create a GB
router.post("/organiser/group-buys", requireOrganiser, async (req, res): Promise<void> => {
  if (!validAllowCreditsSetting(req.body.allowCredits)) {
    res.status(400).json({ error: "allowCredits must be a boolean" });
    return;
  }
  const username = req.organiser!.telegramUsername;
  if (req.body && Object.prototype.hasOwnProperty.call(req.body, "cryptoRefundsEnabled")) {
    res.status(403).json({ code: "admin_only_setting", error: "admin_only_setting" });
    return;
  }

  const {
    name, description, closeDate, invitePin, manufacturer, manufacturerCountry,
    infoCards, currency, labTestSupplier, vendorShippingEnabled, vendorShippingMessage,
    vendorShippingAmount,
    paymentMessageEnabled, paymentMessage, paymentsEnabled, memberLimit, minMembers,
    maxKitsPerCustomer, maxKitsTotal, minKitsPerPerson,
    shippingOptions, organiserPayments, allowedCountries, excludedCountries, blockedAccounts,
    adminFeeEnabled, adminFeeType, adminFeeAmount, adminFeeLabel,
    entryFeeEnabled, entryFeeAmount, entryFeeLabel,
    allowHalfKits, qrUploadInpostEnabled, qrUploadRoyalMailEnabled, qrUploadMessage,
    orderPageMessage,
  } = req.body;

  if (!name || typeof name !== "string" || name.trim().length === 0) {
    res.status(400).json({ error: "name is required" });
    return;
  }

  try {
    if (organiserPayments) organiserPayments.bankTransfer = parseBankTransfer(organiserPayments.bankTransfer);
  } catch (error) { res.status(400).json({ error: (error as Error).message }); return; }

  if (invitePin && (typeof invitePin !== "string" || !/^\d{4}$/.test(invitePin.trim()))) {
    res.status(400).json({ error: "invitePin must be exactly 4 numeric digits" });
    return;
  }

  if (shippingOptions !== undefined && shippingOptions !== null) {
    const err = validateShippingOptions(shippingOptions);
    if (err) { res.status(400).json({ error: err }); return; }
  }

  const parsedMemberLimit = memberLimit != null && memberLimit !== "" ? parseInt(String(memberLimit)) : null;
  if (parsedMemberLimit !== null && (isNaN(parsedMemberLimit) || parsedMemberLimit < 1)) {
    res.status(400).json({ error: "memberLimit must be a positive integer" });
    return;
  }

  let invitePinHash: string | undefined;
  if (invitePin && typeof invitePin === "string" && invitePin.trim().length > 0) {
    invitePinHash = await bcrypt.hash(invitePin.trim(), BCRYPT_ROUNDS);
  }

  const id = await uniqueGroupBuyId();

  const [gb] = await db.insert(groupBuysTable).values({
    id,
    name: name.trim(),
    description: description ? String(description).trim() : undefined,
    status: "draft",
    closeDate: closeDate ? (() => { const d = new Date(closeDate); return isNaN(d.getTime()) ? undefined : d; })() : undefined,
    invitePinHash,
    manufacturer: manufacturer ? String(manufacturer).trim() : undefined,
    manufacturerCountry: manufacturerCountry ? String(manufacturerCountry).trim() : undefined,
    labTestSupplier: labTestSupplier ? String(labTestSupplier).trim() : undefined,
    infoCards: infoCards ? JSON.stringify(infoCards) : undefined,
    currency: currency ?? "GBP",
    vendorShippingEnabled: vendorShippingEnabled != null ? Boolean(vendorShippingEnabled) : false,
    vendorShippingMessage: vendorShippingMessage ? String(vendorShippingMessage).trim() : undefined,
    vendorShippingAmount: vendorShippingAmount != null && vendorShippingAmount !== "" ? parseFloat(String(vendorShippingAmount)).toFixed(2) as any : undefined,
    paymentMessageEnabled: paymentMessageEnabled != null ? Boolean(paymentMessageEnabled) : false,
    paymentMessage: paymentMessage ? String(paymentMessage).trim() : undefined,
    paymentsEnabled: paymentsEnabled != null ? Boolean(paymentsEnabled) : true,
    memberLimit: parsedMemberLimit,
    minMembers: minMembers != null && minMembers !== "" ? parseInt(String(minMembers)) : undefined,
    maxKitsPerCustomer: maxKitsPerCustomer != null && maxKitsPerCustomer !== "" ? parseInt(String(maxKitsPerCustomer)) : undefined,
    maxKitsTotal: maxKitsTotal != null && maxKitsTotal !== "" ? parseInt(String(maxKitsTotal)) : undefined,
    minKitsPerPerson: minKitsPerPerson != null && minKitsPerPerson !== "" ? parseInt(String(minKitsPerPerson)) : undefined,
    hiddenFromList: true,
    shippingOptions: shippingOptions ? JSON.stringify(shippingOptions) : undefined,
    organiserId: username,
    approvalStatus: "pending_approval",
    organiserPayments: organiserPayments ? { ...organiserPayments, bankTransfer: parseBankTransfer(organiserPayments.bankTransfer) } : undefined,
    allowedCountries: Array.isArray(allowedCountries) ? allowedCountries : undefined,
    excludedCountries: Array.isArray(excludedCountries) ? excludedCountries : undefined,
    blockedAccounts: Array.isArray(blockedAccounts) ? blockedAccounts : undefined,
    adminFeeEnabled: adminFeeEnabled != null ? Boolean(adminFeeEnabled) : false,
    adminFeeType: adminFeeType === "percent" ? "percent" : "fixed",
    adminFeeAmount: adminFeeAmount != null && adminFeeAmount !== "" ? parseFloat(String(adminFeeAmount)).toFixed(2) as any : undefined,
    adminFeeLabel: adminFeeLabel ? String(adminFeeLabel).trim() : undefined,
    entryFeeEnabled: entryFeeEnabled != null ? Boolean(entryFeeEnabled) : false,
    entryFeeAmount: entryFeeAmount != null && entryFeeAmount !== "" ? parseFloat(String(entryFeeAmount)).toFixed(2) as any : undefined,
    entryFeeLabel: entryFeeLabel ? String(entryFeeLabel).trim() : undefined,
    allowHalfKits: allowHalfKits != null ? Boolean(allowHalfKits) : true,
    allowCredits: req.body.allowCredits ?? true,
    orderPageMessage: orderPageMessage ? String(orderPageMessage).trim() : undefined,
  }).returning();

  writeLog("change", "info", "organiser_gb_created", `Organiser @${username} created GB: ${gb.name}`, { gbId: id, username }).catch(() => {});

  res.status(201).json(formatGb(gb));
});

// PATCH /api/organiser/group-buys/:id/request-public — request public listing
router.patch("/organiser/group-buys/:id/request-public", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);

  const [existing] = await db
    .select({ id: groupBuysTable.id, approvalStatus: groupBuysTable.approvalStatus, organiserId: groupBuysTable.organiserId })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!existing) { res.status(404).json({ error: "Group buy not found" }); return; }

  if (existing.approvalStatus === "rejected") {
    res.status(403).json({ error: "This group buy was rejected by admin and cannot request public listing." });
    return;
  }
  if (existing.approvalStatus === "public_requested") {
    res.status(409).json({ error: "Public listing request already pending." });
    return;
  }

  const [updated] = await db
    .update(groupBuysTable)
    .set({ approvalStatus: "public_requested" })
    .where(eq(groupBuysTable.id, id))
    .returning();

  res.json(formatGb(updated));
});

// GET /api/organiser/group-buys/:id/rules — get GB organiser rules
router.get("/organiser/group-buys/:id/rules", requireOrganiser, async (req, res): Promise<void> => {
  const id = String(req.params["id"]);
  const [gb] = await db
    .select({ organiserRules: groupBuysTable.organiserRules })
    .from(groupBuysTable)
    .where(gbOwner(req, id));
  if (!gb) { res.status(404).json({ error: "Not found" }); return; }
  res.json({ rules: gb.organiserRules ?? [] });
});

// PATCH /api/organiser/group-buys/:id/rules — save GB organiser rules
router.patch("/organiser/group-buys/:id/rules", requireOrganiser, async (req, res): Promise<void> => {
  const id = String(req.params["id"]);
  const { rules } = req.body as { rules: unknown };
  if (!Array.isArray(rules)) { res.status(400).json({ error: "rules must be an array" }); return; }
  const [gb] = await db.select({ id: groupBuysTable.id }).from(groupBuysTable).where(gbOwner(req, id));
  if (!gb) { res.status(404).json({ error: "Not found" }); return; }
  const [updated] = await db
    .update(groupBuysTable)
    .set({ organiserRules: rules as { id: string; text: string; enabled: boolean; format: string }[] })
    .where(eq(groupBuysTable.id, id))
    .returning({ organiserRules: groupBuysTable.organiserRules });
  res.json({ rules: updated.organiserRules ?? [] });
});

// PATCH /api/organiser/group-buys/:id/qr-viewers — update QR viewer access list
// Body: { usernames: string[] }
router.patch("/organiser/group-buys/:id/qr-viewers", requireOrganiser, async (req, res): Promise<void> => {
  const id = String(req.params["id"]);
  const { usernames } = req.body as { usernames?: unknown };
  if (!Array.isArray(usernames)) {
    res.status(400).json({ error: "usernames must be an array" });
    return;
  }

  const [existing] = await db
    .select({ id: groupBuysTable.id })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!existing) { res.status(404).json({ error: "Group buy not found" }); return; }

  const cleaned = usernames
    .map((u: unknown) => String(u).trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);

  const [updated] = await db
    .update(groupBuysTable)
    .set({ qrViewerUsernames: cleaned.length > 0 ? cleaned : null } as Record<string, unknown>)
    .where(eq(groupBuysTable.id, id))
    .returning({ id: groupBuysTable.id, qrViewerUsernames: groupBuysTable.qrViewerUsernames });

  if (!updated) { res.status(404).json({ error: "Group buy not found" }); return; }
  res.json({ qrViewerUsernames: updated.qrViewerUsernames ?? [] });
});

// PATCH /api/organiser/group-buys/:id/leg-viewers — update leg viewer access list
// Body: { legViewerAccess: { username: string; legIds: string[] }[] }
router.patch("/organiser/group-buys/:id/leg-viewers", requireOrganiser, async (req, res): Promise<void> => {
  const id = String(req.params["id"]);
  const { legViewerAccess } = req.body as { legViewerAccess?: unknown };
  if (!Array.isArray(legViewerAccess)) {
    res.status(400).json({ error: "legViewerAccess must be an array" });
    return;
  }

  const [existing] = await db
    .select({ id: groupBuysTable.id })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!existing) { res.status(404).json({ error: "Group buy not found" }); return; }

  const cleaned = (legViewerAccess as { username?: unknown; legIds?: unknown }[])
    .filter(e => typeof e.username === "string" && Array.isArray(e.legIds))
    .map(e => ({
      username: String(e.username).trim().toLowerCase().replace(/^@/, ""),
      legIds: (e.legIds as unknown[]).map(String).filter(Boolean),
    }))
    .filter(e => e.username && e.legIds.length > 0);

  const [updated] = await db
    .update(groupBuysTable)
    .set({ legViewerAccess: cleaned.length > 0 ? cleaned : null } as Record<string, unknown>)
    .where(eq(groupBuysTable.id, id))
    .returning({ id: groupBuysTable.id, legViewerAccess: groupBuysTable.legViewerAccess });

  if (!updated) { res.status(404).json({ error: "Group buy not found" }); return; }
  res.json({ legViewerAccess: updated.legViewerAccess ?? [] });
});

// GET /api/organiser/group-buys/:id/entry-fee-payments — list entry fee payments for own GB
router.get("/organiser/group-buys/:id/entry-fee-payments", requireOrganiser, async (req, res): Promise<void> => {
  const id = String(req.params["id"]);
  const [gb] = await db.select({ id: groupBuysTable.id }).from(groupBuysTable).where(gbOwner(req, id));
  if (!gb) { res.status(404).json({ error: "Not found" }); return; }

  const rows = await db
    .select()
    .from(gbEntryFeePaymentsTable)
    .where(eq(gbEntryFeePaymentsTable.groupBuyId, id))
    .orderBy(desc(gbEntryFeePaymentsTable.createdAt));
  res.json(rows.map(r => ({
    ...r,
    amount: parseFloat(r.amount as unknown as string),
    randomizedAmount: r.randomizedAmount != null ? parseFloat(r.randomizedAmount as unknown as string) : null,
    amountUsd: r.amountUsd != null ? parseFloat(r.amountUsd as unknown as string) : null,
    paymentCryptoRate: r.paymentCryptoRate != null ? parseFloat(r.paymentCryptoRate as unknown as string) : null,
  })));
});

// PATCH /api/organiser/group-buys/:id/entry-fee-payments/:paymentId/status — confirm/reject an entry fee payment for own GB
router.patch("/organiser/group-buys/:id/entry-fee-payments/:paymentId/status", requireOrganiser, async (req, res): Promise<void> => {
  const id = String(req.params["id"]);
  const paymentId = String(req.params["paymentId"]);
  const { status, rejectionReason } = req.body ?? {};
  const valid = ["confirmed", "rejected", "pending", "submitted"];
  if (!valid.includes(status)) { res.status(400).json({ error: "Invalid status" }); return; }

  const [gb] = await db.select({ id: groupBuysTable.id }).from(groupBuysTable).where(gbOwner(req, id));
  if (!gb) { res.status(404).json({ error: "Not found" }); return; }

  const [payment] = await db
    .select()
    .from(gbEntryFeePaymentsTable)
    .where(and(eq(gbEntryFeePaymentsTable.id, paymentId), eq(gbEntryFeePaymentsTable.groupBuyId, id)));
  if (!payment) { res.status(404).json({ error: "Entry fee payment not found" }); return; }

  const organiserUsername = req.organiser!.telegramUsername;
  let updated: typeof payment | null = payment;
  if (status === "confirmed") {
    updated = await confirmEntryFeePayment(paymentId, organiserUsername);
    if (!updated) { res.status(500).json({ error: "Failed to confirm payment" }); return; }
  } else if (status === "rejected") {
    updated = await rejectEntryFeePayment(paymentId, typeof rejectionReason === "string" ? rejectionReason.slice(0, 500) : null);
  } else {
    [updated] = await db.update(gbEntryFeePaymentsTable).set({ status }).where(eq(gbEntryFeePaymentsTable.id, paymentId)).returning();
  }

  writeLog("change", "info", "organiser_entry_fee_status",
    `Organiser @${organiserUsername} set entry fee payment ${paymentId} → ${status}`,
    { paymentId, groupBuyId: id, accountId: payment.accountId, status, organiser: organiserUsername },
  ).catch(() => {});

  const u = updated as typeof payment;
  res.json({
    ...u,
    amount: parseFloat(u.amount as unknown as string),
    randomizedAmount: u.randomizedAmount != null ? parseFloat(u.randomizedAmount as unknown as string) : null,
    amountUsd: u.amountUsd != null ? parseFloat(u.amountUsd as unknown as string) : null,
  });
});

// GET /api/organiser/group-buys/:id — get own GB
router.get("/organiser/group-buys/:id", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);

  const [gb] = await db
    .select()
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!gb) {
    res.status(404).json({ error: "Group buy not found" });
    return;
  }

  res.json(formatGb(gb));
});

// POST /api/organiser/group-buys/:id/clone — clone a GB (selective section copy)
router.post("/organiser/group-buys/:id/clone", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const sourceId = String(req.params["id"]);

  const sections: string[] = Array.isArray(req.body?.sections)
    ? req.body.sections.filter((s: unknown) => typeof s === "string")
    : ["settings", "products", "shipping", "payments", "access", "rules"];

  // Fetch source GB (must belong to this organiser)
  const [source] = await db.select().from(groupBuysTable).where(gbOwner(req, sourceId));
  if (!source) {
    res.status(404).json({ error: "Group buy not found" });
    return;
  }

  const newId = await uniqueGroupBuyId();

  // Always-present base fields
  const values: Record<string, unknown> = {
    id: newId,
    name: `Copy of ${source.name}`,
    status: "draft",
    hiddenFromList: true,
    approvalStatus: "pending_approval",
    organiserId: username,
  };

  if (sections.includes("settings")) {
    Object.assign(values, {
      description: source.description ?? undefined,
      closeDate: source.closeDate ?? undefined,
      manufacturer: source.manufacturer ?? undefined,
      manufacturerCountry: source.manufacturerCountry ?? undefined,
      infoCards: source.infoCards ?? undefined,
      currency: source.currency ?? "GBP",
      labTestSupplier: source.labTestSupplier ?? undefined,
      memberLimit: source.memberLimit ?? undefined,
      minMembers: source.minMembers ?? undefined,
      maxKitsPerCustomer: source.maxKitsPerCustomer ?? undefined,
      maxKitsTotal: source.maxKitsTotal ?? undefined,
      minKitsPerPerson: source.minKitsPerPerson ?? undefined,
      orderPageMessage: source.orderPageMessage ?? undefined,
      allowHalfKits: source.allowHalfKits ?? true,
      allowCredits: source.allowCredits ?? true,
      allowHalfKitsEnabled: (source as Record<string, unknown>).allowHalfKitsEnabled ?? undefined,
      allowEditOrderWhenClosed: source.allowEditOrderWhenClosed ?? undefined,
      allowEditAddressWhenClosed: source.allowEditAddressWhenClosed ?? undefined,
      allowDeleteOrderWhenClosed: source.allowDeleteOrderWhenClosed ?? undefined,
    });
  }

  if (sections.includes("shipping")) {
    Object.assign(values, {
      shippingOptions: source.shippingOptions ?? undefined,
      vendorShippingEnabled: source.vendorShippingEnabled ?? false,
      vendorShippingMessage: source.vendorShippingMessage ?? undefined,
      vendorShippingAmount: source.vendorShippingAmount ?? undefined,
    });
  }

  if (sections.includes("payments")) {
    Object.assign(values, {
      paymentsEnabled: source.paymentsEnabled ?? true,
      paymentMessageEnabled: source.paymentMessageEnabled ?? false,
      paymentMessage: source.paymentMessage ?? undefined,
      organiserPayments: source.organiserPayments ?? undefined,
      adminFeeEnabled: source.adminFeeEnabled ?? false,
      adminFeeType: source.adminFeeType ?? "fixed",
      adminFeeAmount: source.adminFeeAmount ?? undefined,
      adminFeeLabel: source.adminFeeLabel ?? undefined,
      entryFeeEnabled: source.entryFeeEnabled ?? false,
      entryFeeAmount: source.entryFeeAmount ?? undefined,
      entryFeeLabel: source.entryFeeLabel ?? undefined,
    });
  }

  if (sections.includes("access")) {
    Object.assign(values, {
      allowedCountries: source.allowedCountries ?? undefined,
      excludedCountries: source.excludedCountries ?? undefined,
      blockedAccounts: source.blockedAccounts ?? undefined,
      // Invite PIN is intentionally NOT cloned (security — organiser must set a new one)
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [newGb] = await db.insert(groupBuysTable).values(values as any).returning();

  // Clone products (group_buy_products links) if requested
  if (sections.includes("products")) {
    const sourceProducts = await db
      .select()
      .from(groupBuyProductsTable)
      .where(eq(groupBuyProductsTable.groupBuyId, sourceId));

    if (sourceProducts.length > 0) {
      await db.insert(groupBuyProductsTable).values(
        sourceProducts.map(p => ({
          id: randomUUID().slice(0, 12),
          groupBuyId: newId,
          productId: p.productId,
          priceOverride: p.priceOverride ?? undefined,
          active: p.active,
          sortOrder: p.sortOrder ?? undefined,
          maxPerCustomer: p.maxPerCustomer ?? undefined,
          feePerKit: p.feePerKit ?? undefined,
          chargeFullFeeOnHalfKit: p.chargeFullFeeOnHalfKit,
        })),
      );
    }
  }

  // Clone organiser rules if requested
  if (sections.includes("rules") && source.organiserRules && Array.isArray(source.organiserRules) && source.organiserRules.length > 0) {
    await db
      .update(groupBuysTable)
      .set({ organiserRules: source.organiserRules })
      .where(eq(groupBuysTable.id, newId));
  }

  writeLog("change", "info", "organiser_gb_cloned",
    `Organiser @${username} cloned GB "${source.name}" → "${newGb.name}"`,
    { sourceId, newId, sections, username },
  ).catch(() => {});

  res.status(201).json(formatGb(newGb));
});

// PATCH /api/organiser/group-buys/:id — update own GB
router.patch("/organiser/group-buys/:id", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);
  if (req.body && Object.prototype.hasOwnProperty.call(req.body, "cryptoRefundsEnabled")) {
    res.status(403).json({ code: "admin_only_setting", error: "admin_only_setting" });
    return;
  }

  const [existing] = await db
    .select({ id: groupBuysTable.id, approvalStatus: groupBuysTable.approvalStatus })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!existing) {
    res.status(404).json({ error: "Group buy not found" });
    return;
  }

  const {
    name, description, status, closeDate, invitePin, hiddenFromList,
    manufacturer, manufacturerCountry, infoCards, currency,
    labTestSupplier, vendorShippingEnabled, vendorShippingMessage,
    vendorShippingAmount, vendorShippingKits,
    paymentMessageEnabled, paymentMessage, paymentsEnabled,
    memberLimit, minMembers, maxKitsPerCustomer, maxKitsTotal, minKitsPerPerson,
    shippingOptions, organiserPayments,
    allowedCountries, excludedCountries, blockedAccounts,
    adminFeeEnabled, adminFeeType, adminFeeAmount, adminFeeLabel, adminFeeCountries,
    entryFeeEnabled, entryFeeAmount, entryFeeLabel,
    sharedShippingCountries,
    allowHalfKits, qrUploadInpostEnabled, qrUploadRoyalMailEnabled, qrUploadMessage,
    orderPageMessage, countryLegsEnabled, qrViewerUsernames, testOrderPin,
    allowEditOrderWhenClosed, allowEditAddressWhenClosed, allowDeleteOrderWhenClosed,
    telegramImageUrl,
  } = req.body;

  // Organisers can change status only within: draft, active, closed (not archived by self — admin can archive)
  const ALLOWED_STATUSES = ["draft", "active", "closed"];
  if (status !== undefined && !ALLOWED_STATUSES.includes(status)) {
    res.status(400).json({ error: `status must be one of: ${ALLOWED_STATUSES.join(", ")}` });
    return;
  }

  // APPROVAL GATE: organisers cannot set status "active" unless admin has approved the GB
  const isAdminApproved = existing.approvalStatus === "approved" || existing.approvalStatus === "public_requested";
  if (status === "active" && !isAdminApproved) {
    const msg = existing.approvalStatus === "pending_approval"
      ? "Your group buy is pending admin approval before it can be made active."
      : existing.approvalStatus === "rejected"
        ? "Your group buy was rejected by admin and cannot be made active."
        : "Your group buy must be approved by admin before it can be made active.";
    res.status(403).json({ error: msg, approvalStatus: existing.approvalStatus });
    return;
  }

  if (shippingOptions !== undefined && shippingOptions !== null) {
    const err = validateShippingOptions(shippingOptions);
    if (err) { res.status(400).json({ error: err }); return; }
  }

  // VISIBILITY GATE: organisers may hide a GB (Hidden / Preview) at any time, but may only
  // un-hide it (allow it into public lists) once an admin has approved it. Public listing also
  // requires status='active' — but un-hiding is gated here too so an organiser can never surface
  // an unapproved GB by combining public_requested + active + un-hide.
  if (hiddenFromList !== undefined && !Boolean(hiddenFromList) && !req.organiser!.isAdmin && existing.approvalStatus !== "approved") {
    res.status(403).json({
      error: "This group buy stays in Hidden / Preview until an admin approves it. You can still share the preview link to let people view and join it.",
      approvalStatus: existing.approvalStatus,
    });
    return;
  }

  const updates: Partial<Omit<GroupBuy, "id" | "createdAt" | "updatedAt">> = {};

  if (name !== undefined) updates.name = String(name).trim();
  if (description !== undefined) updates.description = description ? String(description).trim() : null;
  if (status !== undefined) updates.status = status;
  if (hiddenFromList !== undefined) updates.hiddenFromList = Boolean(hiddenFromList);
  if (closeDate !== undefined) updates.closeDate = closeDate ? new Date(closeDate) : null;
  if (manufacturer !== undefined) updates.manufacturer = manufacturer ? String(manufacturer).trim() : null;
  if (manufacturerCountry !== undefined) updates.manufacturerCountry = manufacturerCountry ? String(manufacturerCountry).trim() : null;
  if (infoCards !== undefined) updates.infoCards = infoCards ? JSON.stringify(infoCards) : null;
  if (currency !== undefined) updates.currency = String(currency).trim();
  if (labTestSupplier !== undefined) updates.labTestSupplier = labTestSupplier ? String(labTestSupplier).trim() : null;
  if (vendorShippingEnabled !== undefined) updates.vendorShippingEnabled = Boolean(vendorShippingEnabled);
  if (vendorShippingMessage !== undefined) updates.vendorShippingMessage = vendorShippingMessage ? String(vendorShippingMessage).trim() : null;
  if (vendorShippingAmount !== undefined) {
    (updates as Record<string, unknown>)["vendorShippingAmount"] = vendorShippingAmount != null && vendorShippingAmount !== "" ? parseFloat(String(vendorShippingAmount)).toFixed(2) : null;
  }
  if (vendorShippingKits !== undefined) {
    (updates as Record<string, unknown>)["vendorShippingKits"] = vendorShippingKits != null && vendorShippingKits !== "" ? parseInt(String(vendorShippingKits)) : null;
  }
  if (paymentMessageEnabled !== undefined) updates.paymentMessageEnabled = Boolean(paymentMessageEnabled);
  if (paymentMessage !== undefined) updates.paymentMessage = paymentMessage ? String(paymentMessage).trim() : null;
  if (paymentsEnabled !== undefined) updates.paymentsEnabled = Boolean(paymentsEnabled);
  if (memberLimit !== undefined) {
    const ml = memberLimit != null && memberLimit !== "" ? parseInt(String(memberLimit)) : null;
    if (ml !== null && (isNaN(ml) || ml < 1)) { res.status(400).json({ error: "memberLimit must be a positive integer" }); return; }
    updates.memberLimit = ml;
  }
  if (minMembers !== undefined) {
    updates.minMembers = minMembers != null && minMembers !== "" ? parseInt(String(minMembers)) : null;
  }
  if (maxKitsPerCustomer !== undefined) {
    updates.maxKitsPerCustomer = maxKitsPerCustomer != null && maxKitsPerCustomer !== "" ? parseInt(String(maxKitsPerCustomer)) : null;
  }
  if (maxKitsTotal !== undefined) {
    updates.maxKitsTotal = maxKitsTotal != null && maxKitsTotal !== "" ? parseInt(String(maxKitsTotal)) : null;
  }
  if (minKitsPerPerson !== undefined) {
    (updates as Record<string, unknown>)["minKitsPerPerson"] = minKitsPerPerson != null && minKitsPerPerson !== "" ? parseInt(String(minKitsPerPerson)) : null;
  }
  if (shippingOptions !== undefined) {
    updates.shippingOptions = shippingOptions ? JSON.stringify(shippingOptions) : null;
  }
  if (organiserPayments !== undefined) {
    try {
      if (organiserPayments) organiserPayments.bankTransfer = parseBankTransfer(organiserPayments.bankTransfer);
    } catch (error) { res.status(400).json({ error: (error as Error).message }); return; }
    (updates as Record<string, unknown>)["organiserPayments"] = organiserPayments ?? null;
  }
  if (allowedCountries !== undefined) {
    (updates as Record<string, unknown>)["allowedCountries"] = Array.isArray(allowedCountries) ? allowedCountries : null;
  }
  if (excludedCountries !== undefined) {
    (updates as Record<string, unknown>)["excludedCountries"] = Array.isArray(excludedCountries) ? excludedCountries : null;
  }
  if (blockedAccounts !== undefined) {
    (updates as Record<string, unknown>)["blockedAccounts"] = Array.isArray(blockedAccounts) ? blockedAccounts : null;
  }
  if (adminFeeEnabled !== undefined) updates.adminFeeEnabled = Boolean(adminFeeEnabled);
  if (adminFeeType !== undefined) updates.adminFeeType = adminFeeType === "percent" ? "percent" : "fixed";
  if (adminFeeAmount !== undefined) {
    (updates as Record<string, unknown>)["adminFeeAmount"] = adminFeeAmount != null && adminFeeAmount !== "" ? parseFloat(String(adminFeeAmount)).toFixed(2) : null;
  }
  if (adminFeeLabel !== undefined) updates.adminFeeLabel = adminFeeLabel ? String(adminFeeLabel).trim() : null;
  if (adminFeeCountries !== undefined) {
    (updates as Record<string, unknown>)["adminFeeCountries"] = Array.isArray(adminFeeCountries) ? JSON.stringify(adminFeeCountries) : null;
  }
  if (entryFeeEnabled !== undefined) updates.entryFeeEnabled = Boolean(entryFeeEnabled);
  if (entryFeeAmount !== undefined) {
    (updates as Record<string, unknown>)["entryFeeAmount"] = entryFeeAmount != null && entryFeeAmount !== "" ? parseFloat(String(entryFeeAmount)).toFixed(2) : null;
  }
  if (entryFeeLabel !== undefined) updates.entryFeeLabel = entryFeeLabel ? String(entryFeeLabel).trim() : null;
  if (sharedShippingCountries !== undefined) {
    (updates as Record<string, unknown>)["sharedShippingCountries"] = Array.isArray(sharedShippingCountries) ? JSON.stringify(sharedShippingCountries) : null;
  }
  if (allowHalfKits !== undefined) updates.allowHalfKits = Boolean(allowHalfKits);
  if (!validAllowCreditsSetting(req.body.allowCredits)) {
    res.status(400).json({ error: "allowCredits must be a boolean" });
    return;
  }
  if (req.body.allowCredits !== undefined) updates.allowCredits = req.body.allowCredits;
  if (allowEditOrderWhenClosed !== undefined) updates.allowEditOrderWhenClosed = Boolean(allowEditOrderWhenClosed);
  if (allowEditAddressWhenClosed !== undefined) updates.allowEditAddressWhenClosed = Boolean(allowEditAddressWhenClosed);
  if (allowDeleteOrderWhenClosed !== undefined) updates.allowDeleteOrderWhenClosed = Boolean(allowDeleteOrderWhenClosed);
  if (qrUploadInpostEnabled !== undefined) updates.qrUploadInpostEnabled = Boolean(qrUploadInpostEnabled);
  if (qrUploadRoyalMailEnabled !== undefined) updates.qrUploadRoyalMailEnabled = Boolean(qrUploadRoyalMailEnabled);
  if (qrUploadMessage !== undefined) updates.qrUploadMessage = qrUploadMessage ? String(qrUploadMessage).trim() : null;
  if (orderPageMessage !== undefined) updates.orderPageMessage = orderPageMessage ? String(orderPageMessage).trim() : null;
  if (countryLegsEnabled !== undefined) updates.countryLegsEnabled = Boolean(countryLegsEnabled);
  if (qrViewerUsernames !== undefined) {
    (updates as Record<string, unknown>)["qrViewerUsernames"] = Array.isArray(qrViewerUsernames)
      ? qrViewerUsernames.map((u: unknown) => String(u).trim().toLowerCase()).filter(Boolean)
      : null;
  }
  if (invitePin !== undefined) {
    if (invitePin === null || invitePin === "") {
      updates.invitePinHash = null;
    } else {
      const pinStr = String(invitePin).trim();
      if (!/^\d{4}$/.test(pinStr)) { res.status(400).json({ error: "invitePin must be exactly 4 numeric digits" }); return; }
      updates.invitePinHash = await bcrypt.hash(pinStr, BCRYPT_ROUNDS);
    }
  }

  if (testOrderPin !== undefined) {
    if (testOrderPin === null || testOrderPin === "") {
      (updates as Record<string, unknown>)["testOrderPin"] = null;
    } else {
      const pinStr = String(testOrderPin).trim();
      if (!/^\d{4}$/.test(pinStr)) { res.status(400).json({ error: "testOrderPin must be exactly 4 numeric digits" }); return; }
      (updates as Record<string, unknown>)["testOrderPin"] = pinStr;
    }
  }
  if (telegramImageUrl !== undefined) {
    (updates as Record<string, unknown>)["telegramImageUrl"] = telegramImageUrl ? String(telegramImageUrl).trim() : null;
  }

  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: "No fields to update" });
    return;
  }

  const [updated] = await db
    .update(groupBuysTable)
    .set(updates)
    .where(eq(groupBuysTable.id, id))
    .returning();

  writeLog("change", "info", "organiser_gb_updated",
    `Organiser @${username} updated GB "${updated.name ?? id}" settings`,
    { gbId: id, gbName: updated.name, username, changedFields: Object.keys(updates) },
  ).catch(() => {});

  res.json(formatGb(updated));
});

// POST /api/organiser/group-buys/:id/backfill-admin-fee
// Applies the GB's current admin fee to all existing orders that don't have it yet.
router.post("/organiser/group-buys/:id/backfill-admin-fee", requireOrganiser, async (req, res): Promise<void> => {
  const id = String(req.params["id"]);

  const [gb] = await db
    .select({
      id: groupBuysTable.id,
      adminFeeEnabled: groupBuysTable.adminFeeEnabled,
      adminFeeType: groupBuysTable.adminFeeType,
      adminFeeAmount: groupBuysTable.adminFeeAmount,
      adminFeeLabel: groupBuysTable.adminFeeLabel,
      adminFeeCountries: groupBuysTable.adminFeeCountries,
    })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }
  const countryOverrides = parseGroupBuyAdminFeeCountries(gb.adminFeeCountries);
  const hasEnabledBaseFee = gb.adminFeeEnabled && Number(gb.adminFeeAmount) > 0;
  const hasEnabledCountryFee = countryOverrides.some(entry => entry.amount > 0);
  if (!hasEnabledBaseFee && !hasEnabledCountryFee) {
    res.status(400).json({ error: "Admin fee is not enabled or no positive fee is configured" });
    return;
  }

  const eligibleOrders = await db
    .select({
      id: ordersTable.id,
      shippingCountry: ordersTable.shippingCountry,
      accountCountry: accountsTable.country,
      productSubtotal: ordersTable.productSubtotal,
    })
    .from(ordersTable)
    .leftJoin(
      accountsTable,
      sql`lower(ltrim(${accountsTable.telegramUsername}, '@')) = lower(ltrim(${ordersTable.telegramUsername}, '@'))`,
    )
    .where(and(
      eq(ordersTable.groupBuyId, id),
      isNull(ordersTable.deletedAt),
      sql`COALESCE(${ordersTable.adminFee}, 0) = 0`,
      sql`${ordersTable.directShippingRequested} IS NOT TRUE`,
    ));

  let updated = 0;
  await withRefundMutationGuard(db, eligibleOrders.map(order => order.id), async tx => {
  for (const order of eligibleOrders) {
    const resolved = resolveGroupBuyAdminFee({
      enabled: gb.adminFeeEnabled,
      feeType: gb.adminFeeType,
      baseAmount: gb.adminFeeAmount,
      label: gb.adminFeeLabel,
      countryOverrides: gb.adminFeeCountries,
      shippingCountry: order.shippingCountry,
      fallbackCountry: order.accountCountry,
      productSubtotal: Number(order.productSubtotal) || 0,
    });
    if (resolved.amount <= 0) continue;
    const changed = await tx
      .update(ordersTable)
      .set({
        adminFee: resolved.amount.toFixed(2),
        adminFeeLabel: resolved.label,
        grandTotal: sql`${ordersTable.grandTotal} + ${resolved.amount}`,
      })
      .where(refundMutableOrderWhere(and(
        eq(ordersTable.id, order.id),
        sql`COALESCE(${ordersTable.adminFee}, 0) = 0`,
      )))
      .returning({ id: ordersTable.id });
    updated += changed.length;
  }
  });
  res.json({ ok: true, updated });
});

// PATCH /api/organiser/group-buys/:id/payments — update GB-level payment methods
router.patch("/organiser/group-buys/:id/payments", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);
  const { usdtWallet, revolutHandle, paypalHandle, bankTransfer, cryptoCurrency, cryptoNetwork, cryptoWalletAddress, cryptoOptions, anonPayEnabled, anonPayWallet, anonPayTicker, anonPayNetwork } = req.body;

  const [existing] = await db
    .select({ id: groupBuysTable.id, organiserPayments: groupBuysTable.organiserPayments })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!existing) { res.status(404).json({ error: "Group buy not found" }); return; }

  let bank;
  try { bank = parseBankTransfer(bankTransfer === undefined ? existing.organiserPayments?.bankTransfer : bankTransfer); }
  catch (error) { res.status(400).json({ error: (error as Error).message }); return; }

  // Validate and normalise cryptoOptions array
  const normalizedCryptoOptions: Array<{ currency: string; network: string; walletAddress: string }> | undefined =
    Array.isArray(cryptoOptions)
      ? cryptoOptions
          .filter((o: unknown) => o && typeof o === "object")
          .map((o: { currency?: string; network?: string; walletAddress?: string }) => ({
            currency: String(o.currency ?? "").trim(),
            network: String(o.network ?? "").trim(),
            walletAddress: String(o.walletAddress ?? "").trim(),
          }))
          .filter(o => o.currency && o.network && o.walletAddress)
      : undefined;

  // Derive legacy single-crypto fields from first entry for backward compat
  const firstCrypto = normalizedCryptoOptions?.[0];

  const payments = {
    bankTransfer: bank,
    usdtWallet: usdtWallet ? String(usdtWallet).trim() : undefined,
    revolutHandle: revolutHandle ? String(revolutHandle).trim() : undefined,
    paypalHandle: paypalHandle ? String(paypalHandle).trim() : undefined,
    cryptoCurrency: firstCrypto?.currency ?? (cryptoCurrency ? String(cryptoCurrency).trim() : undefined),
    cryptoNetwork: firstCrypto?.network ?? (cryptoNetwork ? String(cryptoNetwork).trim() : undefined),
    cryptoWalletAddress: firstCrypto?.walletAddress ?? (cryptoWalletAddress ? String(cryptoWalletAddress).trim() : undefined),
    cryptoOptions: normalizedCryptoOptions,
    anonPayEnabled: typeof anonPayEnabled === "boolean" ? anonPayEnabled : undefined,
    anonPayWallet: anonPayWallet != null ? (String(anonPayWallet).trim() || undefined) : undefined,
    anonPayTicker: anonPayTicker != null ? (String(anonPayTicker).trim() || undefined) : undefined,
    anonPayNetwork: anonPayNetwork != null ? (String(anonPayNetwork).trim() || undefined) : undefined,
  };

  await db
    .update(groupBuysTable)
    .set({ organiserPayments: payments })
    .where(eq(groupBuysTable.id, id));

  res.json({ ok: true, organiserPayments: payments });
});

// DELETE /api/organiser/group-buys/:id — soft-delete own GB (→ archived)
router.delete("/organiser/group-buys/:id", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);

  const [existing] = await db
    .select({ id: groupBuysTable.id })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!existing) { res.status(404).json({ error: "Group buy not found" }); return; }

  await db.update(groupBuysTable).set({ status: "archived" }).where(eq(groupBuysTable.id, id));
  res.json({ ok: true, id });
});

// ─── Product Routes ────────────────────────────────────────────────────────────

// GET /api/organiser/group-buys/:id/products — list products for own GB
router.get("/organiser/group-buys/:id/products", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);

  const [gb] = await db
    .select({ id: groupBuysTable.id })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const rows = await db
    .select({
      gbpId: groupBuyProductsTable.id,
      groupBuyId: groupBuyProductsTable.groupBuyId,
      productId: groupBuyProductsTable.productId,
      priceOverride: groupBuyProductsTable.priceOverride,
      labReportId: groupBuyProductsTable.labReportId,
      active: groupBuyProductsTable.active,
      sortOrder: groupBuyProductsTable.sortOrder,
      maxPerCustomer: groupBuyProductsTable.maxPerCustomer,
      feePerKit: groupBuyProductsTable.feePerKit,
      chargeFullFeeOnHalfKit: groupBuyProductsTable.chargeFullFeeOnHalfKit,
      name: productsTable.name,
      vendor: productsTable.vendor,
      price: productsTable.price,
      category: productsTable.category,
      mgSize: productsTable.mgSize,
      stock: sql<string | null>`CASE WHEN ${groupBuyProductsTable.stockOverrideUnlimited} THEN NULL ELSE COALESCE(${groupBuyProductsTable.stockOverride}, ${productsTable.stock}::numeric) END`,
      halfKitEnabled: productsTable.halfKitEnabled,
    })
    .from(groupBuyProductsTable)
    .innerJoin(productsTable, eq(groupBuyProductsTable.productId, productsTable.id))
    .where(eq(groupBuyProductsTable.groupBuyId, id))
    .orderBy(asc(groupBuyProductsTable.sortOrder));

  // Units sold per product within THIS group buy (cancelled/draft orders excluded),
  // so organisers can see "x/stock sold" and know when to raise stock.
  const soldRows = await db.execute(sql`
    SELECT oli.product_id AS product_id, COALESCE(SUM(oli.quantity::numeric), 0) AS sold
    FROM   order_line_items oli
    JOIN   orders o ON o.id = oli.order_id
    WHERE  o.group_buy_id = ${id}
      AND  o.status NOT IN ('Cancelled', 'Draft')
      AND  oli.product_id IS NOT NULL
    GROUP  BY oli.product_id
  `);
  const soldByProduct = new Map<string, number>(
    (soldRows.rows as Array<{ product_id: string; sold: string }>)
      .map(r => [String(r.product_id), parseFloat(String(r.sold)) || 0])
  );

  res.json(rows.map(r => ({
    ...r,
    id: r.productId,
    price: parseFloat(String(r.price)),
    priceOverride: r.priceOverride != null ? parseFloat(String(r.priceOverride)) : null,
    feePerKit: r.feePerKit != null ? parseFloat(String(r.feePerKit)) : null,
    stock: r.stock == null ? null : Number(r.stock),
    sold: soldByProduct.get(r.productId) ?? 0,
  })));
});

// POST /api/organiser/group-buys/:id/products — add a product manually
router.post("/organiser/group-buys/:id/products", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);
  const { name, price, category, stock, priceOverride, feePerKit: bodyFeePerKit, mgSize, vendor } = req.body;
  if (!vendor || !String(vendor).trim()) { res.status(400).json({ error: "vendor is required" }); return; }

  const [gb] = await db
    .select({ id: groupBuysTable.id })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  // Vendor restriction check
  const [orgAccount] = await db
    .select({ organiserAllowedVendors: accountsTable.organiserAllowedVendors })
    .from(accountsTable)
    .where(eq(accountsTable.telegramUsername, username));
  const allowedVendors = orgAccount?.organiserAllowedVendors ?? null;
  if (allowedVendors !== null) {
    const vendorName = String(vendor).trim();
    if (!allowedVendors.map(v => v.toLowerCase()).includes(vendorName.toLowerCase())) {
      res.status(403).json({ error: `Vendor "${vendorName}" is not in your allowed vendor list. Allowed: ${allowedVendors.length ? allowedVendors.join(", ") : "(none)"}` });
      return;
    }
  }

  if (!name || !String(name).trim()) { res.status(400).json({ error: "name is required" }); return; }
  const p = parseFloat(String(price));
  if (isNaN(p) || p < 0) { res.status(400).json({ error: "price must be a non-negative number" }); return; }

  const productId = `prod-${randomUUID().split("-")[0]}`;

  const stockCap = stock == null ? null : stockQuantity(stock);
  const result = await db.transaction(async (tx) => {
    const [product] = await tx.insert(productsTable).values({
      id: productId,
      name: String(name).trim(),
      vendor: String(vendor).trim(),
      price: p.toFixed(2),
      active: true,
      category: category ? String(category).trim() : null,
      sourceGroupBuyId: id,
      organiserId: username,
      mgSize: mgSize ? String(mgSize).trim() : null,
      stock: null,
    }).returning();

    await tx.insert(groupBuyProductsTable).values({
      id: randomUUID(),
      groupBuyId: id,
      productId,
      active: true,
      stockOverride: stockCap == null ? null : String(stockCap),
      stockOverrideUnlimited: stockCap === null,
      priceOverride: priceOverride != null ? String(parseFloat(String(priceOverride)).toFixed(2)) : undefined,
      feePerKit: bodyFeePerKit != null && bodyFeePerKit !== "" ? String(parseFloat(String(bodyFeePerKit)).toFixed(2)) : undefined,
    });

    return product;
  });

  res.status(201).json({
    id: result.id,
    name: result.name,
    vendor: result.vendor,
    price: parseFloat(String(result.price)),
    active: result.active,
    category: result.category ?? null,
    stock: stockCap,
    sourceGroupBuyId: result.sourceGroupBuyId,
    organiserId: result.organiserId,
  });
});

// PATCH /api/organiser/group-buys/:id/products/:productId — update product or GB-link fields
router.post("/organiser/group-buys/:id/products/kit-fees", requireOrganiser, async (req, res): Promise<void> => {
  try {
    const id = String(req.params.id);
    const ids = stockSelection(req.body.productIds);
    const { feePerKit: fee, chargeFullFeeOnHalfKit } = parseKitFeeSettings(req.body);
    const products = await db.transaction(async tx => {
      await lockGroupStock(tx, id);
      const [group] = await tx.select({ id: groupBuysTable.id }).from(groupBuysTable)
        .where(gbOwner(req, id)).for("share");
      if (!group) throw new GroupStockError("Group buy not found.", 404);
      return updateGroupKitFees(tx, id, ids, fee, chargeFullFeeOnHalfKit);
    });
    writeLog("change", "info", "organiser_group_kit_fees_updated",
      `Set fee per kit for ${products.length} products in GB ${id}`,
      { gbId: id, username: req.organiser!.telegramUsername, feePerKit: fee, chargeFullFeeOnHalfKit, productIds: products.map(p => p.id) }).catch(() => {});
    res.json({ products, updatedCount: products.length });
  } catch (error) {
    if (error instanceof GroupStockError) { res.status(error.status).json({ error: error.message }); return; }
    throw error;
  }
});

router.post("/organiser/group-buys/:id/products/stock", requireOrganiser, async (req, res): Promise<void> => {
  const id = String(req.params.id);
  const ids = stockSelection(req.body.productIds);
  const mode = req.body.mode;
  if (!["set", "increase", "decrease"].includes(mode)) throw new GroupStockError("Choose set, increase or decrease.");
  const quantity = stockQuantity(req.body.quantity);
  const products = await db.transaction(async tx => {
    await lockGroupStock(tx, id);
    const [group] = await tx.select({ id: groupBuysTable.id }).from(groupBuysTable)
      .where(gbOwner(req, id)).for("share");
    if (!group) throw new GroupStockError("Group buy not found.", 404);
    return updateGroupStock(tx, id, ids, mode as StockMode, quantity);
  });
  writeLog("change", "info", "organiser_group_stock_updated",
    `Organiser updated stock for ${products.length} products in GB ${id}`,
    { gbId: id, username: req.organiser!.telegramUsername, mode, quantity, productIds: products.map(p => p.id) }).catch(() => {});
  res.json({ products, updatedCount: products.length });
});

router.patch("/organiser/group-buys/:id/products/:productId", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]); const productId = String(req.params["productId"]);

  const changedFields = await db.transaction(async tx => {
  await lockGroupStock(tx, id);
  // Verify GB belongs to this organiser
  const [gb] = await tx
    .select({ id: groupBuysTable.id })
    .from(groupBuysTable)
    .where(gbOwner(req, id)).for("share");

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }
  const [link] = await tx.select({ id: groupBuyProductsTable.id }).from(groupBuyProductsTable)
    .where(and(eq(groupBuyProductsTable.groupBuyId, id), eq(groupBuyProductsTable.productId, productId)));
  if (!link) throw new GroupStockError("Product is not part of this group buy.", 404);
  const report = await validateGroupProductLabReport(req.body.labReportId, tx);
  if (!report.ok) { res.status(400).json({ error: report.error }); return; }

  const { name, price, category, stock, active, priceOverride, mgSize, maxPerCustomer, feePerKit: patchFeePerKit } = req.body;

  const hasProductFields = name !== undefined || price !== undefined || category !== undefined
    || active !== undefined || mgSize !== undefined;

  // Product-level fields require ownership of the product
  const productUpdates: Record<string, unknown> = {};
  if (hasProductFields) {
    const [ownedProduct] = await tx
      .select({ id: productsTable.id })
      .from(productsTable)
      .where(and(eq(productsTable.id, productId), eq(productsTable.organiserId, username)));

    if (!ownedProduct) { res.status(403).json({ error: "Product not found or not owned by you" }); return; }

    if (name !== undefined) productUpdates.name = String(name).trim();
    if (price !== undefined) {
      const p = parseFloat(String(price));
      if (isNaN(p) || p < 0) { res.status(400).json({ error: "price must be non-negative" }); return; }
      productUpdates.price = p.toFixed(2);
    }
    if (category !== undefined) productUpdates.category = category ? String(category).trim() : null;
    if (mgSize !== undefined) productUpdates.mgSize = mgSize ? String(mgSize).trim() : null;
    if (active !== undefined) productUpdates.active = Boolean(active);

    if (Object.keys(productUpdates).length > 0) {
      await tx.update(productsTable).set(productUpdates).where(eq(productsTable.id, productId));
    }
  }

  // GB-link fields (priceOverride, maxPerCustomer, feePerKit) — only GB ownership required
  const gbLinkUpdates: { priceOverride?: string | null; maxPerCustomer?: number | null; feePerKit?: string | null; labReportId?: number | null } = {};
  if (report.id !== undefined) gbLinkUpdates.labReportId = report.id;
  if (stock !== undefined) await setGroupStockCap(tx, id, productId, stock);
  if (priceOverride !== undefined) {
    gbLinkUpdates.priceOverride = priceOverride != null && priceOverride !== ""
      ? String(parseFloat(String(priceOverride)).toFixed(2))
      : null;
  }
  if (maxPerCustomer !== undefined) {
    gbLinkUpdates.maxPerCustomer = maxPerCustomer != null ? parseInt(String(maxPerCustomer)) : null;
  }
  if (patchFeePerKit !== undefined) {
    gbLinkUpdates.feePerKit = patchFeePerKit != null && patchFeePerKit !== ""
      ? String(parseFloat(String(patchFeePerKit)).toFixed(2))
      : null;
  }
  if (Object.keys(gbLinkUpdates).length > 0) {
    await tx
      .update(groupBuyProductsTable)
      .set(gbLinkUpdates)
      .where(and(eq(groupBuyProductsTable.groupBuyId, id), eq(groupBuyProductsTable.productId, productId)));
  }

  return [...Object.keys(productUpdates), ...(stock !== undefined ? ["stock"] : []), ...(priceOverride !== undefined ? ["priceOverride"] : []), ...(maxPerCustomer !== undefined ? ["maxPerCustomer"] : []), ...(patchFeePerKit !== undefined ? ["feePerKit"] : []), ...(report.id !== undefined ? ["labReportId"] : [])];
  });
  if (!changedFields) return;
  writeLog("change", "info", "organiser_product_updated",
    `Organiser @${username} updated product ${productId} in GB ${id}`,
    { gbId: id, productId, username, changedFields },
  ).catch(() => {});

  res.json({ ok: true });
});

// DELETE /api/organiser/group-buys/:id/products/:productId — remove product
router.delete("/organiser/group-buys/:id/products/:productId", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]); const productId = String(req.params["productId"]);

  const [gb] = await db
    .select({ id: groupBuysTable.id })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  // Remove from GB products link
  await db
    .delete(groupBuyProductsTable)
    .where(and(eq(groupBuyProductsTable.groupBuyId, id), eq(groupBuyProductsTable.productId, productId)));

  // Also delete the underlying product if it belongs to this organiser
  await db
    .delete(productsTable)
    .where(and(eq(productsTable.id, productId), eq(productsTable.organiserId, username)));

  res.json({ ok: true });
});

// POST /api/organiser/group-buys/:id/import-csv
// Body: { rows: [{ name, price, category?, stock?, mgSize? }] }
router.post("/organiser/group-buys/:id/import-csv", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);

  const [gb] = await db
    .select({ id: groupBuysTable.id, manufacturer: groupBuysTable.manufacturer })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const { rows, vendor: bodyVendor } = req.body as { rows: { name: string; price: number; category?: string; stock?: number; mgSize?: string; unitCount?: string }[]; vendor?: string };
  if (!Array.isArray(rows) || rows.length === 0) {
    res.status(400).json({ error: "rows must be a non-empty array" });
    return;
  }

  // Validate all rows
  const invalid: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const name = typeof row.name === "string" ? row.name.trim() : "";
    const price = parseFloat(String(row.price));
    if (!name || isNaN(price) || price < 0) invalid.push(i + 1);
  }
  if (invalid.length > 0) {
    res.status(400).json({ error: `Rows ${invalid.join(", ")} are missing or invalid name or price.` });
    return;
  }

  // Find the current max sortOrder so imported products appear after existing ones
  const [maxRow] = await db
    .select({ maxOrder: sql<number>`coalesce(max(${groupBuyProductsTable.sortOrder}), -1)` })
    .from(groupBuyProductsTable)
    .where(eq(groupBuyProductsTable.groupBuyId, id));
  const baseSortOrder = (maxRow?.maxOrder ?? -1) + 1;

  let created = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const name = (row.name as string).trim();
    const price = parseFloat(String(row.price));
    const productId = randomUUID();

    const resolvedVendor = bodyVendor?.trim() || gb.manufacturer;
    if (!resolvedVendor) {
      res.status(400).json({ error: "vendor is required — provide it explicitly or set a manufacturer on the group buy" });
      return;
    }
    await db.insert(productsTable).values({
      id: productId,
      name,
      vendor: resolvedVendor,
      price: price.toFixed(2),
      active: true,
      category: row.category ? String(row.category).trim() : null,
      sourceGroupBuyId: id,
      organiserId: username,
      mgSize: row.mgSize ? String(row.mgSize).trim() : null,
      unitCount: row.unitCount ? String(row.unitCount).trim() : null,
      stock: row.stock != null ? parseInt(String(row.stock)) : null,
    });

    await db.insert(groupBuyProductsTable).values({
      id: randomUUID(),
      groupBuyId: id,
      productId,
      active: true,
      sortOrder: baseSortOrder + i,
    });

    created++;
  }

  res.status(201).json({ ok: true, created });
});

// GET /api/organiser/group-buys/:id/qr-orders
// Returns all orders for the GB that have a QR code uploaded, for use in the QR viewer.
router.get("/organiser/group-buys/:id/qr-orders", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);

  const [gb] = await db
    .select({ id: groupBuysTable.id })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const orders = await db
    .select({
      id: ordersTable.id,
      code: ordersTable.code,
      telegramUsername: ordersTable.telegramUsername,
      deliveryMethod: ordersTable.deliveryMethod,
      inpostQrCode: ordersTable.inpostQrCode,
      royalMailQrCode: ordersTable.royalMailQrCode,
      status: ordersTable.status,
    })
    .from(ordersTable)
    .where(and(eq(ordersTable.groupBuyId, id), sql`(${ordersTable.inpostQrCode} IS NOT NULL OR ${ordersTable.royalMailQrCode} IS NOT NULL)`, isNull(ordersTable.deletedAt)))
    .orderBy(ordersTable.telegramUsername);

  res.json(orders);
});

// GET /api/organiser/group-buys/:id/all-orders-qr
// Returns ALL orders for the GB (whether or not they have a QR), for the full QR viewer list.
// Access: GB organiser, admin, or any account username listed in gb.qrViewerUsernames.
router.get("/organiser/group-buys/:id/all-orders-qr", requireAccount, async (req, res): Promise<void> => {
  const username = req.account!.telegramUsername;
  const id = String(req.params["id"]);

  try {
    // Admin bypass via organiser session token
    const adminToken = req.headers["x-admin-organiser-token"];
    let isAdminSession = false;
    if (adminToken && typeof adminToken === "string") {
      const session = validateAdminOrganiserSession(adminToken);
      if (session) isAdminSession = true;
    }

    const [gb] = await db
      .select({ id: groupBuysTable.id, name: groupBuysTable.name, organiserId: groupBuysTable.organiserId, qrViewerUsernames: groupBuysTable.qrViewerUsernames })
      .from(groupBuysTable)
      .where(eq(groupBuysTable.id, id));

    if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

    const isOwner = !!gb.organiserId && gb.organiserId.toLowerCase() === username.toLowerCase();
    const isAdminAccount = username.toLowerCase() === (process.env["ADMIN_USERNAME"] ?? "").toLowerCase();
    const normalizedUsername = username.toLowerCase().replace(/^@/, "");
    const isQrViewer = (gb.qrViewerUsernames ?? []).some(u => u.toLowerCase().replace(/^@/, "") === normalizedUsername);

    if (!isAdminSession && !isOwner && !isAdminAccount && !isQrViewer) {
      res.status(403).json({ error: "Access denied. You are not authorised to view this group buy's QR codes." });
      return;
    }

    const rawOrders = await db
      .select({
        id: ordersTable.id,
        code: ordersTable.code,
        telegramUsername: ordersTable.telegramUsername,
        deliveryMethod: ordersTable.deliveryMethod,
        inpostQrCode: ordersTable.inpostQrCode,
        royalMailQrCode: ordersTable.royalMailQrCode,
        qrCodes: ordersTable.qrCodes,
        qrPosted: ordersTable.qrPosted,
        status: ordersTable.status,
      })
      .from(ordersTable)
      .where(and(eq(ordersTable.groupBuyId, id), isNull(ordersTable.deletedAt)))
      .orderBy(ordersTable.telegramUsername);

    // Strip large base64 image fields — return boolean flags only to keep response small
    const orders = rawOrders.map(o => ({
      id: o.id,
      code: o.code,
      telegramUsername: o.telegramUsername,
      deliveryMethod: o.deliveryMethod,
      hasInpostQr: o.inpostQrCode !== null,
      hasRoyalMailQr: o.royalMailQrCode !== null || !!(o.qrCodes as Record<string, string> | null)?.["royal-mail"],
      hasQrCodes: o.qrCodes !== null && Object.keys(o.qrCodes as Record<string, string>).length > 0,
      qrPosted: o.qrPosted,
      status: o.status,
    }));

    const batches = await qrOrderBatches(db, id, orders.filter(o => o.status !== "Cancelled").map(o => o.id));
    res.json({ gbName: gb.name, orders, batches });
  } catch (err) {
    console.error(`[all-orders-qr] GB=${id} user=${username} error:`, err);
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: `Failed to load orders: ${msg}` });
  }
});

// GET /api/organiser/group-buys/:gbId/orders/:orderId/qr-data
// Returns the actual QR image data for a single order (lazy-loaded by the panel on expand).
// Access: same as all-orders-qr (GB organiser, admin, or listed QR viewer).
router.get("/organiser/group-buys/:gbId/orders/:orderId/qr-data", requireAccount, async (req, res): Promise<void> => {
  const username = req.account!.telegramUsername;
  const gbId = String(req.params["gbId"]);
  const orderId = String(req.params["orderId"]);

  try {
    const adminToken = req.headers["x-admin-organiser-token"];
    let isAdminSession = false;
    if (adminToken && typeof adminToken === "string") {
      const session = validateAdminOrganiserSession(adminToken);
      if (session) isAdminSession = true;
    }

    const [gb] = await db
      .select({ id: groupBuysTable.id, organiserId: groupBuysTable.organiserId, qrViewerUsernames: groupBuysTable.qrViewerUsernames })
      .from(groupBuysTable)
      .where(eq(groupBuysTable.id, gbId));

    if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

    const isOwner = !!gb.organiserId && gb.organiserId.toLowerCase() === username.toLowerCase();
    const isAdminAccount = username.toLowerCase() === (process.env["ADMIN_USERNAME"] ?? "").toLowerCase();
    const normalizedUsername = username.toLowerCase().replace(/^@/, "");
    const isQrViewer = (gb.qrViewerUsernames ?? []).some(u => u.toLowerCase().replace(/^@/, "") === normalizedUsername);

    if (!isAdminSession && !isOwner && !isAdminAccount && !isQrViewer) {
      res.status(403).json({ error: "Access denied." });
      return;
    }

    const [order] = await db
      .select({
        inpostQrCode: ordersTable.inpostQrCode,
        royalMailQrCode: ordersTable.royalMailQrCode,
        qrCodes: ordersTable.qrCodes,
      })
      .from(ordersTable)
      .where(and(eq(ordersTable.id, orderId), eq(ordersTable.groupBuyId, gbId), isNull(ordersTable.deletedAt)));

    if (!order) { res.status(404).json({ error: "Order not found" }); return; }
    res.json(order);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: `Failed to load QR data: ${msg}` });
  }
});

// PATCH /api/organiser/group-buys/:id/orders/:orderId/qr-posted
// Marking posted also advances active orders to Shipped; unposting is flag-only.
// Access: GB organiser, admin, or any account username listed in gb.qrViewerUsernames.
router.patch("/organiser/group-buys/:id/orders/:orderId/qr-posted", requireAccount, async (req, res): Promise<void> => {
  const username = req.account!.telegramUsername;
  const gbId = String(req.params["id"]);
  const orderId = String(req.params["orderId"]);

  const adminToken = req.headers["x-admin-organiser-token"];
  let isAdminSession = false;
  if (adminToken && typeof adminToken === "string") {
    const session = validateAdminOrganiserSession(adminToken);
    if (session) isAdminSession = true;
  }

  const [gb] = await db
    .select({ id: groupBuysTable.id, organiserId: groupBuysTable.organiserId, qrViewerUsernames: groupBuysTable.qrViewerUsernames })
    .from(groupBuysTable)
    .where(eq(groupBuysTable.id, gbId));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const isOwner = !!gb.organiserId && gb.organiserId.toLowerCase() === username.toLowerCase();
  const isAdminAccount = username.toLowerCase() === (process.env["ADMIN_USERNAME"] ?? "").toLowerCase();
  const normalizedUsername = username.toLowerCase().replace(/^@/, "");
  const isQrViewer = (gb.qrViewerUsernames ?? []).some(u => u.toLowerCase().replace(/^@/, "") === normalizedUsername);

  if (!isAdminSession && !isOwner && !isAdminAccount && !isQrViewer) {
    res.status(403).json({ error: "Access denied." });
    return;
  }

  const { posted } = req.body as { posted: boolean };
  if (typeof posted !== "boolean") { res.status(400).json({ error: "posted must be a boolean" }); return; }

  const [updated] = await db
    .update(ordersTable)
    .set(qrPostedOrderUpdate(posted))
    .where(refundMutableOrderWhere(and(eq(ordersTable.id, orderId), eq(ordersTable.groupBuyId, gbId))))
    .returning({ id: ordersTable.id, qrPosted: ordersTable.qrPosted, status: ordersTable.status });

  if (!updated) {
    // A guarded no-row result is a refund conflict, not a missing order.
    // Preserve the normal 404 for a genuine absent/order-scope mismatch.
    const [scopedOrder] = await db
      .select({ id: ordersTable.id })
      .from(ordersTable)
      .where(and(eq(ordersTable.id, orderId), eq(ordersTable.groupBuyId, gbId)));
    if (scopedOrder) await assertNoActiveRefund(db, orderId);
    res.status(404).json({ error: "Order not found" });
    return;
  }

  res.json({ id: updated.id, qrPosted: updated.qrPosted, status: updated.status });
});

// ─── GET /api/leg-view/:gbId ──────────────────────────────────────────────────
// Returns GB summary + legs + orders scoped to the requesting user's assigned legs.
// Access: any account whose username appears in gb.legViewerAccess.
router.get("/leg-view/:gbId", requireAccount, async (req, res): Promise<void> => {
  const rawUsername = req.account!.telegramUsername;
  const username = rawUsername.toLowerCase().replace(/^@/, "");
  const gbId = String(req.params["gbId"]);

  const [gb] = await db
    .select({
      id: groupBuysTable.id,
      name: groupBuysTable.name,
      currency: groupBuysTable.currency,
      status: groupBuysTable.status,
      legViewerAccess: groupBuysTable.legViewerAccess,
      hidePricesOnGbViewer: groupBuysTable.hidePricesOnGbViewer,
    })
    .from(groupBuysTable)
    .where(eq(groupBuysTable.id, gbId));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const accessList = (gb.legViewerAccess ?? []) as { username: string; legIds: string[] }[];
  const myEntry = accessList.find(e => e.username.toLowerCase().replace(/^@/, "") === username);
  if (!myEntry) {
    res.status(403).json({ error: "You do not have access to this group buy summary." });
    return;
  }
  const allowedLegIds = myEntry.legIds;

  // Fetch the specific legs they can see
  const legs = await db
    .select({ id: gbCountryLegsTable.id, countryCode: gbCountryLegsTable.countryCode, countryName: gbCountryLegsTable.countryName, status: gbCountryLegsTable.status })
    .from(gbCountryLegsTable)
    .where(and(eq(gbCountryLegsTable.gbId, gbId), inArray(gbCountryLegsTable.id, allowedLegIds)));

  // Fetch orders for only those legs — also include orders with no leg assigned whose
  // shippingCountry code (e.g. "FR") matches one of the allowed leg country codes.
  const allowedCountryCodes = legs.map(l => l.countryCode.toUpperCase());
  const orders = await db
    .select({
      id: ordersTable.id,
      code: ordersTable.code,
      telegramUsername: ordersTable.telegramUsername,
      status: ordersTable.status,
      paymentStatus: ordersTable.paymentStatus,
      grandTotal: ordersTable.grandTotal,
      productSubtotal: ordersTable.productSubtotal,
      deliveryMethod: ordersTable.deliveryMethod,
      shippingName: ordersTable.shippingName,
      shippingAddress: ordersTable.shippingAddress,
      shippingCountry: ordersTable.shippingCountry,
      trackingNumber: ordersTable.trackingNumber,
      trackingNumbers: ordersTable.trackingNumbers,
      countryLegId: ordersTable.countryLegId,
      createdAt: ordersTable.createdAt,
      paymentConfirmedAt: ordersTable.paymentConfirmedAt,
      paymentTxHash: ordersTable.paymentTxHash,
      paymentTxHashes: ordersTable.paymentTxHashes,
      testPaymentTxHash: ordersTable.testPaymentTxHash,
    })
    .from(ordersTable)
    .where(and(
      eq(ordersTable.groupBuyId, gbId),
      isNull(ordersTable.deletedAt),
      or(
        inArray(ordersTable.countryLegId, allowedLegIds),
        and(
          isNull(ordersTable.countryLegId),
          allowedCountryCodes.length > 0
            ? sql`upper(${ordersTable.shippingCountry}) = ANY(ARRAY[${sql.join(allowedCountryCodes.map(c => sql`${c}`), sql`, `)}]::text[])`
            : sql`false`
        )
      )
    ))
    .orderBy(desc(ordersTable.createdAt));

  // Attach line items
  const orderIds = orders.map(o => o.id);
  let lineItemsMap: Map<string, { productName: string; quantity: string; unitPrice: string; lineTotal: string }[]> = new Map();
  if (orderIds.length > 0) {
    const lineItems = await db
      .select({
        orderId: orderLineItemsTable.orderId,
        productName: orderLineItemsTable.productName,
        quantity: orderLineItemsTable.quantity,
        unitPrice: orderLineItemsTable.unitPrice,
        lineTotal: orderLineItemsTable.lineTotal,
      })
      .from(orderLineItemsTable)
      .where(sql`${orderLineItemsTable.orderId} = ANY(ARRAY[${sql.join(orderIds.map(oid => sql`${oid}`), sql`, `)}]::text[])`);
    for (const li of lineItems) {
      if (!lineItemsMap.has(li.orderId)) lineItemsMap.set(li.orderId, []);
      lineItemsMap.get(li.orderId)!.push(li);
    }
  }

  const enriched = orders.map(o => ({ ...o, lineItems: lineItemsMap.get(o.id) ?? [] }));

  // Summary stats
  const totalOrders = enriched.length;
  const totalRevenue = enriched.reduce((sum, o) => sum + parseFloat(o.grandTotal ?? "0"), 0);
  const statusBreakdown = enriched.reduce<Record<string, number>>((acc, o) => { acc[o.status] = (acc[o.status] ?? 0) + 1; return acc; }, {});

  res.json({
    gb: { id: gb.id, name: gb.name, currency: gb.currency, status: gb.status, hidePricesOnGbViewer: gb.hidePricesOnGbViewer },
    legs,
    orders: enriched,
    summary: { totalOrders, totalRevenue, statusBreakdown },
  });
});

// POST /api/organiser/group-buys/:id/import-image
// Body: { fileBase64: string (base64), mimeType: string, previewOnly?: boolean }
// Returns: { products: [{ name, price, category? }] } for review
// After organiser confirms, call /import-csv with the returned rows.
router.post("/organiser/group-buys/:id/import-image", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);

  const [gb] = await db
    .select({ id: groupBuysTable.id })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const { fileBase64, mimeType } = req.body as { fileBase64?: string; mimeType?: string };
  if (!fileBase64 || !mimeType) {
    res.status(400).json({ error: "fileBase64 and mimeType are required" });
    return;
  }

  const ALLOWED_MIMES = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp", "image/gif"]);
  if (!ALLOWED_MIMES.has(mimeType)) {
    res.status(400).json({ error: "mimeType must be a PDF or image type" });
    return;
  }

  // Validate base64 length (~20 MB max)
  if (fileBase64.length > 28 * 1024 * 1024) {
    res.status(413).json({ error: "File too large (max 20 MB)" });
    return;
  }

  const PRODUCT_EXTRACT_PROMPT = `You are analyzing a document (price list, product catalog, PDF, or image) to extract product information.

Extract all products/items and their prices. Return a JSON array with this exact format:
[
  { "name": "Product Name", "mgSize": "5mg", "unitCount": "10 vials", "price": 9.99, "category": "peptide" },
  ...
]

Rules:
- name: Product name WITHOUT the mg/unit size (e.g. "BPC-157", not "BPC-157 5mg")
- mgSize: The weight/dosage ONLY — a number followed by mcg, mg, g, or iu (e.g. "500mcg", "5mg", "10g", "100iu"). No other units allowed. Strip any packaging info like "x10 vials", "10 vials", "kit", "×5", etc. — only keep the weight/dosage. Omit this field entirely if the size is not in mcg, mg, g, or iu.
- unitCount: The quantity of units — a number followed by vials, pills, caps, tablets, or ampoules (e.g. "10 vials", "100 pills", "60 caps"). Omit if not present.
- price: Numeric price only (no currency symbols). Use the primary/sale price if multiple.
- category: Best guess from: "peptide", "aas", "pill", "sarm", "other". Can be omitted if unclear.
- Include ALL products found in the document.
- If a product has no clear price, omit it.
- Return ONLY the JSON array, no markdown, no extra text.`;

  try {
    // Strip data URI prefix if present
    const rawBase64 = fileBase64.replace(/^data:[^;]+;base64,/, "");

    const response = await gemini.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [{
        role: "user",
        parts: [
          { text: PRODUCT_EXTRACT_PROMPT },
          { inlineData: { mimeType, data: rawBase64 } },
        ],
      }],
      config: { temperature: 0.1, maxOutputTokens: 65535, thinkingConfig: { thinkingBudget: 0 } },
    });

    const text = (response.text ?? "").trim();
    const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

    let products: { name: string; price: number; category?: string; mgSize?: string; unitCount?: string }[] = [];
    try {
      const parsed = JSON.parse(cleaned);
      if (Array.isArray(parsed)) {
        products = parsed
          .filter((p: unknown) => typeof p === "object" && p !== null)
          .map((p: unknown) => {
            const item = p as Record<string, unknown>;
            return {
              name: String(item.name ?? "").trim(),
              price: parseFloat(String(item.price ?? "0")),
              category: item.category ? String(item.category).trim() : undefined,
              mgSize: item.mgSize ? String(item.mgSize).trim() : undefined,
              unitCount: item.unitCount ? String(item.unitCount).trim() : undefined,
            };
          })
          .filter(p => p.name && !isNaN(p.price) && p.price >= 0);
      }
    } catch {
      products = [];
    }

    res.json({ products, count: products.length });
  } catch (err) {
    console.error("[organiser:import-image] Gemini error:", err);
    res.status(500).json({ error: "Failed to extract products from file" });
  }
});

// ─── Lab Test Routes ────────────────────────────────────────────────────────────

// GET /api/organiser/lab-tests — list own submitted lab tests
router.get("/organiser/lab-tests", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;

  const rows = await db
    .select({
      id: labTestsTable.id,
      janoshikId: labTestsTable.janoshikId,
      url: labTestsTable.url,
      peptideName: labTestsTable.peptideName,
      mgAmount: labTestsTable.mgAmount,
      nominalDose: labTestsTable.nominalDose,
      massUnit: labTestsTable.massUnit,
      supplier: labTestsTable.supplier,
      batchCode: labTestsTable.batchCode,
      warehouse: labTestsTable.warehouse,
      labName: labTestsTable.labName,
      testType: labTestsTable.testType,
      productCategory: labTestsTable.productCategory,
      purityPct: labTestsTable.purityPct,
      endotoxinEuMg: labTestsTable.endotoxinEuMg,
      sterilityPass: labTestsTable.sterilityPass,
      testDate: labTestsTable.testDate,
      notes: labTestsTable.notes,
      heavyMetalAs: labTestsTable.heavyMetalAs,
      heavyMetalCd: labTestsTable.heavyMetalCd,
      heavyMetalPb: labTestsTable.heavyMetalPb,
      heavyMetalHg: labTestsTable.heavyMetalHg,
      isThirdPartyTest: labTestsTable.isThirdPartyTest,
      pending: labTestsTable.pending,
      submittedBy: labTestsTable.submittedBy,
      organiserId: labTestsTable.organiserId,
      groupBuyId: labTestsTable.groupBuyId,
      blendComponents: labTestsTable.blendComponents,
      aiExtracted: labTestsTable.aiExtracted,
      aiExtractedAt: labTestsTable.aiExtractedAt,
      createdAt: labTestsTable.createdAt,
    })
    .from(labTestsTable)
    .where(sql`${labTestsTable.organiserId} = ${username}`)
    .orderBy(desc(labTestsTable.createdAt));

  res.json(rows.map(row => ({
    ...row,
    warehouse: row.warehouse ?? parseLabTestBatchCode(row.batchCode).warehouse,
  })));
});

// POST /api/organiser/lab-tests/extract — AI-extract lab test data from a PDF/image or URL
// Body: { fileBase64?: string, mimeType?: string, url?: string }
// Returns: extracted lab test fields (peptideName, labName, purityPct, batchCode, testDate, etc.)
// NOTE: This route MUST be declared before /organiser/lab-tests/:id to avoid Express matching "extract" as an id.
router.post("/organiser/lab-tests/extract", requireOrganiser, async (req, res): Promise<void> => {
  const { fileBase64, mimeType, url } = req.body as { fileBase64?: string; mimeType?: string; url?: string };

  if (!fileBase64 && !url) {
    res.status(400).json({ error: "Either fileBase64 + mimeType or url is required" });
    return;
  }

  const LAB_EXTRACT_PROMPT = `You are analyzing a Certificate of Analysis (COA) or lab test report document. The report may cover only ONE test type (e.g. a sterility-only report, or a heavy-metals-only add-on report) rather than a full panel — that is normal, just extract whatever is present and leave the rest null.
Extract the following fields and return them as a JSON object:
{
  "peptideName": "product/peptide name including dosage if present",
  "labName": "lab name (e.g. Janoshik, Simec, Bachem)",
  "batchCode": "batch or lot number",
  "janoshikId": "janoshik report ID if visible (e.g. J-12345)",
  "purityPct": 98.5,
  "mgAmount": 5.0,
  "testDate": "YYYY-MM-DD format or null",
  "testType": "test method (e.g. HPLC, MS, HPLC-MS)",
  "endotoxinEuMg": 0.5,
  "sterilityPass": true,
  "heavyMetalAs": "not detected",
  "heavyMetalCd": "not detected",
  "heavyMetalPb": "not detected",
  "heavyMetalHg": "not detected"
}

Rules:
- All fields are optional — return null if not found anywhere in the document.
- purityPct: numeric percentage (0-100), no % symbol.
- mgAmount: numeric mg amount of product tested.
- sterilityPass: look for a sterility/microbial section (often shown as a TAMC/TYMC — Total Aerobic Microbial Count / Total Yeast and Mold Count — table). true if it says "pass"/"sterile"/"no growth", false if "fail"/"growth detected", null if not tested.
- endotoxinEuMg: numeric EU/mg value or null.
- heavyMetalAs/Cd/Pb/Hg: heavy metal results for Arsenic, Cadmium, Lead, and Mercury respectively. These are often shown as text values like "not detected", "< 0.5 ppm", or "1.2 ppb" in a Results table — but sometimes one or more of them (very commonly Mercury/Hg) is ONLY mentioned in a free-text "Comments" or "Notes" section instead of the main Results table. Carefully read any Comments/Notes text on the report and extract heavy metal values from there too, not just the table.
- testDate: ISO date string YYYY-MM-DD or null.
- Return ONLY the JSON object, no markdown, no extra text.`;

  try {
    let sageContent: ContentPart[];

    if (url) {
      // ── Allowlist-based SSRF protection ───────────────────────────────────────
      // Only permit fetching from known COA lab hosts. This is simpler and
      // more secure than a DNS-based blocklist (no IPv6/rebinding edge cases).
      const ALLOWED_COA_HOSTS = new Set([
        "janoshik.com", "www.janoshik.com",
        "simec.ch", "www.simec.ch",
        "bachem.com", "www.bachem.com",
        "peptidesciences.com", "www.peptidesciences.com",
      ]);
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(url);
      } catch {
        res.status(400).json({ error: "Invalid URL" });
        return;
      }
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        res.status(400).json({ error: "Only http and https URLs are allowed" });
        return;
      }
      if (!ALLOWED_COA_HOSTS.has(parsedUrl.hostname.toLowerCase())) {
        res.status(400).json({
          error: `URL host '${parsedUrl.hostname}' is not on the allowed list. Supported: ${[...ALLOWED_COA_HOSTS].join(", ")}`,
        });
        return;
      }
      // ── Fetch with no redirects (avoid redirect-based SSRF bypass) ───────────
      let pageText: string;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10000);
        const fetchRes = await fetch(parsedUrl.toString(), {
          signal: controller.signal,
          redirect: "manual",
          headers: { "User-Agent": "Mozilla/5.0 (compatible; PepsBot/1.0)" },
        });
        clearTimeout(timer);
        if (fetchRes.status >= 300 && fetchRes.status < 400) {
          res.status(400).json({ error: "URL redirects are not permitted — use the final destination URL directly" });
          return;
        }
        if (!fetchRes.ok) {
          res.status(502).json({ error: `Could not fetch URL (HTTP ${fetchRes.status})` });
          return;
        }
        pageText = await fetchRes.text();
        // Strip HTML tags for cleaner Gemini input
        pageText = pageText.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
          .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s{2,}/g, " ")
          .trim()
          .slice(0, 32000); // cap at 32k chars
      } catch (fetchErr: unknown) {
        const msg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
        res.status(502).json({ error: `Failed to fetch URL: ${msg}` });
        return;
      }
      sageContent = [
        { type: "text", text: `The following is the text content from this COA/lab test URL: ${url}\n\n---\n\n${pageText}\n\n---\n\n${LAB_EXTRACT_PROMPT}` },
      ];
    } else {
      // File upload path
      const ALLOWED_MIMES = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp", "image/gif"]);
      if (!mimeType || !ALLOWED_MIMES.has(mimeType)) {
        res.status(400).json({ error: "mimeType must be a PDF or image type" });
        return;
      }
      if (fileBase64!.length > 28 * 1024 * 1024) {
        res.status(413).json({ error: "File too large (max 20 MB)" });
        return;
      }
      const rawBase64 = fileBase64!.replace(/^data:[^;]+;base64,/, "");
      const filePart: LabFilePart = { inlineData: { mimeType: mimeType!, data: rawBase64 } };
      const imageParts = await toSageContentParts([filePart]);
      if (imageParts.length === 0) {
        res.status(502).json({ error: "Failed to process the uploaded file for extraction" });
        return;
      }
      sageContent = [...imageParts, { type: "text", text: LAB_EXTRACT_PROMPT }];
    }

    const rawText = (await callSageAI({
      messages: [{ role: "user", content: sageContent }],
      maxTokens: 1024,
      temperature: 0.1,
      enableWebSearch: false,
    })).trim();

    const cleaned = rawText.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

    let extracted: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(cleaned);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        extracted = parsed as Record<string, unknown>;
      }
    } catch {
      extracted = {};
    }

    extracted.warehouse = parseLabTestBatchCode(
      typeof extracted.batchCode === "string" ? extracted.batchCode : null,
    ).warehouse;
    res.json(extracted);
  } catch (err) {
    console.error("[organiser:lab-tests/extract] Sage extraction error:", err);
    res.status(500).json({ error: "Failed to extract lab test data" });
  }
});

// GET /api/organiser/lab-tests/:id — get single own lab test
router.get("/organiser/lab-tests/:id", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = parseInt(String(req.params["id"]), 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid lab test ID" }); return; }

  const [row] = await db
    .select()
    .from(labTestsTable)
    .where(and(eq(labTestsTable.id, id), sql`${labTestsTable.organiserId} = ${username}`));

  if (!row) { res.status(404).json({ error: "Lab test not found" }); return; }
  res.json({ ...row, warehouse: row.warehouse ?? parseLabTestBatchCode(row.batchCode).warehouse });
});

// POST /api/organiser/lab-tests — submit a lab test
router.post("/organiser/lab-tests", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;

  const {
    url, peptideName, supplier, labName, batchCode, testType, productCategory,
    purityPct, endotoxinEuMg, sterilityPass, testDate, notes,
    heavyMetalAs, heavyMetalCd, heavyMetalPb, heavyMetalHg,
    mgAmount, janoshikId, groupBuyId,
  } = req.body;

  if (url !== null && url !== undefined && (typeof url !== "string" || !url.trim())) {
    res.status(400).json({ error: "url must be a non-empty string or omitted" });
    return;
  }
  if (!peptideName || typeof peptideName !== "string" || !peptideName.trim()) {
    res.status(400).json({ error: "peptideName is required" });
    return;
  }

  // Validate groupBuyId belongs to organiser if provided
  if (groupBuyId) {
    const [gb] = await db
      .select({ id: groupBuysTable.id })
      .from(groupBuysTable)
      .where(gbOwner(req, String(groupBuyId)));
    if (!gb) { res.status(404).json({ error: "Group buy not found or not owned by you" }); return; }
  }

  // Duplicate check
  const dupId = await findLabTestDuplicate(
    url ? String(url).trim() : null,
    batchCode ? String(batchCode).trim() : null,
    testDate ? String(testDate).trim() : null,
    peptideName.trim(),
  );
  if (dupId !== null) {
    res.status(409).json({ error: `A test with the same URL or batch/date/compound already exists (id=${dupId})` });
    return;
  }

  const [row] = await db.insert(labTestsTable).values({
    url: url ? String(url).trim() : null,
    peptideName: peptideName.trim(),
    supplier: supplier ? String(supplier).trim() : username,
    labName: labName ? String(labName).trim() : "Janoshik",
    batchCode: batchCode ? String(batchCode).trim() : null,
    warehouse: parseLabTestBatchCode(batchCode ? String(batchCode) : null).warehouse,
    testType: testType ? String(testType).trim() : null,
    productCategory: productCategory ? String(productCategory).trim() : null,
    purityPct: purityPct != null ? parseFloat(String(purityPct)) : null,
    endotoxinEuMg: endotoxinEuMg != null ? parseFloat(String(endotoxinEuMg)) : null,
    sterilityPass: sterilityPass != null ? Boolean(sterilityPass) : null,
    testDate: testDate ? String(testDate).trim() : null,
    notes: notes ? String(notes).trim() : null,
    heavyMetalAs: heavyMetalAs ? String(heavyMetalAs).trim() : null,
    heavyMetalCd: heavyMetalCd ? String(heavyMetalCd).trim() : null,
    heavyMetalPb: heavyMetalPb ? String(heavyMetalPb).trim() : null,
    heavyMetalHg: heavyMetalHg ? String(heavyMetalHg).trim() : null,
    mgAmount: mgAmount != null ? parseFloat(String(mgAmount)) : null,
    janoshikId: janoshikId ? String(janoshikId).trim() : null,
    isThirdPartyTest: true,
    pending: true,
    submittedBy: username,
    organiserId: username,
    groupBuyId: groupBuyId ? String(groupBuyId) : null,
  }).returning();

  res.status(201).json(row);
});

// DELETE /api/organiser/lab-tests/:id — delete own pending lab test
router.delete("/organiser/lab-tests/:id", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = parseInt(String(req.params["id"]), 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid lab test ID" }); return; }

  const [row] = await db
    .select({ id: labTestsTable.id, pending: labTestsTable.pending })
    .from(labTestsTable)
    .where(and(eq(labTestsTable.id, id), sql`${labTestsTable.organiserId} = ${username}`));

  if (!row) { res.status(404).json({ error: "Lab test not found" }); return; }
  if (!row.pending) {
    res.status(409).json({ error: "Cannot delete an approved lab test. Contact admin to remove it." });
    return;
  }

  await db.delete(labTestsTable).where(eq(labTestsTable.id, id));
  res.json({ ok: true });
});

// POST /api/organiser/lab-tests/bulk-janoshik
// Body: { urls: string[] } — list of Janoshik/lab report URLs to extract + bulk submit
router.post("/organiser/lab-tests/bulk-janoshik", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const { urls, supplier } = req.body as { urls?: string[]; supplier?: string };

  if (!Array.isArray(urls) || urls.length === 0) {
    res.status(400).json({ error: "urls must be a non-empty array" });
    return;
  }
  if (urls.length > 50) {
    res.status(400).json({ error: "Maximum 50 URLs per bulk import" });
    return;
  }

  // Import the existing Janoshik extraction utilities
  const { extractCoADataFromAnyUrl, isBulkImportAllowedUrl } = await import("../lib/gemini-lab-extract");

  const results: { url: string; success: boolean; id?: number; error?: string }[] = [];

  for (const rawUrl of urls) {
    if (typeof rawUrl !== "string" || !rawUrl.trim()) {
      results.push({ url: rawUrl, success: false, error: "Invalid URL" });
      continue;
    }
    const url = rawUrl.trim();

    // Check if URL is already imported
    const [existing] = await db
      .select({ id: labTestsTable.id })
      .from(labTestsTable)
      .where(eq(labTestsTable.url, url));

    if (existing) {
      results.push({ url, success: false, error: "URL already imported (id=" + existing.id + ")" });
      continue;
    }

    if (!isBulkImportAllowedUrl(url)) {
      results.push({ url, success: false, error: "URL not from an allowed lab domain" });
      continue;
    }

    try {
      const extracted = await extractCoADataFromAnyUrl(url);

      // Post-extraction fingerprint check (catches same batch+date+name even if URL differs)
      const fingerprintDupId = await findLabTestDuplicate(null, extracted?.batchCode ?? null, extracted?.testDate ?? null, extracted?.compoundName ?? null);
      if (fingerprintDupId !== null) {
        results.push({ url, success: false, error: "Duplicate test already exists (batch/date/compound match, id=" + fingerprintDupId + ")" });
        continue;
      }

      const [row] = await db.insert(labTestsTable).values({
        url,
        peptideName: extracted?.compoundName ?? "Unknown",
        supplier: supplier ? String(supplier).trim() : username,
        labName: "Janoshik",
        batchCode: extracted?.batchCode ?? null,
        warehouse: parseLabTestBatchCode(extracted?.batchCode ?? null).warehouse,
        testType: extracted?.testType ?? null,
        productCategory: extracted?.productCategory ?? null,
        purityPct: extracted?.purityPct ?? null,
        endotoxinEuMg: extracted?.endotoxinEuMg ?? null,
        sterilityPass: extracted?.sterilityPass ?? null,
        testDate: extracted?.testDate ?? null,
        heavyMetalAs: extracted?.heavyMetalAs ?? null,
        heavyMetalCd: extracted?.heavyMetalCd ?? null,
        heavyMetalPb: extracted?.heavyMetalPb ?? null,
        heavyMetalHg: extracted?.heavyMetalHg ?? null,
        isThirdPartyTest: true,
        pending: true,
        submittedBy: username,
        organiserId: username,
        aiExtracted: extracted != null,
        aiExtractedAt: extracted ? new Date() : null,
      }).returning();

      results.push({ url, success: true, id: row.id });
    } catch (err) {
      results.push({ url, success: false, error: String(err) });
    }
  }

  const imported = results.filter(r => r.success).length;
  const failed = results.filter(r => !r.success).length;

  res.json({ ok: true, imported, failed, results });
});

// ─── Orders + P&L Routes ───────────────────────────────────────────────────────

// GET /api/organiser/group-buys/:id/shipping-settings — persisted Shipping Split product settings
router.get("/organiser/group-buys/:id/shipping-settings", requireOrganiser, async (req, res): Promise<void> => {
  const id = String(req.params["id"]);
  const [gb] = await db
    .select({
      id: groupBuysTable.id,
      vendorShippingExcludedProductIds: groupBuysTable.vendorShippingExcludedProductIds,
      vendorShippingSplit: groupBuysTable.vendorShippingSplit,
    })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const excludedProductIds = Array.isArray(gb.vendorShippingExcludedProductIds)
    ? gb.vendorShippingExcludedProductIds.filter((value): value is string => typeof value === "string" && value.length > 0)
    : [];
  res.json({ excludedProductIds, split: gb.vendorShippingSplit ?? null });
});

// PUT /api/organiser/group-buys/:id/shipping-settings — save products whose prices already include vendor shipping
router.put("/organiser/group-buys/:id/shipping-settings", requireOrganiser, async (req, res): Promise<void> => {
  const id = String(req.params["id"]);
  const [gb] = await db
    .select({ id: groupBuysTable.id })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const rawProductIds = (req.body as { excludedProductIds?: unknown }).excludedProductIds;
  if (!Array.isArray(rawProductIds) || rawProductIds.some(value => typeof value !== "string" || value.trim().length === 0)) {
    res.status(400).json({ error: "excludedProductIds must be an array of product IDs" });
    return;
  }

  const productIds = [...new Set(rawProductIds.map(value => String(value).trim()))];
  if (productIds.length > 0) {
    const matchingProducts = await db
      .select({ productId: groupBuyProductsTable.productId })
      .from(groupBuyProductsTable)
      .where(and(
        eq(groupBuyProductsTable.groupBuyId, id),
        inArray(groupBuyProductsTable.productId, productIds),
      ));
    if (matchingProducts.length !== productIds.length) {
      res.status(400).json({ error: "Every excluded product must belong to this group buy" });
      return;
    }
  }

  await db
    .update(groupBuysTable)
    .set({ vendorShippingExcludedProductIds: productIds })
    .where(gbOwner(req, id));

  res.json({ excludedProductIds: productIds });
});

// GET /api/organiser/group-buys/:id/orders — list orders for own GB
router.get("/organiser/group-buys/:id/orders", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);
  const { country, countryLegId } = req.query as { country?: string; countryLegId?: string };
  // QR images are large; callers that truly need every one inline can opt in.
  const includeQr = req.query["includeQr"] === "1";

  const [gb] = await db
    .select({ id: groupBuysTable.id, currency: groupBuysTable.currency })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const whereConditions = [eq(ordersTable.groupBuyId, id), isNull(ordersTable.deletedAt)];
  if (country && country !== "all") whereConditions.push(eq(ordersTable.shippingCountry, country));
  if (countryLegId && countryLegId !== "all") whereConditions.push(eq(ordersTable.countryLegId, countryLegId));

  const orders = await db
    .select({
      id: ordersTable.id,
      code: ordersTable.code,
      telegramUsername: ordersTable.telegramUsername,
      status: ordersTable.status,
      paymentStatus: ordersTable.paymentStatus,
      grandTotal: ordersTable.grandTotal,
      creditsApplied: ordersTable.creditsApplied,
      additionOfOrderId: ordersTable.additionOfOrderId,
      productSubtotal: ordersTable.productSubtotal,
      deliveryPrice: ordersTable.deliveryPrice,
      tip: ordersTable.tip,
      deliveryMethod: ordersTable.deliveryMethod,
      shippingName: ordersTable.shippingName,
      shippingAddress: ordersTable.shippingAddress,
      shippingCountry: ordersTable.shippingCountry,
      trackingNumber: ordersTable.trackingNumber,
      trackingNumbers: ordersTable.trackingNumbers,
      adminNotes: ordersTable.adminNotes,
      paymentTxHash: ordersTable.paymentTxHash,
      paymentTxHashes: ordersTable.paymentTxHashes,
      paymentCryptoNetwork: ordersTable.paymentCryptoNetwork,
      balanceCryptoNetwork: sql<string | null>`${ordersTable.balanceCryptoQuote}->>'network'`,
      testPaymentTxHash: ordersTable.testPaymentTxHash,
      paymentTestAmount: ordersTable.paymentTestAmount,
      // Images are megabytes of base64 per group buy. The list only needs to know
      // whether they exist; each is fetched on demand from its own endpoint.
      hasPaymentScreenshot: sql<boolean>`${ordersTable.paymentScreenshot} is not null`,
      hasInpostQr: sql<boolean>`${ordersTable.inpostQrCode} is not null`,
      ...(includeQr ? { inpostQrCode: ordersTable.inpostQrCode } : {}),
      notes: ordersTable.notes,
      testingContribution: ordersTable.testingContribution,
      adminFee: ordersTable.adminFee,
      adminFeeLabel: ordersTable.adminFeeLabel,
      reshipperUsername: ordersTable.reshipperUsername,
      countryLegId: ordersTable.countryLegId,
      createdAt: ordersTable.createdAt,
      paymentConfirmedAt: ordersTable.paymentConfirmedAt,
      orderType: ordersTable.orderType,
      routingType: ordersTable.routingType,
      directShippingRequested: ordersTable.directShippingRequested,
      batchLocked: ordersTable.batchLocked,
      amountDue: ordersTable.amountDue,
      vendorShipping: ordersTable.vendorShipping,
      hasBalanceScreenshot: sql<boolean>`${ordersTable.balanceScreenshot} is not null`,
      balanceTxHash: (ordersTable as any).balanceTxHash,
      balancePaymentStatus: (ordersTable as any).balancePaymentStatus,
      balanceConfirmedAt: ordersTable.balanceConfirmedAt,
      flaggedAt: ordersTable.organiserFlaggedAt,
      flagNote: ordersTable.organiserFlagNote,
    })
    .from(ordersTable)
    .where(and(...whereConditions as [any, any]))
    .orderBy(desc(ordersTable.createdAt));

  // Fetch line items for each order
  const orderIds = orders.map(o => o.id);
  let lineItemsMap: Map<string, { id: string; productId: string; productName: string; quantity: string; unitPrice: string; lineTotal: string; isOos: boolean }[]> = new Map();

  const loadLineItems = async () => {
    if (orderIds.length === 0) return;
    const lineItems = await db
      .select({
        id: orderLineItemsTable.id,
        orderId: orderLineItemsTable.orderId,
        productId: orderLineItemsTable.productId,
        productName: orderLineItemsTable.productName,
        quantity: orderLineItemsTable.quantity,
        unitPrice: orderLineItemsTable.unitPrice,
        lineTotal: orderLineItemsTable.lineTotal,
        isOos: orderLineItemsTable.isOos,
      })
      .from(orderLineItemsTable)
      .where(sql`${orderLineItemsTable.orderId} = ANY(ARRAY[${sql.join(orderIds.map(oid => sql`${oid}`), sql`, `)}]::text[])`);

    for (const li of lineItems) {
      if (!lineItemsMap.has(li.orderId)) lineItemsMap.set(li.orderId, []);
      lineItemsMap.get(li.orderId)!.push(li);
    }
  };

  // Batch-fetch account countries as fallback when shippingCountry is null
  const orderUsernames = [...new Set(orders.map(o => o.telegramUsername).filter(Boolean))] as string[];
  const accountCountryMap = new Map<string, string>();
  const loadAccountCountries = async () => {
    if (orderUsernames.length === 0) return;
    const bothForms = [...new Set(orderUsernames.flatMap(u => [u, u.startsWith("@") ? u.slice(1) : `@${u}`]))];
    const acctRows = await db
      .select({ telegramUsername: accountsTable.telegramUsername, country: accountsTable.country })
      .from(accountsTable)
      .where(inArray(accountsTable.telegramUsername, bothForms));
    for (const a of acctRows) {
      if (a.country && a.telegramUsername) {
        accountCountryMap.set(a.telegramUsername, a.country);
        const alt = a.telegramUsername.startsWith("@") ? a.telegramUsername.slice(1) : `@${a.telegramUsername}`;
        accountCountryMap.set(alt, a.country);
      }
    }
  };

  // What each outstanding balance is for: the payment-request notes written since it was last settled.
  const balanceItemsMap = new Map<string, { requested: number; items: BalanceItem[] }>();
  const loadBalanceItems = async () => {
    const owing = orders.filter(o => Number((o as any).amountDue ?? 0) > 0);
    if (owing.length === 0) return;
    const settledAt = new Map(owing.map(o => [o.id, (o as any).balanceConfirmedAt as Date | null]));
    const notes = await db.select({ orderId: orderNotesTable.orderId, body: orderNotesTable.body, createdAt: orderNotesTable.createdAt })
      .from(orderNotesTable)
      .where(and(inArray(orderNotesTable.orderId, owing.map(o => o.id)), sql`${orderNotesTable.id} LIKE ${BALANCE_NOTE_PREFIX + "%"}`))
      .orderBy(asc(orderNotesTable.createdAt));
    for (const note of notes) {
      const settled = settledAt.get(note.orderId);
      if (settled && note.createdAt <= settled) continue;
      const parsed = parseBalanceNote(note.body);
      if (!parsed) continue;
      const entry = balanceItemsMap.get(note.orderId) ?? { requested: 0, items: [] };
      entry.requested = Math.round((entry.requested + parsed.requestedAmount) * 100) / 100;
      entry.items.push(...parsed.items);
      balanceItemsMap.set(note.orderId, entry);
    }
  };

  // Independent lookups: one round trip's wait instead of four.
  const [multipleCounts] = await Promise.all([getGbOrderCounts([id]), loadLineItems(), loadAccountCountries(), loadBalanceItems()]);
  res.json(await withAdditionReferences(orders.map(o => {
    const txHash = o.paymentTxHash ?? null;
    const rest = o as any;
    let paymentMethod = "manual";
    if (txHash?.startsWith("anonpay:")) paymentMethod = "anonpay";
    else if (txHash === "fiat:revolut") paymentMethod = "revolut";
    else if (txHash === "fiat:paypal") paymentMethod = "paypal";
    else if (txHash === "fiat:bank_transfer") paymentMethod = "bank_transfer";

    return {
      ...rest,
      currency: gb.currency,
      multipleGbOrderCount: multipleCounts.get(gbOrderPersonKey(id, o.telegramUsername)) ?? 0,
      grandTotal: parseFloat(String(o.grandTotal)),
      creditsApplied: parseFloat(String(o.creditsApplied ?? "0")),
      productSubtotal: parseFloat(String(o.productSubtotal)),
      deliveryPrice: parseFloat(String(o.deliveryPrice)),
      adminFee: parseFloat(String((o as any).adminFee ?? "0")),
      adminFeeLabel: (o as any).adminFeeLabel ?? null,
      tip: parseFloat(String((o as any).tip ?? "0")),
      amountDue: parseFloat(String((o as any).amountDue ?? "0")),
      vendorShipping: parseFloat(String((o as any).vendorShipping ?? "0")),
      paymentTestAmount: o.paymentTestAmount != null ? parseFloat(String(o.paymentTestAmount)) : null,
      testingContribution: o.testingContribution != null ? parseFloat(String(o.testingContribution)) : null,
      notes: o.notes ?? null,
      paymentMethod,
      accountCountry: accountCountryMap.get(o.telegramUsername) ?? null,
      hasPaymentScreenshot: rest.hasPaymentScreenshot === true,
      hasBalanceScreenshot: rest.hasBalanceScreenshot === true,
      hasInpostQr: rest.hasInpostQr === true,
      balanceItems: balanceItemsMap.get(o.id)?.items ?? [],
      balanceRequested: balanceItemsMap.get(o.id)?.requested ?? 0,
      inpostQrCode: rest.inpostQrCode ?? null,
      lineItems: (lineItemsMap.get(o.id) ?? []).map(li => ({
        id: li.id,
        productId: li.productId,
        productName: li.productName,
        quantity: parseFloat(String(li.quantity)),
        unitPrice: parseFloat(String(li.unitPrice)),
        lineTotal: parseFloat(String(li.lineTotal)),
        isOos: li.isOos ?? false,
      })),
    };
  })));
});

// GET /api/organiser/group-buys/:gbId/orders/:orderId/screenshot — fetch single order screenshot
// GET balance-payment screenshot uploaded by the customer
// GET one order's delivery QR (image or PDF data URL). Kept out of the orders list for speed.
router.get("/organiser/group-buys/:gbId/orders/:orderId/inpost-qr", requireOrganiser, async (req, res): Promise<void> => {
  const gbId = String(req.params["gbId"]);
  const orderId = String(req.params["orderId"]);

  const [gb] = await db
    .select({ id: groupBuysTable.id })
    .from(groupBuysTable)
    .where(gbOwner(req, gbId));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const [order] = await db
    .select({ inpostQrCode: ordersTable.inpostQrCode })
    .from(ordersTable)
    .where(and(eq(ordersTable.id, orderId), eq(ordersTable.groupBuyId, gbId)));

  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  res.json({ inpostQrCode: order.inpostQrCode ?? null });
});

router.get("/organiser/group-buys/:gbId/orders/:orderId/balance-screenshot", requireOrganiser, async (req, res): Promise<void> => {
  const gbId = String(req.params["gbId"]);
  const orderId = String(req.params["orderId"]);

  const [gb] = await db
    .select({ id: groupBuysTable.id })
    .from(groupBuysTable)
    .where(gbOwner(req, gbId));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const [order] = await db
    .select({ balanceScreenshot: ordersTable.balanceScreenshot })
    .from(ordersTable)
    .where(and(eq(ordersTable.id, orderId), eq(ordersTable.groupBuyId, gbId)));

  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  res.json({ balanceScreenshot: order.balanceScreenshot ?? null });
});

router.get("/organiser/group-buys/:gbId/orders/:orderId/screenshot", requireOrganiser, async (req, res): Promise<void> => {
  const gbId = String(req.params["gbId"]);
  const orderId = String(req.params["orderId"]);

  const [gb] = await db
    .select({ id: groupBuysTable.id })
    .from(groupBuysTable)
    .where(gbOwner(req, gbId));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const [order] = await db
    .select({ paymentScreenshot: ordersTable.paymentScreenshot })
    .from(ordersTable)
    .where(and(eq(ordersTable.id, orderId), eq(ordersTable.groupBuyId, gbId)));

  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  res.json({ paymentScreenshot: order.paymentScreenshot ?? null });
});

// POST /api/organiser/group-buys/:id/orders — organiser manually creates an order for a GB
router.post("/organiser/group-buys/:id/orders", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);

  const [gb] = await db
    .select({ id: groupBuysTable.id, currency: groupBuysTable.currency })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const {
    telegramUsername: clientTg,
    lineItems: clientLineItems,
    shippingAmount: clientShipping = 0,
    shippingAddress: clientShippingAddress,
    notes,
    status: clientStatus,
    pin: clientPin,
  } = req.body;

  if (!clientTg || typeof clientTg !== "string") {
    res.status(400).json({ error: "telegramUsername is required" }); return;
  }
  if (!Array.isArray(clientLineItems) || clientLineItems.length === 0) {
    res.status(400).json({ error: "At least one line item is required" }); return;
  }

  const tg = clientTg.trim().startsWith("@") ? clientTg.trim() : `@${clientTg.trim()}`;
  const shippingAmount = Math.max(0, parseFloat(String(clientShipping)) || 0);

  const VALID_STATUSES = ["Draft", "Submitted", "Processing", "Shipped", "Completed", "Cancelled"];
  const status = clientStatus && VALID_STATUSES.includes(String(clientStatus)) ? String(clientStatus) : "Submitted";
  const pin = clientPin && /^\d{4}$/.test(String(clientPin)) ? String(clientPin) : "0000";

  const lineItems = (clientLineItems as any[])
    .filter(li => li.productName && parseFloat(String(li.quantity)) > 0)
    .slice(0, 50)
    .map(li => ({
      productName: String(li.productName).trim().slice(0, 200),
      quantity: Math.max(0.5, parseFloat(String(li.quantity))),
      unitPrice: Math.max(0, parseFloat(String(li.unitPrice)) || 0),
    }));

  if (lineItems.length === 0) {
    res.status(400).json({ error: "At least one valid line item is required" }); return;
  }

  const productSubtotal = lineItems.reduce((s, li) => s + li.quantity * li.unitPrice, 0);
  const grandTotal = productSubtotal + shippingAmount;

  const orderId = randomUUID();
  const code = String(Math.floor(1000 + Math.random() * 9000));

  const shippingAddress = clientShippingAddress && typeof clientShippingAddress === "string"
    ? clientShippingAddress.trim().slice(0, 1000) || null
    : null;

  await db.insert(ordersTable).values({
    id: orderId,
    code,
    telegramUsername: tg,
    status: status as any,
    deliveryMethodId: "",
    deliveryMethod: "Custom",
    deliveryPrice: shippingAmount.toFixed(2) as any,
    vendorShipping: "0.00" as any,
    tip: "0.00" as any,
    productSubtotal: productSubtotal.toFixed(2) as any,
    grandTotal: grandTotal.toFixed(2) as any,
    notes: notes ? String(notes).slice(0, 1000) : null,
    shippingAddress,
    pin,
    groupBuyId: id,
  });

  await db.insert(orderLineItemsTable).values(
    lineItems.map(li => ({
      id: randomUUID(),
      orderId,
      productId: "",
      productName: li.productName,
      quantity: String(li.quantity) as any,
      unitPrice: li.unitPrice.toFixed(2) as any,
      lineTotal: (li.quantity * li.unitPrice).toFixed(2) as any,
    }))
  );

  res.status(201).json({
    id: orderId,
    code,
    telegramUsername: tg,
    status,
    paymentStatus: "unpaid",
    grandTotal,
    productSubtotal,
    deliveryPrice: shippingAmount,
    deliveryMethod: "Custom",
    shippingName: null,
    trackingNumber: null,
    adminNotes: null,
    paymentMethod: "manual",
    paymentScreenshot: null,
    inpostQrCode: null,
    createdAt: new Date().toISOString(),
    lineItems: lineItems.map(li => ({
      productName: li.productName,
      quantity: li.quantity,
      lineTotal: li.quantity * li.unitPrice,
      isOos: false,
    })),
  });
});

// POST /api/organiser/group-buys/:id/test-order — place a test order (PIN-protected)
router.post("/organiser/group-buys/:id/test-order", requireOrganiser, async (req, res): Promise<void> => {
  const id = String(req.params["id"]);

  const [gb] = await db
    .select({ id: groupBuysTable.id, currency: groupBuysTable.currency, testOrderPin: groupBuysTable.testOrderPin })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }
  if (!gb.testOrderPin) { res.status(403).json({ error: "Test orders are not enabled for this group buy. Set a test PIN first." }); return; }

  const { pin, lineItems: clientLineItems, shippingAmount: clientShipping = 0 } = req.body;

  if (!pin || String(pin).trim() !== gb.testOrderPin) {
    res.status(403).json({ error: "Invalid test order PIN" }); return;
  }

  if (!Array.isArray(clientLineItems) || clientLineItems.length === 0) {
    res.status(400).json({ error: "At least one line item is required" }); return;
  }

  const shippingAmount = Math.max(0, parseFloat(String(clientShipping)) || 0);

  const lineItems = (clientLineItems as any[])
    .filter(li => li.productName && parseFloat(String(li.quantity)) > 0)
    .slice(0, 50)
    .map(li => ({
      productName: String(li.productName).trim().slice(0, 200),
      quantity: Math.max(0.5, parseFloat(String(li.quantity))),
      unitPrice: Math.max(0, parseFloat(String(li.unitPrice)) || 0),
    }));

  if (lineItems.length === 0) {
    res.status(400).json({ error: "At least one valid line item is required" }); return;
  }

  const productSubtotal = lineItems.reduce((s, li) => s + li.quantity * li.unitPrice, 0);
  const grandTotal = productSubtotal + shippingAmount;

  const orderId = randomUUID();
  const code = String(Math.floor(1000 + Math.random() * 9000));

  await db.insert(ordersTable).values({
    id: orderId,
    code,
    telegramUsername: "@TEST_ORDER",
    status: "Draft" as any,
    deliveryMethodId: "",
    deliveryMethod: "Custom",
    deliveryPrice: shippingAmount.toFixed(2) as any,
    vendorShipping: "0.00" as any,
    tip: "0.00" as any,
    productSubtotal: productSubtotal.toFixed(2) as any,
    grandTotal: grandTotal.toFixed(2) as any,
    notes: "🧪 TEST ORDER — not a real order",
    pin: "0000",
    groupBuyId: id,
    orderType: "test",
  });

  await db.insert(orderLineItemsTable).values(
    lineItems.map(li => ({
      id: randomUUID(),
      orderId,
      productId: "",
      productName: li.productName,
      quantity: String(li.quantity) as any,
      unitPrice: li.unitPrice.toFixed(2) as any,
      lineTotal: (li.quantity * li.unitPrice).toFixed(2) as any,
    }))
  );

  res.status(201).json({ id: orderId, code, message: "Test order created successfully" });
});

// PATCH /api/organiser/group-buys/:gbId/orders/:orderId — update order fields
router.patch("/organiser/group-buys/:gbId/orders/:orderId", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const gbId = String(req.params["gbId"]);
  const orderId = String(req.params["orderId"]);

  // Verify GB ownership
  const [gb] = await db
    .select({
      id: groupBuysTable.id,
      name: groupBuysTable.name,
      currency: groupBuysTable.currency,
      organiserOrderEditEnabled: groupBuysTable.organiserOrderEditEnabled,
      organiserCanEditStatus: groupBuysTable.organiserCanEditStatus,
      organiserCanEditPaymentStatus: groupBuysTable.organiserCanEditPaymentStatus,
      organiserCanEditTracking: groupBuysTable.organiserCanEditTracking,
      organiserCanEditNotes: groupBuysTable.organiserCanEditNotes,
      organiserCanEditTxId: groupBuysTable.organiserCanEditTxId,
      organiserCanEditQuantities: groupBuysTable.organiserCanEditQuantities,
      adminFeeEnabled: groupBuysTable.adminFeeEnabled,
      adminFeeType: groupBuysTable.adminFeeType,
      adminFeeAmount: groupBuysTable.adminFeeAmount,
      adminFeeLabel: groupBuysTable.adminFeeLabel,
    })
    .from(groupBuysTable)
    .where(gbOwner(req, gbId));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  // Verify order belongs to this GB
  const [order] = await db
    .select({
      id: ordersTable.id,
      telegramUsername: ordersTable.telegramUsername,
      trackingNumber: ordersTable.trackingNumber,
      trackingNumbers: ordersTable.trackingNumbers,
      trackingPackages: ordersTable.trackingPackages,
      trackingDetails: ordersTable.trackingDetails,
      trackingStatus: ordersTable.trackingStatus,
      trackingEvents: ordersTable.trackingEvents,
      trackingLastChecked: ordersTable.trackingLastChecked,
      trackingShippedItems: ordersTable.trackingShippedItems,
      orderType: ordersTable.orderType,
      sharedOrderId: ordersTable.sharedOrderId,
      code: ordersTable.code,
      grandTotal: ordersTable.grandTotal,
      deliveryMethod: ordersTable.deliveryMethod,
      paymentStatus: ordersTable.paymentStatus,
      deliveryPrice: ordersTable.deliveryPrice,
      vendorShipping: ordersTable.vendorShipping,
      tip: ordersTable.tip,
      testingContribution: ordersTable.testingContribution,
      adminFee: ordersTable.adminFee,
      adminFeeLabel: ordersTable.adminFeeLabel,
    })
    .from(ordersTable)
    .where(and(eq(ordersTable.id, orderId), eq(ordersTable.groupBuyId, gbId)));

  if (!order) { res.status(404).json({ error: "Order not found" }); return; }

  const { status, paymentStatus, adminNotes, trackingNumber, trackingNumbers, trackingPackages, expectedTrackingSnapshot, paymentTxHash, paymentTxHashes, lineItems: lineItemUpdates } = req.body as {
    status?: string;
    paymentStatus?: string;
    adminNotes?: string | null;
    trackingNumber?: string | null;
    trackingNumbers?: string[];
    trackingPackages?: unknown;
    expectedTrackingSnapshot?: string;
    paymentTxHash?: string | null;
    paymentTxHashes?: string[];
    // New rows are either a group-buy product (productId) or a custom item typed by the organiser.
    lineItems?: { id?: string; productId?: string; quantity: number; custom?: boolean; productName?: string; unitPrice?: number }[];
  };

  // Optional: ask the customer to pay for products added in this edit.
  let paymentRequest: AddedProductPaymentRequest | null;
  try {
    paymentRequest = parseAddedProductPaymentRequest((req.body as { requestPayment?: unknown }).requestPayment);
  } catch (error) {
    if (error instanceof AddedProductPaymentError) { res.status(400).json({ error: error.message, code: error.code }); return; }
    throw error;
  }
  let paymentRequestPlan: AddedProductPaymentPlan = { requested: false, reason: "no_request" };
  const addedProducts: { productName: string; quantity: number; lineTotal: number }[] = [];

  // Allow payment-status-only changes even when full order editing is disabled,
  // as long as the organiser has payment-status edit permission.
  const isPaymentStatusOnlyChange =
    paymentStatus !== undefined &&
    status === undefined &&
    adminNotes === undefined &&
    trackingNumber === undefined &&
    trackingPackages === undefined &&
    (trackingNumbers === undefined || (Array.isArray(trackingNumbers) && trackingNumbers.length === 0)) &&
    paymentTxHash === undefined &&
    (paymentTxHashes === undefined || (Array.isArray(paymentTxHashes) && paymentTxHashes.length === 0)) &&
    (!lineItemUpdates || !Array.isArray(lineItemUpdates) || lineItemUpdates.length === 0);

  if (!gb.organiserOrderEditEnabled && !(isPaymentStatusOnlyChange && gb.organiserCanEditPaymentStatus)) {
    res.status(403).json({ error: "Order editing is not enabled for this group buy. An admin must enable it first." });
    return;
  }

  const VALID_STATUSES = ["Draft", "Submitted", "Processing", "Shipped", "Completed", "Cancelled"];
  const VALID_PAYMENT_STATUSES = ["unpaid", "pending_confirmation", "confirmed", "failed", "refunded", "test_ready", "test_confirmed"];

  if (status !== undefined && !VALID_STATUSES.includes(status)) {
    res.status(400).json({ error: `Invalid status. Must be one of: ${VALID_STATUSES.join(", ")}` }); return;
  }
  if (paymentStatus !== undefined && !VALID_PAYMENT_STATUSES.includes(paymentStatus)) {
    res.status(400).json({ error: `Invalid paymentStatus. Must be one of: ${VALID_PAYMENT_STATUSES.join(", ")}` }); return;
  }

  const updates: Record<string, unknown> = {};
  let trackingWrite: ReturnType<typeof prepareTrackingWrite> | null = null;
  if (status !== undefined && gb.organiserCanEditStatus) updates.status = status;
  if (paymentStatus !== undefined && gb.organiserCanEditPaymentStatus) {
    updates.paymentStatus = paymentStatus;
    if (paymentStatus === "confirmed") {
      const [existingOrder] = await db.select({ paymentStatus: ordersTable.paymentStatus }).from(ordersTable).where(eq(ordersTable.id, orderId));
      if (existingOrder && existingOrder.paymentStatus !== "confirmed") {
        updates.paymentConfirmedAt = new Date();
        // Clear any amountDue set while order was in test_confirmed state mid-payment
        updates.amountDue = "0.00";
      }
    }
  }
  if (adminNotes !== undefined && gb.organiserCanEditNotes) updates.adminNotes = adminNotes ? String(adminNotes).trim() : null;
  if (gb.organiserCanEditTracking) {
    if (trackingPackages !== undefined || trackingNumbers !== undefined || trackingNumber !== undefined) {
      try {
        trackingWrite = prepareTrackingWrite(order, { trackingPackages, trackingNumbers, trackingNumber, expectedTrackingSnapshot });
        Object.assign(updates, trackingWrite.updates);
      } catch (error) {
        res.status(error instanceof Error && /another writer/.test(error.message) ? 409 : 400)
          .json({ error: error instanceof Error ? error.message : "Invalid tracking update" });
        return;
      }
    }
  }
  if (gb.organiserCanEditTxId) {
    if (paymentTxHashes !== undefined) {
      const cleaned = Array.isArray(paymentTxHashes)
        ? (paymentTxHashes as unknown[]).filter(v => typeof v === "string" && (v as string).trim()).map(v => (v as string).trim().slice(0, 500)).slice(0, 20)
        : [];
      updates.paymentTxHashes = cleaned.length ? cleaned : null;
      updates.paymentTxHash = cleaned[0] ?? null;
    } else if (paymentTxHash !== undefined) {
      updates.paymentTxHash = paymentTxHash ? String(paymentTxHash).trim() : null;
    }
  }

  const hasQuantityMutation = gb.organiserCanEditQuantities && Array.isArray(lineItemUpdates) && lineItemUpdates.length > 0;
  if (Object.keys(updates).length === 0 && !hasQuantityMutation) {
    res.status(400).json({ error: "No fields to update" }); return;
  }

  let updatedLineItems: { id: string; productName: string; quantity: number; unitPrice: number; lineTotal: number; isOos: boolean }[] = [];
  // Keep stock-lock ordering identical to the member edit path. The outer
  // middleware already holds the group-wide money lock while this runs.
  const [activeHalfClaim] = hasQuantityMutation
    ? await db.select({ id: gbHalfKitClaimsTable.id }).from(gbHalfKitClaimsTable).where(and(
      eq(gbHalfKitClaimsTable.orderId, orderId), eq(gbHalfKitClaimsTable.state, "active"),
    )).limit(1) : [];
  if (activeHalfClaim && paymentRequest) {
    res.status(409).json({ error: "Payment requests are not available for an order with an active half-kit claim. Save the products first, then set the balance separately." });
    return;
  }
  const updated = await db.transaction(async tx => {
    if (activeHalfClaim) {
      const [currentOrder] = await tx.select().from(ordersTable).where(and(
        eq(ordersTable.id, orderId), eq(ordersTable.groupBuyId, gbId), isNull(ordersTable.deletedAt),
      ));
      if (!currentOrder) throw new Error("Order not found");
      const currentLines = await tx.select().from(orderLineItemsTable).where(eq(orderLineItemsTable.orderId, orderId));
      const input = organiserHalfKitEditInput(currentOrder, currentLines, req.body);
      const result = await editOrderWithHalfKits(tx, orderId, gbId, input, { allowUnpaidOrdinaryReductions: true });
      // No legacy full repricing or payment/status overwrites on this branch.
      const [saved] = await tx.update(ordersTable).set({
        ...(gb.organiserCanEditNotes && adminNotes !== undefined
          ? { adminNotes: adminNotes ? String(adminNotes).trim() : null } : {}),
        updatedAt: new Date(),
      }).where(refundMutableOrderWhere(eq(ordersTable.id, orderId))).returning();
      if (!saved) throw new RefundMutationBlockedError(orderId);
      updatedLineItems = result.insertedLineItems.map(li => ({
        id: li.id, productName: li.productName, quantity: Number(li.quantity),
        unitPrice: Number(li.unitPrice), lineTotal: Number(li.lineTotal), isOos: li.isOos,
      }));
      return saved;
    }
    // Lock and check the authorized order before any line-item or parent
    // write. This is deliberately one transaction so a raced refund rolls
    // back every item change and the final order update.
    const [lockedOrder] = await tx.select({
      id: ordersTable.id,
      paymentStatus: ordersTable.paymentStatus,
      balancePaymentStatus: ordersTable.balancePaymentStatus,
      amountDue: ordersTable.amountDue,
    })
      .from(ordersTable)
      .where(and(eq(ordersTable.id, orderId), eq(ordersTable.groupBuyId, gbId)))
      .for("update");
    if (!lockedOrder) throw new Error("Order not found");
    await assertNoActiveRefund(tx, orderId);

    // Handle line item quantity updates (and new product additions)
  if (gb.organiserCanEditQuantities && Array.isArray(lineItemUpdates) && lineItemUpdates.length > 0) {
    const existingUpdates = lineItemUpdates.filter(u => u.id);
    const newItemRequests = lineItemUpdates.filter(u => !u.id && u.productId);
    // Custom items: not in this group buy's catalogue, so the organiser supplies the name and price.
    const customItemRequests = lineItemUpdates.filter(u => !u.id && !u.productId && u.custom === true).slice(0, 20);
    for (const item of customItemRequests) {
      const name = typeof item.productName === "string" ? item.productName.trim() : "";
      const price = Number(item.unitPrice), quantity = Number(item.quantity);
      if (!name || name.length > 200 || !Number.isFinite(price) || price < 0 || price > 100000
        || !Number.isFinite(quantity) || quantity <= 0 || quantity > 10000) {
        throw new InvalidCustomItemError();
      }
    }

    // Fetch current line items to get unitPrice
    const currentItems = await tx
      .select({ id: orderLineItemsTable.id, productName: orderLineItemsTable.productName, unitPrice: orderLineItemsTable.unitPrice, isOos: orderLineItemsTable.isOos })
      .from(orderLineItemsTable)
      .where(eq(orderLineItemsTable.orderId, orderId));

    for (const item of currentItems) {
      const update = existingUpdates.find(u => u.id === item.id);
      if (update !== undefined) {
        const parsedQty = parseFloat(String(update.quantity));
        if (parsedQty <= 0 || isNaN(parsedQty)) {
          // qty = 0 means remove the line item
          const deleted = await tx.delete(orderLineItemsTable)
            .where(refundMutableOrderWhere(eq(orderLineItemsTable.id, item.id), orderLineItemsTable.orderId))
            .returning({ id: orderLineItemsTable.id });
          if (deleted.length !== 1) throw new RefundMutationBlockedError(orderId);
          // Don't push to updatedLineItems — item is gone
        } else {
          const newQty = parsedQty;
          const unitPrice = parseFloat(String(item.unitPrice));
          const newLineTotal = parseFloat((newQty * unitPrice).toFixed(2));
          const changed = await tx.update(orderLineItemsTable)
            .set({ quantity: String(newQty) as any, lineTotal: String(newLineTotal) as any })
            .where(refundMutableOrderWhere(eq(orderLineItemsTable.id, item.id), orderLineItemsTable.orderId))
            .returning({ id: orderLineItemsTable.id });
          if (changed.length !== 1) throw new RefundMutationBlockedError(orderId);
          updatedLineItems.push({ id: item.id, productName: item.productName, quantity: newQty, unitPrice, lineTotal: newLineTotal, isOos: item.isOos });
        }
      } else {
        updatedLineItems.push({ id: item.id, productName: item.productName, quantity: parseFloat("0"), unitPrice: parseFloat(String(item.unitPrice)), lineTotal: 0, isOos: item.isOos });
      }
    }

    // Insert new line items (products added by organiser)
    if (newItemRequests.length > 0) {
      const requestedProductIds = newItemRequests.map(r => r.productId!);

      // Fetch product details for requested new items (must belong to this GB)
      const gbProducts = await tx
        .select({
          productId: groupBuyProductsTable.productId,
          priceOverride: groupBuyProductsTable.priceOverride,
          productName: productsTable.name,
          basePrice: productsTable.price,
        })
        .from(groupBuyProductsTable)
        .innerJoin(productsTable, eq(productsTable.id, groupBuyProductsTable.productId))
        .where(and(eq(groupBuyProductsTable.groupBuyId, gbId), inArray(groupBuyProductsTable.productId, requestedProductIds)));

      // Fetch existing productIds on this order to avoid duplicates
      const existingLineItems = await tx
        .select({ productId: orderLineItemsTable.productId })
        .from(orderLineItemsTable)
        .where(eq(orderLineItemsTable.orderId, orderId));
      const existingProductIdSet = new Set(existingLineItems.map(li => li.productId));

      for (const req of newItemRequests) {
        const product = gbProducts.find(p => p.productId === req.productId);
        if (!product) continue; // product not in this GB — skip
        if (existingProductIdSet.has(req.productId!)) continue; // already on order — skip
        const newQty = Math.max(0.5, parseFloat(String(req.quantity)) || 1);
        const unitPrice = parseFloat(String(product.priceOverride ?? product.basePrice));
        const newLineTotal = parseFloat((newQty * unitPrice).toFixed(2));
        const newId = randomUUID();
        await tx.insert(orderLineItemsTable).values({
          id: newId,
          orderId,
          productId: req.productId!,
          productName: product.productName,
          quantity: String(newQty) as any,
          unitPrice: String(unitPrice) as any,
          lineTotal: String(newLineTotal) as any,
          isOos: false,
        });
        updatedLineItems.push({ id: newId, productName: product.productName, quantity: newQty, unitPrice, lineTotal: newLineTotal, isOos: false });
        addedProducts.push({ productName: product.productName, quantity: newQty, lineTotal: newLineTotal });
      }
    }

    for (const item of customItemRequests) {
      const quantity = Math.round(Number(item.quantity) * 100) / 100;
      const unitPrice = Math.round(Number(item.unitPrice) * 100) / 100;
      const lineTotal = parseFloat((quantity * unitPrice).toFixed(2));
      const productName = String(item.productName).trim();
      const newId = randomUUID();
      await tx.insert(orderLineItemsTable).values({
        id: newId, orderId, productId: "", productName,
        quantity: String(quantity) as any, unitPrice: unitPrice.toFixed(2) as any, lineTotal: lineTotal.toFixed(2) as any, isOos: false,
      });
      updatedLineItems.push({ id: newId, productName, quantity, unitPrice, lineTotal, isOos: false });
      addedProducts.push({ productName, quantity, lineTotal });
    }

    // Payment request for the products added above. Judged against the locked
    // row (plus any payment-status change in this same save) so a concurrent
    // balance payment cannot be overwritten.
    paymentRequestPlan = planAddedProductPayment({
      request: paymentRequest,
      paymentStatus: (updates.paymentStatus as string | undefined) ?? lockedOrder.paymentStatus,
      balancePaymentStatus: lockedOrder.balancePaymentStatus,
      currentAmountDue: updates.amountDue !== undefined ? Number(updates.amountDue) : Number(lockedOrder.amountDue ?? 0),
      addedProductsTotal: addedProducts.reduce((sum, item) => sum + item.lineTotal, 0),
    });
    if (paymentRequestPlan.requested) {
      updates.amountDue = paymentRequestPlan.amountDue.toFixed(2);
      updates.balancePaymentStatus = paymentRequestPlan.balancePaymentStatus;
      updates.balanceCryptoQuote = null;
      // Remember what this balance is for, so the organiser can see it next to the amount owed.
      await tx.insert(orderNotesTable).values({
        id: `${BALANCE_NOTE_PREFIX}${randomUUID()}`, orderId, author: username,
        body: balanceNoteBody({
          currency: gb.currency, requestedAmount: paymentRequestPlan.requestedAmount, actor: username,
          items: addedProducts.map(item => ({ name: item.productName, quantity: item.quantity, amount: item.lineTotal })),
        }),
      });
    }

    // Recalculate order totals
    const newProductSubtotal = parseFloat(updatedLineItems.reduce((s, li) => s + li.lineTotal, 0).toFixed(2));
    const extras = parseFloat(String(order.deliveryPrice ?? 0)) + parseFloat(String(order.vendorShipping ?? 0)) + parseFloat(String(order.tip ?? 0)) + parseFloat(String(order.testingContribution ?? 0));

    const { resolvedAdminFee, resolvedAdminFeeLabel } = resolveAdminFeeOnRecompute(order.adminFee, order.adminFeeLabel, gb, newProductSubtotal);

    const newGrandTotal = parseFloat((newProductSubtotal + extras + resolvedAdminFee).toFixed(2));
    updates.productSubtotal = String(newProductSubtotal) as any;
    updates.grandTotal = String(newGrandTotal) as any;
    updates.adminFee = resolvedAdminFee.toFixed(2);
    updates.adminFeeLabel = resolvedAdminFeeLabel;

    // Re-fetch all items with correct current values for response
    const allItems = await tx
      .select({ id: orderLineItemsTable.id, productName: orderLineItemsTable.productName, quantity: orderLineItemsTable.quantity, unitPrice: orderLineItemsTable.unitPrice, lineTotal: orderLineItemsTable.lineTotal, isOos: orderLineItemsTable.isOos })
      .from(orderLineItemsTable)
      .where(eq(orderLineItemsTable.orderId, orderId));
    updatedLineItems = allItems.map(li => ({
      id: li.id,
      productName: li.productName,
      quantity: parseFloat(String(li.quantity)),
      unitPrice: parseFloat(String(li.unitPrice)),
      lineTotal: parseFloat(String(li.lineTotal)),
      isOos: li.isOos,
    }));
  }

  const [updatedRow] = await tx
    .update(ordersTable)
    .set(updates)
    .where(refundMutableOrderWhere(trackingWrite ? and(
      eq(ordersTable.id, orderId),
      unchangedTrackingWriteFields(order),
    ) : eq(ordersTable.id, orderId)))
    .returning({
      id: ordersTable.id,
      code: ordersTable.code,
      status: ordersTable.status,
      paymentStatus: ordersTable.paymentStatus,
      adminNotes: ordersTable.adminNotes,
      trackingNumber: ordersTable.trackingNumber,
      trackingNumbers: ordersTable.trackingNumbers,
      paymentTxHash: ordersTable.paymentTxHash,
      paymentTxHashes: ordersTable.paymentTxHashes,
      grandTotal: ordersTable.grandTotal,
      productSubtotal: ordersTable.productSubtotal,
      amountDue: ordersTable.amountDue,
      balancePaymentStatus: ordersTable.balancePaymentStatus,
    });
  if (!updatedRow) throw new RefundMutationBlockedError(orderId);
  return updatedRow;
  }).catch(error => {
    if (error instanceof AddedProductPaymentError) {
      res.status(409).json({ error: error.message, code: error.code });
      return null;
    }
    if (error instanceof InvalidCustomItemError) {
      res.status(400).json({ error: error.message });
      return null;
    }
    throw error;
  });
  if (!updated) return;

  // Tell the customer about a newly requested payment (only after commit).
  const committedRequest = paymentRequestPlan as AddedProductPaymentPlan;
  if (committedRequest.requested) {
    notifyUser(order.telegramUsername, "payment", addedProductPaymentMessage({
      groupBuyName: gb.name, orderCode: order.code, currency: gb.currency, products: addedProducts,
      requestedAmount: committedRequest.requestedAmount, amountDue: committedRequest.amountDue,
    })).catch(() => {});
    writeLog("payment", "info", "organiser_requested_added_product_payment",
      `Organiser @${username} requested ${committedRequest.requestedAmount.toFixed(2)} for products added to order ${order.code ?? orderId}`,
      { gbId, orderId, requestedAmount: committedRequest.requestedAmount, amountDue: committedRequest.amountDue, mode: paymentRequest?.mode, products: addedProducts },
      (req.ip ?? "unknown") as string,
    ).catch(() => {});
  }

  // Notify customer if tracking number was newly set
  const newTracking = trackingWrite?.updates.trackingNumber as string | null | undefined;
  if (newTracking && trackingWrite?.shouldNotify) {
    notifyUserFromTemplate(
      order.telegramUsername,
      "status",
      "customer_order_shipped",
      { code: order.code, gb_name: `\nGB: <b>${gb.name}</b>`, tracking: formatTrackingNumbersForNotification(getTrackingPackages({ ...order, ...trackingWrite.updates })), username: order.telegramUsername.replace(/^@/, ""), order_total: (gb.currency === "GBP" ? "£" : "$") + String(order.grandTotal ?? ""), delivery: order.deliveryMethod ?? "", payment_status: order.paymentStatus === "confirmed" ? "Paid" : "Unpaid", app_url: process.env["APP_URL"] ?? "https://saltandpeps.co.uk" },
    ).catch(() => {});
  }

  // Notify customer if payment status changed to confirmed
  const newPaymentStatus = paymentStatus ?? order.paymentStatus;
  if (newPaymentStatus === "confirmed" && order.paymentStatus !== "confirmed") {
    const sym = gb.currency === "GBP" ? "£" : "$";
    const _orgPayMethod1 = (() => {
      const tx = (order as any).paymentTxHash as string | null;
      const s = tx ?? "";
      if (s.startsWith("fiat:revolut")) return "Revolut";
      if (s.startsWith("fiat:paypal")) return "PayPal";
      if (s.startsWith("fiat:bank_transfer")) return "Bank transfer";
      if (s.startsWith("anonpay:")) return "AnonPay";
      if (s === "credits") return "Store Credits";
      if (s) return "Crypto";
      return "—";
    })();
    notifyUserFromTemplate(
      order.telegramUsername,
      "payment",
      "customer_payment_confirmed",
      { code: order.code, gb_name: `\nGB: <b>${gb.name}</b>`, username: order.telegramUsername.replace(/^@/, ""), order_total: sym + String(order.grandTotal ?? ""), delivery: order.deliveryMethod ?? "", app_url: process.env["APP_URL"] ?? "https://saltandpeps.co.uk", amount_received: sym + String(order.grandTotal ?? ""), payment_method: _orgPayMethod1 },
    ).catch(() => {});
  }

  res.json({
    ok: true,
    order: {
      ...updated,
      grandTotal: parseFloat(String(updated.grandTotal)),
      productSubtotal: parseFloat(String(updated.productSubtotal)),
      ...("amountDue" in updated ? {
        amountDue: parseFloat(String(updated.amountDue ?? "0")),
        balancePaymentStatus: updated.balancePaymentStatus ?? null,
      } : {}),
      lineItems: updatedLineItems,
    },
    paymentRequest: committedRequest.requested
      ? { requested: true, amount: committedRequest.requestedAmount, amountDue: committedRequest.amountDue }
      : { requested: false, reason: committedRequest.reason },
  });
});

// DELETE /api/organiser/group-buys/:gbId/orders/:orderId — organiser soft-deletes an order in their GB
router.delete("/organiser/group-buys/:gbId/orders/:orderId", requireOrganiser, async (req, res): Promise<void> => {
  const gbId = String(req.params["gbId"]);
  const orderId = String(req.params["orderId"]);

  const [gb] = await db
    .select({ id: groupBuysTable.id, name: groupBuysTable.name, organiserId: groupBuysTable.organiserId, currency: groupBuysTable.currency, organiserCanDeleteOrders: groupBuysTable.organiserCanDeleteOrders })
    .from(groupBuysTable)
    .where(gbOwner(req, gbId));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  if (!gb.organiserCanDeleteOrders) {
    res.status(403).json({ error: "Order deletion is not enabled for this group buy" }); return;
  }

  const [order] = await db
    .select()
    .from(ordersTable)
    .where(and(eq(ordersTable.id, orderId), eq(ordersTable.groupBuyId, gbId), isNull(ordersTable.deletedAt)));

  if (!order) { res.status(404).json({ error: "Order not found" }); return; }

  const deletedLineItems = await db.select().from(orderLineItemsTable).where(eq(orderLineItemsTable.orderId, orderId));

  await db.update(ordersTable)
    .set({ deletedAt: new Date(), deletedBy: "organiser" })
    .where(refundMutableOrderWhere(eq(ordersTable.id, orderId)));

  const organiserId = (req as any).organiser?.telegramUsername ?? gb.organiserId ?? "organiser";

  writeLog("order", "warn", "order_deleted_by_organiser",
    `Organiser ${organiserId} deleted order ${order.code} (${order.telegramUsername}, status: ${order.status}) from GB ${gbId}`,
    {
      orderId: order.id, code: order.code, telegramUsername: order.telegramUsername,
      status: order.status, gbId, organiserId,
      snapshot: { grandTotal: order.grandTotal, lineItems: deletedLineItems.map(li => ({ productName: li.productName, quantity: li.quantity, unitPrice: li.unitPrice })) },
    },
  ).catch(() => {});

  notifyUser(
    order.telegramUsername,
    "status",
    `🗑 <b>Your order has been removed</b>\n\nYour order <b>${order.code}</b> in <b>${escapeHtml(gb.name ?? gbId)}</b> was deleted by the group buy organiser.\n\nIf you think this was a mistake, please contact the organiser directly.`,
  ).catch(() => {});

  res.json({ ok: true });
});

// POST /api/organiser/group-buys/:gbId/orders/:orderId/qr — organiser manually set/clear a QR code
router.post("/organiser/group-buys/:gbId/orders/:orderId/qr", requireOrganiser, async (req, res): Promise<void> => {
  const gbId = String(req.params["gbId"]);
  const orderId = String(req.params["orderId"]);

  const [gb] = await db
    .select({ id: groupBuysTable.id })
    .from(groupBuysTable)
    .where(gbOwner(req, gbId));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const [order] = await db
    .select({ id: ordersTable.id, code: ordersTable.code })
    .from(ordersTable)
    .where(and(eq(ordersTable.id, orderId), eq(ordersTable.groupBuyId, gbId)));

  if (!order) { res.status(404).json({ error: "Order not found" }); return; }

  const { courier, qrCode } = req.body as { courier?: string; qrCode?: string | null };

  if (!courier || !["inpost", "royal-mail"].includes(String(courier))) {
    res.status(400).json({ error: "courier must be 'inpost' or 'royal-mail'" });
    return;
  }

  if (qrCode !== null && qrCode !== undefined) {
    if (typeof qrCode !== "string") { res.status(400).json({ error: "qrCode must be a string or null" }); return; }
    if (!/^data:(image\/(png|jpeg|gif|webp)|application\/pdf);base64,/.test(qrCode)) {
      res.status(400).json({ error: "File must be a PNG, JPEG, or PDF" });
      return;
    }
    if (qrCode.length > 14_000_000) {
      res.status(400).json({ error: "File is too large. Maximum size is 10 MB." });
      return;
    }
  }

  const field = courier === "inpost" ? "inpostQrCode" : "royalMailQrCode";
  await db.update(ordersTable)
    .set({ [field]: qrCode ?? null })
    .where(refundMutableOrderWhere(eq(ordersTable.id, orderId)));

  res.json({ ok: true });
});

// POST /api/organiser/group-buys/:gbId/orders/:orderId/confirm-payment — confirm a pending PayPal/Revolut payment
router.post("/organiser/group-buys/:gbId/orders/:orderId/confirm-payment", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const gbId = String(req.params["gbId"]);
  const orderId = String(req.params["orderId"]);

  const [gb] = await db
    .select({ id: groupBuysTable.id, name: groupBuysTable.name })
    .from(groupBuysTable)
    .where(gbOwner(req, gbId));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const [order] = await db
    .select({ id: ordersTable.id, telegramUsername: ordersTable.telegramUsername, paymentStatus: ordersTable.paymentStatus, code: ordersTable.code, grandTotal: ordersTable.grandTotal, deliveryMethod: ordersTable.deliveryMethod })
    .from(ordersTable)
    .where(and(eq(ordersTable.id, orderId), eq(ordersTable.groupBuyId, gbId)));

  if (!order) { res.status(404).json({ error: "Order not found" }); return; }

  if (order.paymentStatus !== "pending_confirmation") {
    res.status(400).json({ error: "Order is not awaiting payment confirmation" });
    return;
  }

  await db
    .update(ordersTable)
    .set({ paymentStatus: "confirmed", paymentRejectionReason: null, paymentConfirmedAt: new Date() })
    .where(refundMutableOrderWhere(eq(ordersTable.id, orderId)));

  writeLog("change", "info", "payment_confirmed", `Organiser @${username} confirmed payment for order #${order.code}`, { orderId, gbId, username }).catch(() => {});

  const _orgPayMethod2 = (() => {
    const tx = (order as any).paymentTxHash as string | null;
    const s = tx ?? "";
    if (s.startsWith("fiat:revolut")) return "Revolut";
    if (s.startsWith("fiat:paypal")) return "PayPal";
    if (s.startsWith("fiat:bank_transfer")) return "Bank transfer";
    if (s.startsWith("anonpay:")) return "AnonPay";
    if (s === "credits") return "Store Credits";
    if (s) return "Crypto";
    return "—";
  })();
  notifyUserFromTemplate(
    order.telegramUsername,
    "payment",
    "customer_payment_confirmed",
    { code: order.code, gb_name: `\nGB: <b>${gb.name}</b>`, username: order.telegramUsername.replace(/^@/, ""), order_total: "£" + String(order.grandTotal ?? ""), delivery: order.deliveryMethod ?? "", app_url: process.env["APP_URL"] ?? "https://saltandpeps.co.uk", amount_received: "£" + String(order.grandTotal ?? ""), payment_method: _orgPayMethod2 },
  ).catch(() => {});

  res.json({ ok: true, paymentStatus: "confirmed" });
});

// POST /api/organiser/group-buys/:gbId/orders/:orderId/send-message — send custom Telegram message to order customer
router.post("/organiser/group-buys/:gbId/orders/:orderId/send-message", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const gbId = String(req.params["gbId"]);
  const orderId = String(req.params["orderId"]);

  const [gb] = await db
    .select({ id: groupBuysTable.id, name: groupBuysTable.name })
    .from(groupBuysTable)
    .where(gbOwner(req, gbId));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const [order] = await db
    .select({ id: ordersTable.id, telegramUsername: ordersTable.telegramUsername, code: ordersTable.code })
    .from(ordersTable)
    .where(and(eq(ordersTable.id, orderId), eq(ordersTable.groupBuyId, gbId)));

  if (!order) { res.status(404).json({ error: "Order not found" }); return; }

  const { message } = req.body as { message?: string };
  if (!message || typeof message !== "string" || !message.trim()) {
    res.status(400).json({ error: "Message is required" }); return;
  }

  const text = message.trim().slice(0, 2000);
  const fullText = `📦 <b>Message from GB Organiser</b>\n<b>Group Buy:</b> ${escapeHtml(gb.name)}\n<b>Organiser:</b> @${escapeHtml(username)}\n<b>Order:</b> #${escapeHtml(order.code)}\n\n${escapeHtml(text)}`;

  await notifyUser(order.telegramUsername, "status", fullText);

  writeLog("change", "info", "organiser_message_sent", `Organiser @${username} sent message to order #${order.code}`, { orderId, gbId, username }).catch(() => {});

  res.json({ ok: true });
});

// POST /api/organiser/group-buys/:gbId/orders/:orderId/reject-payment — reject a pending PayPal/Revolut payment
router.post("/organiser/group-buys/:gbId/orders/:orderId/reject-payment", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const gbId = String(req.params["gbId"]);
  const orderId = String(req.params["orderId"]);
  const { reason } = req.body;

  const [gb] = await db
    .select({ id: groupBuysTable.id, name: groupBuysTable.name })
    .from(groupBuysTable)
    .where(gbOwner(req, gbId));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const [order] = await db
    .select({ id: ordersTable.id, telegramUsername: ordersTable.telegramUsername, paymentStatus: ordersTable.paymentStatus, code: ordersTable.code })
    .from(ordersTable)
    .where(and(eq(ordersTable.id, orderId), eq(ordersTable.groupBuyId, gbId)));

  if (!order) { res.status(404).json({ error: "Order not found" }); return; }

  if (order.paymentStatus !== "pending_confirmation") {
    res.status(400).json({ error: "Order is not awaiting payment confirmation" });
    return;
  }

  const rejectionReason = reason && typeof reason === "string" ? reason.trim() : null;

  await db
    .update(ordersTable)
    .set({ paymentStatus: "unpaid", paymentRejectionReason: rejectionReason, paymentTxHash: null })
    .where(refundMutableOrderWhere(eq(ordersTable.id, orderId)));

  writeLog("change", "info", "payment_rejected", `Organiser @${username} rejected payment for order #${order.code}`, { orderId, gbId, username, reason: rejectionReason }).catch(() => {});

  res.json({ ok: true, paymentStatus: "unpaid", reason: rejectionReason });
});

// GET /api/organiser/pending-payment-confirmations — list all orders awaiting payment confirmation across all organiser's GBs
router.get("/organiser/pending-payment-confirmations", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;

  const gbs = await db
    .select({ id: groupBuysTable.id, name: groupBuysTable.name, currency: groupBuysTable.currency, organiserPayments: groupBuysTable.organiserPayments })
    .from(groupBuysTable)
    .where(gbOwner(req));

  if (gbs.length === 0) { res.json([]); return; }

  const gbIds = gbs.map(g => g.id);
  const gbMap = new Map(gbs.map(g => [g.id, g]));

  const orders = await db
    .select({
      id: ordersTable.id,
      code: ordersTable.code,
      telegramUsername: ordersTable.telegramUsername,
      grandTotal: ordersTable.grandTotal,
      paymentStatus: ordersTable.paymentStatus,
      groupBuyId: ordersTable.groupBuyId,
      paymentScreenshot: ordersTable.paymentScreenshot,
      paymentTxHash: ordersTable.paymentTxHash,
      testPaymentTxHash: ordersTable.testPaymentTxHash,
      paymentTestAmount: ordersTable.paymentTestAmount,
      createdAt: ordersTable.createdAt,
    })
    .from(ordersTable)
    .where(and(
      eq(ordersTable.paymentStatus, "pending_confirmation"),
      sql`${ordersTable.groupBuyId} = ANY(ARRAY[${sql.join(gbIds.map(id => sql`${id}`), sql`, `)}]::text[])`,
      isNull(ordersTable.deletedAt),
    ))
    .orderBy(desc(ordersTable.createdAt));

  res.json(orders.map(o => {
    const gb = gbMap.get(o.groupBuyId ?? "");
    const txHash = o.paymentTxHash ?? null;
    let paymentMethod = "manual";
    if (txHash?.startsWith("anonpay:")) paymentMethod = "anonpay";
    else if (txHash === "fiat:revolut") paymentMethod = "revolut";
    else if (txHash === "fiat:paypal") paymentMethod = "paypal";
    else if (txHash === "fiat:bank_transfer") paymentMethod = "bank_transfer";
    return {
      id: o.id,
      code: o.code,
      telegramUsername: o.telegramUsername,
      grandTotal: parseFloat(String(o.grandTotal)),
      paymentStatus: o.paymentStatus,
      groupBuyId: o.groupBuyId,
      gbName: gb?.name ?? "Unknown",
      gbCurrency: gb?.currency ?? "GBP",
      paymentMethod,
      paymentScreenshot: o.paymentScreenshot ?? null,
      paymentTxHash: txHash,
      testPaymentTxHash: o.testPaymentTxHash ?? null,
      paymentTestAmount: o.paymentTestAmount != null ? parseFloat(String(o.paymentTestAmount)) : null,
      createdAt: (o.createdAt as Date).toISOString(),
    };
  }));
});

// GET /api/organiser/group-buys/:id/pnl — P&L summary
router.get("/organiser/group-buys/:id/pnl", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);

  const [gb] = await db
    .select({ id: groupBuysTable.id, name: groupBuysTable.name, pnlCosts: groupBuysTable.pnlCosts })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  // Aggregate confirmed orders revenue
  const orders = await db
    .select({
      id: ordersTable.id,
      grandTotal: ordersTable.grandTotal,
      productSubtotal: ordersTable.productSubtotal,
      deliveryPrice: ordersTable.deliveryPrice,
      paymentStatus: ordersTable.paymentStatus,
      status: ordersTable.status,
    })
    .from(ordersTable)
    .where(and(eq(ordersTable.groupBuyId, id), isNull(ordersTable.deletedAt)));

  const allOrders = orders.length;
  const confirmedOrders = orders.filter(o => o.paymentStatus === "confirmed");
  const totalRevenue = confirmedOrders.reduce((sum, o) => sum + parseFloat(String(o.grandTotal)), 0);
  const productRevenue = confirmedOrders.reduce((sum, o) => sum + parseFloat(String(o.productSubtotal)), 0);
  const deliveryRevenue = confirmedOrders.reduce((sum, o) => sum + parseFloat(String(o.deliveryPrice)), 0);

  // Per-product breakdown via line items
  const confirmedIds = confirmedOrders.map(o => o.id);
  const lineItems = confirmedIds.length > 0
    ? await db
        .select({
          productName: orderLineItemsTable.productName,
          quantity: orderLineItemsTable.quantity,
          lineTotal: orderLineItemsTable.lineTotal,
          orderId: orderLineItemsTable.orderId,
        })
        .from(orderLineItemsTable)
        .where(sql`${orderLineItemsTable.orderId} = ANY(ARRAY[${sql.join(confirmedIds.map(oid => sql`${oid}`), sql`, `)}]::text[])`)
    : [];

  const productBreakdown: Record<string, { qty: number; revenue: number }> = {};
  for (const li of lineItems) {
    if (!productBreakdown[li.productName]) productBreakdown[li.productName] = { qty: 0, revenue: 0 };
    productBreakdown[li.productName].qty += parseFloat(String(li.quantity));
    productBreakdown[li.productName].revenue += parseFloat(String(li.lineTotal));
  }

  // pnlCosts is now JSONB — direct object access
  const costs = (gb.pnlCosts ?? {}) as {
    materials?: number;
    lab?: number;
    shipping?: number;
    misc?: number;
    platformFee?: number;
    notes?: string;
  };

  const totalCosts = (costs.materials ?? 0) + (costs.lab ?? 0) + (costs.shipping ?? 0) + (costs.misc ?? 0) + (costs.platformFee ?? 0);
  const grossProfit = totalRevenue - totalCosts;
  const margin = totalRevenue > 0 ? (grossProfit / totalRevenue) * 100 : 0;

  res.json({
    gbId: id,
    gbName: gb.name,
    orders: {
      total: allOrders,
      confirmed: confirmedOrders.length,
    },
    revenue: {
      total: parseFloat(totalRevenue.toFixed(2)),
      products: parseFloat(productRevenue.toFixed(2)),
      delivery: parseFloat(deliveryRevenue.toFixed(2)),
    },
    costs: {
      materials: costs.materials ?? 0,
      lab: costs.lab ?? 0,
      shipping: costs.shipping ?? 0,
      misc: costs.misc ?? 0,
      platformFee: costs.platformFee ?? 0,
      total: parseFloat(totalCosts.toFixed(2)),
      notes: costs.notes ?? null,
    },
    profit: {
      gross: parseFloat(grossProfit.toFixed(2)),
      marginPct: parseFloat(margin.toFixed(1)),
    },
    productBreakdown: Object.entries(productBreakdown).map(([name, d]) => ({
      name,
      totalQty: parseFloat(d.qty.toFixed(2)),
      totalRevenue: parseFloat(d.revenue.toFixed(2)),
    })).sort((a, b) => b.totalRevenue - a.totalRevenue),
  });
});

// PUT /api/organiser/group-buys/:id/pnl-costs — record cost inputs
router.put("/organiser/group-buys/:id/pnl-costs", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);

  const [gb] = await db
    .select({ id: groupBuysTable.id })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const { materials, lab, shipping, misc, platformFee, notes } = req.body as {
    materials?: number | null;
    lab?: number | null;
    shipping?: number | null;
    misc?: number | null;
    platformFee?: number | null;
    notes?: string | null;
  };

  const costs = {
    materials: materials != null ? parseFloat(String(materials)) : undefined,
    lab: lab != null ? parseFloat(String(lab)) : undefined,
    shipping: shipping != null ? parseFloat(String(shipping)) : undefined,
    misc: misc != null ? parseFloat(String(misc)) : undefined,
    platformFee: platformFee != null ? parseFloat(String(platformFee)) : undefined,
    notes: notes ? String(notes).trim() : undefined,
  };

  await db
    .update(groupBuysTable)
    .set({ pnlCosts: costs })
    .where(eq(groupBuysTable.id, id));

  res.json({ ok: true, pnlCosts: costs });
});

// ─── GET /api/organiser/group-buys/:id/summary ────────────────────────────────
// Aggregated product summary for an organiser's own GB
router.get("/organiser/group-buys/:id/summary", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);

  const [gb] = await db
    .select({ id: groupBuysTable.id })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const statusFilter = req.query.status as string | undefined;
  const paymentStatusFilter = req.query.paymentStatus as string | undefined;

  let orders = await db.select().from(ordersTable).where(and(eq(ordersTable.groupBuyId, id), isNull(ordersTable.deletedAt)));
  if (statusFilter && statusFilter !== "all") {
    orders = orders.filter((o) => o.status === statusFilter);
  }
  if (paymentStatusFilter && paymentStatusFilter !== "all") {
    if (paymentStatusFilter === "paid") {
      orders = orders.filter((o) => o.paymentStatus === "confirmed");
    } else if (paymentStatusFilter === "unpaid") {
      orders = orders.filter((o) => o.paymentStatus !== "confirmed");
    } else {
      orders = orders.filter((o) => o.paymentStatus === paymentStatusFilter);
    }
  }

  if (orders.length === 0) { res.json([]); return; }

  const orderIds = orders.map((o) => o.id);
  const lineItems = await db
    .select()
    .from(orderLineItemsTable)
    .where(inArray(orderLineItemsTable.orderId, orderIds));

  const map = new Map<string, { productId: string; productName: string; totalQty: number; unitPrice: number; totalValue: number; orderCount: number }>();
  for (const li of lineItems) {
    const key = li.productName;
    const existing = map.get(key) ?? { productId: li.productId, productName: li.productName, totalQty: 0, unitPrice: parseFloat(String(li.unitPrice)), totalValue: 0, orderCount: 0 };
    existing.totalQty += parseFloat(String(li.quantity));
    existing.totalValue += parseFloat(String(li.lineTotal));
    existing.orderCount += 1;
    map.set(key, existing);
  }

  res.json(
    Array.from(map.values())
      .map((item) => ({ ...item, totalQty: parseFloat(item.totalQty.toFixed(2)), totalValue: parseFloat(item.totalValue.toFixed(2)) }))
      .sort((a, b) => b.totalValue - a.totalValue)
  );
});

// ─── GET /api/organiser/group-buys/:id/summary/breakdown ──────────────────────
router.get("/organiser/group-buys/:id/summary/breakdown", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);
  const productName = req.query.productName as string | undefined;
  const statusFilter = req.query.status as string | undefined;
  const paymentStatusFilter = req.query.paymentStatus as string | undefined;

  if (!productName) { res.status(400).json({ error: "productName is required" }); return; }

  const [gb] = await db
    .select({ id: groupBuysTable.id })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  let orders = await db.select().from(ordersTable).where(and(eq(ordersTable.groupBuyId, id), isNull(ordersTable.deletedAt)));
  if (statusFilter && statusFilter !== "all") {
    orders = orders.filter((o) => o.status === statusFilter);
  }
  if (paymentStatusFilter && paymentStatusFilter !== "all") {
    if (paymentStatusFilter === "paid") {
      orders = orders.filter((o) => o.paymentStatus === "confirmed");
    } else if (paymentStatusFilter === "unpaid") {
      orders = orders.filter((o) => o.paymentStatus !== "confirmed");
    } else {
      orders = orders.filter((o) => o.paymentStatus === paymentStatusFilter);
    }
  }

  if (orders.length === 0) { res.json([]); return; }

  const orderIds = orders.map((o) => o.id);
  const lineItems = await db
    .select()
    .from(orderLineItemsTable)
    .where(inArray(orderLineItemsTable.orderId, orderIds));

  const orderMap = new Map(orders.map((o) => [o.id, o]));
  const breakdown = lineItems
    .filter((li) => li.productName === productName)
    .map((li) => {
      const order = orderMap.get(li.orderId);
      return {
        orderId: li.orderId,
        orderCode: order?.code ?? "?",
        telegramUsername: order?.telegramUsername ?? "?",
        quantity: parseFloat(String(li.quantity)),
        unitPrice: parseFloat(String(li.unitPrice)),
        lineTotal: parseFloat(String(li.lineTotal)),
        orderStatus: order?.status ?? "?",
        paymentStatus: order?.paymentStatus ?? "unpaid",
        notes: order?.notes ?? null,
      };
    })
    .sort((a, b) => a.telegramUsername.localeCompare(b.telegramUsername));

  res.json(breakdown);
});

// ─── Standalone Product Routes (/api/organiser/products) ──────────────────────
// These allow managing all organiser products independent of a specific GB context.

// GET /api/organiser/products — list ALL products created by this organiser
router.get("/organiser/products", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;

  const rows = await db
    .select()
    .from(productsTable)
    .where(eq(productsTable.organiserId, username))
    .orderBy(desc(productsTable.createdAt));

  res.json(rows.map(r => ({
    ...r,
    price: parseFloat(String(r.price)),
  })));
});

// GET /api/organiser/products/:productId — get single product
router.get("/organiser/products/:productId", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const productId = String(req.params["productId"]);

  const [product] = await db
    .select()
    .from(productsTable)
    .where(and(eq(productsTable.id, productId), eq(productsTable.organiserId, username)));

  if (!product) { res.status(404).json({ error: "Product not found" }); return; }
  res.json({ ...product, price: parseFloat(String(product.price)) });
});

// PUT /api/organiser/products/:productId — update product
router.put("/organiser/products/:productId", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const productId = String(req.params["productId"]);

  const [existing] = await db
    .select({ id: productsTable.id })
    .from(productsTable)
    .where(and(eq(productsTable.id, productId), eq(productsTable.organiserId, username)));

  if (!existing) { res.status(404).json({ error: "Product not found" }); return; }

  const { name, price, category, stock, active, mgSize, vendor, halfKitEnabled } = req.body;
  const updates: Record<string, unknown> = {};
  if (name !== undefined) updates.name = String(name).trim();
  if (price !== undefined) {
    const p = parseFloat(String(price));
    if (isNaN(p) || p < 0) { res.status(400).json({ error: "price must be non-negative" }); return; }
    updates.price = p.toFixed(2);
  }
  if (category !== undefined) updates.category = category ? String(category).trim() : null;
  if (mgSize !== undefined) updates.mgSize = mgSize ? String(mgSize).trim() : null;
  if (stock !== undefined) updates.stock = stock != null ? parseInt(String(stock)) : null;
  if (active !== undefined) updates.active = Boolean(active);
  if (vendor !== undefined) {
    const newVendor = vendor ? String(vendor).trim() : null;
    // Vendor restriction check
    const [orgAccount] = await db
      .select({ organiserAllowedVendors: accountsTable.organiserAllowedVendors })
      .from(accountsTable)
      .where(eq(accountsTable.telegramUsername, username));
    const allowedVendors = orgAccount?.organiserAllowedVendors ?? null;
    if (allowedVendors !== null && newVendor) {
      if (!allowedVendors.map(v => v.toLowerCase()).includes(newVendor.toLowerCase())) {
        res.status(403).json({ error: `Vendor "${newVendor}" is not in your allowed vendor list. Allowed: ${allowedVendors.length ? allowedVendors.join(", ") : "(none)"}` });
        return;
      }
    }
    updates.vendor = newVendor;
  }
  if (halfKitEnabled !== undefined) updates.halfKitEnabled = Boolean(halfKitEnabled);

  if (Object.keys(updates).length === 0) { res.status(400).json({ error: "No fields to update" }); return; }

  const [updated] = await db
    .update(productsTable)
    .set(updates)
    .where(eq(productsTable.id, productId))
    .returning();

  res.json({ ...updated, price: parseFloat(String(updated.price)) });
});

// DELETE /api/organiser/products/:productId — delete product (and any GB links)
router.delete("/organiser/products/:productId", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const productId = String(req.params["productId"]);

  const [existing] = await db
    .select({ id: productsTable.id })
    .from(productsTable)
    .where(and(eq(productsTable.id, productId), eq(productsTable.organiserId, username)));

  if (!existing) { res.status(404).json({ error: "Product not found" }); return; }

  // Remove from all GB product links first
  await db.delete(groupBuyProductsTable).where(eq(groupBuyProductsTable.productId, productId));

  // Then delete the product
  await db.delete(productsTable).where(eq(productsTable.id, productId));

  res.json({ ok: true });
});

// POST /api/organiser/products/import-csv — bulk import products from JSON rows
// Body: { rows: [{ name, price, category?, stock? }], groupBuyId?: string }
router.post("/organiser/products/import-csv", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const { rows, groupBuyId, vendor: bodyVendor } = req.body as {
    rows: { name: string; price: number; category?: string; stock?: number }[];
    groupBuyId?: string;
    vendor?: string;
  };

  if (!Array.isArray(rows) || rows.length === 0) {
    res.status(400).json({ error: "rows must be a non-empty array" });
    return;
  }

  let gbManufacturer: string | null = null;
  if (groupBuyId) {
    const [gb] = await db
      .select({ id: groupBuysTable.id, manufacturer: groupBuysTable.manufacturer })
      .from(groupBuysTable)
      .where(gbOwner(req, groupBuyId));
    if (!gb) { res.status(404).json({ error: "Group buy not found or not owned by you" }); return; }
    gbManufacturer = gb.manufacturer;
  }

  // Validate all rows
  const invalid: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const name = typeof row.name === "string" ? row.name.trim() : "";
    const price = parseFloat(String(row.price));
    if (!name || isNaN(price) || price < 0) invalid.push(i + 1);
  }
  if (invalid.length > 0) {
    res.status(400).json({ error: `Rows ${invalid.join(", ")} are missing or invalid name or price.` });
    return;
  }

  let created = 0;
  for (const row of rows) {
    const name = (row.name as string).trim();
    const price = parseFloat(String(row.price));
    const productId = randomUUID();

    const resolvedVendor = bodyVendor?.trim() || gbManufacturer;
    if (!resolvedVendor) {
      res.status(400).json({ error: "vendor is required — provide it explicitly or set a manufacturer on the group buy" });
      return;
    }
    await db.insert(productsTable).values({
      id: productId,
      name,
      vendor: resolvedVendor,
      price: price.toFixed(2),
      active: true,
      category: row.category ? String(row.category).trim() : null,
      sourceGroupBuyId: groupBuyId ?? null,
      organiserId: username,
      stock: row.stock != null ? parseInt(String(row.stock)) : null,
    });

    if (groupBuyId) {
      await db.insert(groupBuyProductsTable).values({
        id: randomUUID(),
        groupBuyId,
        productId,
        active: true,
      });
    }

    created++;
  }

  res.status(201).json({ ok: true, created });
});

// POST /api/organiser/products/import-image — AI extract products from PDF/image
// Body: { fileBase64: string, mimeType: string, groupBuyId?: string, previewOnly?: boolean }
// Returns: { products: [{ name, price, category? }] } for review before confirming import
router.post("/organiser/products/import-image", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const { fileBase64, mimeType, groupBuyId } = req.body as {
    fileBase64?: string;
    mimeType?: string;
    groupBuyId?: string;
  };

  if (!fileBase64 || !mimeType) {
    res.status(400).json({ error: "fileBase64 and mimeType are required" });
    return;
  }

  const ALLOWED_MIMES = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp", "image/gif"]);
  if (!ALLOWED_MIMES.has(mimeType)) {
    res.status(400).json({ error: "mimeType must be a PDF or image type" });
    return;
  }

  if (fileBase64.length > 28 * 1024 * 1024) {
    res.status(413).json({ error: "File too large (max 20 MB)" });
    return;
  }

  // Validate target GB belongs to this organiser (if provided)
  if (groupBuyId) {
    const [gb] = await db
      .select({ id: groupBuysTable.id })
      .from(groupBuysTable)
      .where(gbOwner(req, groupBuyId));
    if (!gb) { res.status(404).json({ error: "Group buy not found or not owned by you" }); return; }
  }

  const PRODUCT_EXTRACT_PROMPT = `You are analyzing a document (price list, product catalog, PDF, or image) to extract product information.

Extract all products/items and their prices. Return a JSON array with this exact format:
[
  { "name": "Product Name", "mgSize": "5mg", "unitCount": "10 vials", "price": 9.99, "category": "peptide" },
  ...
]

Rules:
- name: Product name WITHOUT the mg/unit size (e.g. "BPC-157", not "BPC-157 5mg")
- mgSize: The weight/dosage ONLY — a number followed by mcg, mg, g, or iu (e.g. "500mcg", "5mg", "10g", "100iu"). No other units allowed. Strip any packaging info like "x10 vials", "10 vials", "kit", "×5", etc. — only keep the weight/dosage. Omit this field entirely if the size is not in mcg, mg, g, or iu.
- unitCount: The quantity of units — a number followed by vials, pills, caps, tablets, or ampoules (e.g. "10 vials", "100 pills", "60 caps"). Omit if not present.
- price: Numeric price only (no currency symbols). Use the primary/sale price if multiple.
- category: Best guess from: "peptide", "aas", "pill", "sarm", "other". Can be omitted if unclear.
- Include ALL products found in the document.
- If a product has no clear price, omit it.
- Return ONLY the JSON array, no markdown, no extra text.`;

  try {
    // Strip data URI prefix if present
    const rawBase64 = fileBase64.replace(/^data:[^;]+;base64,/, "");

    const response = await gemini.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [{
        role: "user",
        parts: [
          { text: PRODUCT_EXTRACT_PROMPT },
          { inlineData: { mimeType, data: rawBase64 } },
        ],
      }],
      config: { temperature: 0.1, maxOutputTokens: 65535, thinkingConfig: { thinkingBudget: 0 } },
    });

    const text = (response.text ?? "").trim();
    const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

    let products: { name: string; price: number; category?: string; mgSize?: string; unitCount?: string }[] = [];
    try {
      const parsed = JSON.parse(cleaned);
      if (Array.isArray(parsed)) {
        products = parsed
          .filter((p: unknown) => typeof p === "object" && p !== null)
          .map((p: unknown) => {
            const item = p as Record<string, unknown>;
            return {
              name: String(item.name ?? "").trim(),
              price: parseFloat(String(item.price ?? "0")),
              category: item.category ? String(item.category).trim() : undefined,
              mgSize: item.mgSize ? String(item.mgSize).trim() : undefined,
              unitCount: item.unitCount ? String(item.unitCount).trim() : undefined,
            };
          })
          .filter(p => p.name && !isNaN(p.price) && p.price >= 0);
      }
    } catch {
      products = [];
    }

    res.json({ products, count: products.length });
  } catch (err) {
    console.error("[organiser:import-image] Gemini error:", err);
    res.status(500).json({ error: "Failed to extract products from file" });
  }
});

// ──────────────────────────────────────────────────────────────────────────
// GET /api/organiser/group-buys/:id/products-catalog — products for parcel item picker
router.get("/organiser/group-buys/:id/products-catalog", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);
  const gb = await db.query.groupBuysTable.findFirst({ where: gbOwner(req, id) });
  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }
  const rows = await db
    .select({ id: productsTable.id, name: productsTable.name })
    .from(productsTable)
    .innerJoin(groupBuyProductsTable, eq(groupBuyProductsTable.productId, productsTable.id))
    .where(eq(groupBuyProductsTable.groupBuyId, id));
  res.json(rows);
});

// PARCEL MANAGEMENT
// ──────────────────────────────────────────────────────────────────────────

// GET /api/organiser/group-buys/:id/parcels
router.get("/organiser/group-buys/:id/parcels", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);
  const gb = await db.query.groupBuysTable.findFirst({ where: gbOwner(req, id) });
  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }
  const parcels = await db.select().from(gbParcelsTable).where(eq(gbParcelsTable.groupBuyId, id)).orderBy(desc(gbParcelsTable.createdAt));
  res.json(parcels);
});

// POST /api/organiser/group-buys/:id/parcels
router.post("/organiser/group-buys/:id/parcels", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);
  const gb = await db.query.groupBuysTable.findFirst({ where: gbOwner(req, id) });
  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }
  const { label, carrier, trackingNumber, notes, items, trackingUrl, trackingParams, cachedEvents } = req.body;
  if (!label || !trackingNumber) { res.status(400).json({ error: "label and trackingNumber are required" }); return; }
  let safeTrackingUrl: string | null = null;
  if (trackingUrl) {
    try { const u = new URL(String(trackingUrl).trim()); if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("bad scheme"); safeTrackingUrl = u.href; } catch { res.status(400).json({ error: "trackingUrl must be a valid http/https URL" }); return; }
  }
  const newParcelId = `parcel-${randomUUID().split("-")[0]}`;
  let destination: string | null | undefined;
  try { destination = await validateParcelDestination(id, req.body.reshipperUsername); }
  catch (error) { res.status(400).json({ error: (error as Error).message }); return; }
  const [parcel] = await db.insert(gbParcelsTable).values({
    id: newParcelId, groupBuyId: id,
    reshipperUsername: destination ?? null,
    label: String(label).trim(),
    carrier: carrier ? String(carrier).trim() : "Auto",
    trackingNumber: String(trackingNumber).trim(),
    notes: notes ? String(notes).trim() : null,
    items: Array.isArray(items) ? items : [],
    status: "pending",
    trackingUrl: safeTrackingUrl,
    trackingParams: trackingParams && typeof trackingParams === "object" ? trackingParams : null,
    cachedEvents: Array.isArray(cachedEvents) ? cachedEvents : [],
  }).returning();
  res.status(201).json(parcel);
});

// PATCH /api/organiser/group-buys/:gbId/parcels/:parcelId
router.patch("/organiser/group-buys/:gbId/parcels/:parcelId", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const gbId = String(req.params["gbId"]);
  const parcelId = String(req.params["parcelId"]);
  const gb = await db.query.groupBuysTable.findFirst({ where: gbOwner(req, gbId) });
  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }
  const { label, carrier, trackingNumber, status, notes, items, trackingUrl, trackingParams, cachedEvents } = req.body;
  const updates: Record<string, unknown> = {};
  try {
    const destination = await validateParcelDestination(gbId, req.body.reshipperUsername);
    if (destination !== undefined) updates.reshipperUsername = destination;
  } catch (error) { res.status(400).json({ error: (error as Error).message }); return; }
  if (label !== undefined) updates.label = String(label).trim();
  if (carrier !== undefined) updates.carrier = String(carrier).trim();
  if (trackingNumber !== undefined) updates.trackingNumber = String(trackingNumber).trim();
  if (status !== undefined) updates.status = String(status);
  if (notes !== undefined) updates.notes = notes ? String(notes).trim() : null;
  if (items !== undefined) updates.items = Array.isArray(items) ? items : [];
  if (trackingUrl !== undefined) {
    if (trackingUrl) {
      try { const u = new URL(String(trackingUrl).trim()); if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("bad scheme"); updates.trackingUrl = u.href; } catch { res.status(400).json({ error: "trackingUrl must be a valid http/https URL" }); return; }
    } else { updates.trackingUrl = null; }
  }
  if (trackingParams !== undefined) updates.trackingParams = trackingParams && typeof trackingParams === "object" ? trackingParams : null;
  if (cachedEvents !== undefined) updates.cachedEvents = Array.isArray(cachedEvents) ? cachedEvents : [];
  const [updated] = await db.update(gbParcelsTable).set(updates).where(and(eq(gbParcelsTable.id, parcelId), eq(gbParcelsTable.groupBuyId, gbId))).returning();
  if (!updated) { res.status(404).json({ error: "Parcel not found" }); return; }
  res.json(updated);
});

// DELETE /api/organiser/group-buys/:gbId/parcels/:parcelId
router.delete("/organiser/group-buys/:gbId/parcels/:parcelId", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const gbId = String(req.params["gbId"]);
  const parcelId = String(req.params["parcelId"]);
  const gb = await db.query.groupBuysTable.findFirst({ where: gbOwner(req, gbId) });
  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }
  await db.delete(gbParcelsTable).where(and(eq(gbParcelsTable.id, parcelId), eq(gbParcelsTable.groupBuyId, gbId)));
  res.json({ ok: true });
});

// POST /api/organiser/products — create a standalone product (without a specific GB)
router.post("/organiser/products", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const { name, price, category, stock, active, mgSize, vendor } = req.body;

  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" });
    return;
  }
  if (!vendor || !String(vendor).trim()) { res.status(400).json({ error: "vendor is required" }); return; }
  const p = parseFloat(String(price));
  if (isNaN(p) || p < 0) { res.status(400).json({ error: "price must be a non-negative number" }); return; }

  const productId = `prod-${randomUUID().split("-")[0]}`;

  const [product] = await db.insert(productsTable).values({
    id: productId,
    name: name.trim(),
    vendor: String(vendor).trim(),
    price: p.toFixed(2),
    active: active != null ? Boolean(active) : true,
    category: category ? String(category).trim() : null,
    organiserId: username,
    mgSize: mgSize ? String(mgSize).trim() : null,
    stock: stock != null ? parseInt(String(stock)) : null,
  }).returning();

  res.status(201).json({ ...product, price: parseFloat(String(product.price)) });
});

// ── POST /organiser/group-buys/:id/apply-shipping ──────────────
// Per-group-buy shipping split for the organiser's own GB
router.post("/organiser/group-buys/:id/apply-shipping", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const id = String(req.params["id"]);

  const [gb] = await db
    .select({
      id: groupBuysTable.id,
      adminFeeEnabled: groupBuysTable.adminFeeEnabled,
      adminFeeType: groupBuysTable.adminFeeType,
      adminFeeAmount: groupBuysTable.adminFeeAmount,
      adminFeeLabel: groupBuysTable.adminFeeLabel,
    })
    .from(groupBuysTable)
    .where(gbOwner(req, id));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const {
    totalShipping,
    equalPct = 80,
    weightedPct = 20,
    statusFilter = "Submitted",
    paymentStatusFilter = "all",
    assignments,
    singleVialEnabled = false,
    singleVialProductIds = [],
  } = req.body as {
    totalShipping: unknown;
    equalPct?: unknown;
    weightedPct?: unknown;
    statusFilter?: string;
    paymentStatusFilter?: string;
    assignments?: Array<{ orderId: string; amount: number }>;
    singleVialEnabled?: boolean;
    singleVialProductIds?: string[];
  };

  const shipping = parseFloat(String(totalShipping));
  if (isNaN(shipping) || shipping < 0) {
    res.status(400).json({ error: "totalShipping must be a non-negative number" });
    return;
  }

  const ep = parseFloat(String(equalPct));
  const wp = parseFloat(String(weightedPct));
  if (Math.abs(ep + wp - 100) > 0.01) {
    res.status(400).json({ error: "equalPct and weightedPct must sum to 100" });
    return;
  }

  const paymentWhere = paymentStatusFilter === "paid"
    ? or(eq(ordersTable.paymentStatus, "confirmed"), eq(ordersTable.paymentStatus, "test_confirmed"))
    : paymentStatusFilter === "unpaid"
      ? eq(ordersTable.paymentStatus, "unpaid")
      : undefined;

  const orders = await db
    .select()
    .from(ordersTable)
    .where(and(
      eq(ordersTable.groupBuyId, id),
      eq(ordersTable.status, statusFilter),
      isNull(ordersTable.deletedAt),
      paymentWhere,
    ));

  if (orders.length === 0) {
    res.json({ message: `No matching orders found for this group buy`, updatedCount: 0, breakdown: [] });
    return;
  }

  const orderIds = orders.map((o) => o.id);
  const allLineItems = await db
    .select()
    .from(orderLineItemsTable)
    .where(inArray(orderLineItemsTable.orderId, orderIds));

  const orderQtyMap = new Map<string, number>();
  for (const li of allLineItems) {
    const cur = orderQtyMap.get(li.orderId) ?? 0;
    orderQtyMap.set(li.orderId, cur + parseFloat(String(li.quantity)));
  }

  let allocationMap: Map<string, number>;
  if (assignments !== undefined) {
    if (!Array.isArray(assignments) || assignments.length === 0) {
      res.status(400).json({ error: "At least one shipping assignment is required" });
      return;
    }
    const validOrderIds = new Set(orders.map(order => order.id));
    const seen = new Set<string>();
    for (const assignment of assignments) {
      if (!validOrderIds.has(assignment.orderId) || seen.has(assignment.orderId) || !Number.isFinite(Number(assignment.amount)) || Number(assignment.amount) < 0) {
        res.status(400).json({ error: "Shipping assignments must contain unique matching order IDs and non-negative amounts" });
        return;
      }
      seen.add(assignment.orderId);
    }
    const assignedTotal = assignments.reduce((sum, assignment) => sum + Math.round(Number(assignment.amount) * 100), 0);
    if (assignedTotal !== Math.round(shipping * 100)) {
      res.status(400).json({ error: "Manual shipping assignments must equal totalShipping" });
      return;
    }
    allocationMap = new Map(assignments.map(assignment => [assignment.orderId, Number(assignment.amount)]));
  } else {
    allocationMap = new Map(allocateShipping(
      shipping,
      ep,
      wp,
      orders.map(order => ({ orderId: order.id, quantity: orderQtyMap.get(order.id) ?? 0 })),
    ).map(allocation => [allocation.orderId, allocation.amount]));
  }

  const targetOrders = assignments === undefined ? orders : orders.filter(order => allocationMap.has(order.id));
  const savedSplit = {
    totalShipping: shipping,
    equalPct: ep,
    weightedPct: wp,
    statusFilter,
    paymentStatusFilter,
    singleVialEnabled: Boolean(singleVialEnabled),
    singleVialProductIds: Array.isArray(singleVialProductIds)
      ? [...new Set(singleVialProductIds.filter((value): value is string => typeof value === "string" && value.length > 0))]
      : [],
    assignments: targetOrders.map(order => ({
      orderId: order.id,
      amount: Number((allocationMap.get(order.id) ?? 0).toFixed(2)),
    })),
  };
  const updates: Array<{
    orderId: string;
    vendorShipping: number;
    newGrandTotal: number;
    newAmountDue: number;
    balancePaymentStatus: string | null;
    clearPrimaryPaymentLock: boolean;
    username: string;
    resolvedAdminFee: number;
    resolvedAdminFeeLabel: string | null;
  }> = [];

  const halfSnapshots = await halfKitShippingSnapshots(targetOrders.map(order => order.id));
  try {
    for (const order of targetOrders) {
      let vendorShipping = allocationMap.get(order.id) ?? 0;

      const productSubtotal = parseFloat(String(order.productSubtotal));
      const deliveryPrice = parseFloat(String(order.deliveryPrice ?? "0"));
      const tip = parseFloat(String(order.tip ?? "0"));
      const testingContribution = parseFloat(String((order as any).testingContribution ?? "0"));
      let { resolvedAdminFee, resolvedAdminFeeLabel } = resolveAdminFeeOnRecompute((order as any).adminFee, (order as any).adminFeeLabel, gb, productSubtotal);
      let newGrandTotal = parseFloat((productSubtotal + deliveryPrice + vendorShipping + tip + testingContribution + resolvedAdminFee).toFixed(2));
      const halfTotals = preserveHalfKitShipping(order, halfSnapshots.get(order.id), { vendor: vendorShipping });
      if (halfTotals) {
        vendorShipping = halfTotals.vendorShipping;
        newGrandTotal = halfTotals.grandTotal;
        resolvedAdminFee = halfTotals.adminFee;
        resolvedAdminFeeLabel = order.adminFeeLabel;
      }
      const payment = reconcileShippingAdjustment({
        paymentStatus: order.paymentStatus,
        balancePaymentStatus: (order as any).balancePaymentStatus,
        currentGrandTotal: parseFloat(String(order.grandTotal ?? "0")),
        currentVendorShipping: parseFloat(String(order.vendorShipping ?? "0")),
        currentAmountDue: parseFloat(String((order as any).amountDue ?? "0")),
        newGrandTotal,
        newVendorShipping: vendorShipping,
      });

      updates.push({
        orderId: order.id,
        vendorShipping,
        newGrandTotal,
        newAmountDue: payment.amountDue,
        balancePaymentStatus: payment.balancePaymentStatus,
        clearPrimaryPaymentLock: payment.clearPrimaryPaymentLock,
        username: order.telegramUsername,
        resolvedAdminFee,
        resolvedAdminFeeLabel,
      });
    }
  } catch (error) {
    if (error instanceof ShippingAdjustmentError) {
      res.status(409).json({ error: error.message, code: error.code });
      return;
    }
    throw error;
  }

  await db.transaction(async tx => {
    await assertNoActiveRefunds(tx, targetOrders.map(order => order.id));
    for (const u of updates) {
      await tx.update(ordersTable).set({
        vendorShipping: u.vendorShipping.toFixed(2),
        grandTotal: u.newGrandTotal.toFixed(2),
        amountDue: u.newAmountDue.toFixed(2) as any,
        balanceCryptoQuote: null,
        balancePaymentStatus: u.balancePaymentStatus as any,
        ...(u.clearPrimaryPaymentLock ? { paymentUsdAmount: null } : {}),
        adminFee: u.resolvedAdminFee.toFixed(2) as any,
        adminFeeLabel: u.resolvedAdminFeeLabel as any,
      }).where(refundMutableOrderWhere(and(eq(ordersTable.id, u.orderId), eq(ordersTable.groupBuyId, id))));
    }
    await tx
      .update(groupBuysTable)
      .set({ vendorShippingSplit: savedSplit })
      .where(gbOwner(req, id));
  });

  res.json({
    message: `${assignments ? "Manual shipping" : `$${shipping.toFixed(2)} split`} applied to ${targetOrders.length} order(s)`,
    updatedCount: targetOrders.length,
    totalShipping: shipping,
    breakdown: updates.map((u) => ({
      orderId: u.orderId,
      username: u.username,
      vendorShipping: u.vendorShipping,
      newGrandTotal: u.newGrandTotal,
    })),
  });
});

// GET /api/organiser/group-buys/:id/members — list members for targeting
router.get("/organiser/group-buys/:id/members", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const gbId = req.params.id as string;

  const [gb] = await db
    .select({ id: groupBuysTable.id, organiserId: groupBuysTable.organiserId })
    .from(groupBuysTable)
    .where(eq(groupBuysTable.id, gbId))
    .limit(1);

  if (!gb || gb.organiserId !== username) {
    res.status(403).json({ error: "Not your Group Buy" });
    return;
  }

  const members = await db
    .select({
      telegramUsername: accountsTable.telegramUsername,
      hasTelegram: accountsTable.telegramChatId,
    })
    .from(accountGroupBuysTable)
    .innerJoin(accountsTable, eq(accountGroupBuysTable.accountId, accountsTable.telegramUsername))
    .where(eq(accountGroupBuysTable.groupBuyId, gbId));

  res.json(members.map(m => ({
    telegramUsername: m.telegramUsername,
    hasTelegram: m.hasTelegram != null,
  })));
});

// POST /api/organiser/group-buys/:gbId/orders/mark-oos — mark products OOS in this GB (scoped to organiser's own GB)
router.post("/organiser/group-buys/:gbId/orders/mark-oos", requireOrganiser, async (req, res): Promise<void> => {
  const gbId = String(req.params["gbId"]);

  const [gb] = await db
    .select({
      id: groupBuysTable.id,
      name: groupBuysTable.name,
      currency: groupBuysTable.currency,
      organiserCanMarkOos: groupBuysTable.organiserCanMarkOos,
      adminFeeEnabled: groupBuysTable.adminFeeEnabled,
      adminFeeType: groupBuysTable.adminFeeType,
      adminFeeAmount: groupBuysTable.adminFeeAmount,
      adminFeeLabel: groupBuysTable.adminFeeLabel,
    })
    .from(groupBuysTable)
    .where(gbOwner(req, gbId));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }
  if (gb.organiserCanMarkOos === false) { res.status(403).json({ error: "Mark OOS is disabled for this group buy" }); return; }

  const { productNames } = req.body as { productNames?: string[] };
  if (!Array.isArray(productNames) || productNames.length === 0) {
    res.status(400).json({ error: "productNames is required" }); return;
  }
  const cleanNames = productNames.map((n: string) => String(n).trim()).filter(Boolean);

  const gbOrderIds = await db
    .select({ id: ordersTable.id })
    .from(ordersTable)
    .where(eq(ordersTable.groupBuyId, gbId));
  const orderIdList = gbOrderIds.map(o => o.id);

  if (orderIdList.length === 0) {
    res.json({ ok: true, affectedLineItems: 0, affectedOrders: 0 }); return;
  }

  const matchingItems = await db
    .select()
    .from(orderLineItemsTable)
    .where(and(inArray(orderLineItemsTable.orderId, orderIdList), inArray(orderLineItemsTable.productName, cleanNames)));

  const nonOosItems = matchingItems.filter(li => !li.isOos);
  if (nonOosItems.length === 0) {
    res.json({ ok: true, affectedLineItems: 0, affectedOrders: 0 }); return;
  }

  const itemIds = nonOosItems.map(li => li.id);
  const affectedOrderIds = [...new Set(nonOosItems.map(li => li.orderId))];

  await db.transaction(async (tx) => {
    await assertNoActiveRefunds(tx, affectedOrderIds);
    await tx.update(orderLineItemsTable).set({ isOos: true }).where(refundMutableOrderWhere(inArray(orderLineItemsTable.id, itemIds), orderLineItemsTable.orderId));
    for (const orderId of affectedOrderIds) {
      const [order] = await tx.select().from(ordersTable).where(eq(ordersTable.id, orderId));
      if (!order) continue;
      const allItems = await tx.select().from(orderLineItemsTable).where(eq(orderLineItemsTable.orderId, orderId));
      const newProductSubtotal = allItems.filter(li => !li.isOos).reduce((sum, li) => sum + parseFloat(String(li.lineTotal)), 0);
      const { resolvedAdminFee, resolvedAdminFeeLabel } = resolveAdminFeeOnRecompute((order as any).adminFee, (order as any).adminFeeLabel, gb, newProductSubtotal);
      const newGrandTotal = newProductSubtotal + parseFloat(String(order.deliveryPrice ?? "0")) + parseFloat(String(order.vendorShipping ?? "0")) + parseFloat(String(order.tip ?? "0")) + parseFloat(String((order as any).testingContribution ?? "0")) + resolvedAdminFee;
      await tx.update(ordersTable).set({ productSubtotal: newProductSubtotal.toFixed(2) as any, grandTotal: newGrandTotal.toFixed(2) as any, adminFee: resolvedAdminFee.toFixed(2) as any, adminFeeLabel: resolvedAdminFeeLabel as any }).where(refundMutableOrderWhere(eq(ordersTable.id, orderId)));
    }
  });

  // Telegram notifications
  try {
    const affectedOrders = await db
      .select({ id: ordersTable.id, telegramUsername: ordersTable.telegramUsername, grandTotal: ordersTable.grandTotal })
      .from(ordersTable)
      .where(inArray(ordersTable.id, affectedOrderIds));

    const usernames = [...new Set(affectedOrders.map(o => o.telegramUsername.replace(/^@/, "").toLowerCase()))];
    const accounts = usernames.length > 0 ? await db
      .select({ telegramUsername: accountsTable.telegramUsername, chatId: accountsTable.telegramChatId })
      .from(accountsTable)
      .where(inArray(accountsTable.telegramUsername, usernames)) : [];
    const chatIdMap = new Map(accounts.map(a => [a.telegramUsername.toLowerCase(), a.chatId]));

    const oosByOrder = new Map<string, string[]>();
    for (const li of nonOosItems) {
      const arr = oosByOrder.get(li.orderId) ?? [];
      arr.push(`${li.productName} ×${parseFloat(String(li.quantity))}`);
      oosByOrder.set(li.orderId, arr);
    }

    for (const order of affectedOrders) {
      const uname = order.telegramUsername.replace(/^@/, "").toLowerCase();
      const chatId = chatIdMap.get(uname);
      if (!chatId) continue;
      const newTotal = parseFloat(String(order.grandTotal)).toFixed(2);
      const itemList = (oosByOrder.get(order.id) ?? []).map(i => `• ${escapeHtml(i)}`).join("\n");
      const msg = `⚠️ <b>Item(s) Out of Stock</b>\n<b>Group Buy:</b> ${escapeHtml(gb.name)}\n\nThe following item(s) in your order have been marked out of stock and removed:\n${itemList}\n\n<b>Your updated total: ${escapeHtml(gb.currency)}${newTotal}</b>\n\nPlease contact your organiser if you have any questions.`;
      await sendTelegramMessage(chatId, msg, "HTML").catch(() => {});
    }
  } catch (_) {}

  res.json({ ok: true, affectedLineItems: nonOosItems.length, affectedOrders: affectedOrderIds.length });
});

// POST /api/organiser/group-buys/:gbId/orders/unmark-oos — restore OOS products back to active in this GB
router.post("/organiser/group-buys/:gbId/orders/unmark-oos", requireOrganiser, async (req, res): Promise<void> => {
  const gbId = String(req.params["gbId"]);

  const [gb] = await db
    .select({
      id: groupBuysTable.id,
      name: groupBuysTable.name,
      currency: groupBuysTable.currency,
      organiserCanMarkOos: groupBuysTable.organiserCanMarkOos,
      adminFeeEnabled: groupBuysTable.adminFeeEnabled,
      adminFeeType: groupBuysTable.adminFeeType,
      adminFeeAmount: groupBuysTable.adminFeeAmount,
      adminFeeLabel: groupBuysTable.adminFeeLabel,
    })
    .from(groupBuysTable)
    .where(gbOwner(req, gbId));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }
  if (gb.organiserCanMarkOos === false) { res.status(403).json({ error: "Mark/Unmark OOS is disabled for this group buy" }); return; }

  const { productNames } = req.body as { productNames?: string[] };
  if (!Array.isArray(productNames) || productNames.length === 0) {
    res.status(400).json({ error: "productNames is required" }); return;
  }
  const cleanNames = productNames.map((n: string) => String(n).trim()).filter(Boolean);

  const gbOrderIds = await db
    .select({ id: ordersTable.id })
    .from(ordersTable)
    .where(eq(ordersTable.groupBuyId, gbId));
  const orderIdList = gbOrderIds.map(o => o.id);

  if (orderIdList.length === 0) {
    res.json({ ok: true, affectedLineItems: 0, affectedOrders: 0 }); return;
  }

  const matchingItems = await db
    .select()
    .from(orderLineItemsTable)
    .where(and(inArray(orderLineItemsTable.orderId, orderIdList), inArray(orderLineItemsTable.productName, cleanNames)));

  const oosItems = matchingItems.filter(li => li.isOos);
  if (oosItems.length === 0) {
    res.json({ ok: true, affectedLineItems: 0, affectedOrders: 0 }); return;
  }

  const itemIds = oosItems.map(li => li.id);
  const affectedOrderIds = [...new Set(oosItems.map(li => li.orderId))];

  await db.transaction(async (tx) => {
    await assertNoActiveRefunds(tx, affectedOrderIds);
    await tx.update(orderLineItemsTable).set({ isOos: false }).where(refundMutableOrderWhere(inArray(orderLineItemsTable.id, itemIds), orderLineItemsTable.orderId));
    for (const orderId of affectedOrderIds) {
      const [order] = await tx.select().from(ordersTable).where(eq(ordersTable.id, orderId));
      if (!order) continue;
      const allItems = await tx.select().from(orderLineItemsTable).where(eq(orderLineItemsTable.orderId, orderId));
      const newProductSubtotal = allItems.filter(li => !li.isOos).reduce((sum, li) => sum + parseFloat(String(li.lineTotal)), 0);
      const { resolvedAdminFee, resolvedAdminFeeLabel } = resolveAdminFeeOnRecompute((order as any).adminFee, (order as any).adminFeeLabel, gb, newProductSubtotal);
      const newGrandTotal = newProductSubtotal + parseFloat(String(order.deliveryPrice ?? "0")) + parseFloat(String(order.vendorShipping ?? "0")) + parseFloat(String(order.tip ?? "0")) + parseFloat(String((order as any).testingContribution ?? "0")) + resolvedAdminFee;
      await tx.update(ordersTable).set({ productSubtotal: newProductSubtotal.toFixed(2) as any, grandTotal: newGrandTotal.toFixed(2) as any, adminFee: resolvedAdminFee.toFixed(2) as any, adminFeeLabel: resolvedAdminFeeLabel as any }).where(refundMutableOrderWhere(eq(ordersTable.id, orderId)));
    }
  });

  res.json({ ok: true, affectedLineItems: oosItems.length, affectedOrders: affectedOrderIds.length });
});

// POST /api/organiser/group-buys/:id/broadcast — send a Telegram message to GB members
router.post("/organiser/group-buys/:id/broadcast", requireOrganiser, async (req, res): Promise<void> => {
  const username = req.organiser!.telegramUsername;
  const gbId = req.params.id as string;
  const { message, targetUsernames, paymentStatusFilter, productFilter, audience } = req.body as { message?: string; targetUsernames?: string[]; paymentStatusFilter?: string; productFilter?: string[]; audience?: string };

  if (!message || typeof message !== "string" || message.trim().length === 0) {
    res.status(400).json({ error: "Message is required" });
    return;
  }
  if (message.trim().length > 4000) {
    res.status(400).json({ error: "Message must be 4000 characters or fewer" });
    return;
  }

  const [gb] = await db
    .select({ id: groupBuysTable.id, name: groupBuysTable.name, organiserId: groupBuysTable.organiserId })
    .from(groupBuysTable)
    .where(eq(groupBuysTable.id, gbId))
    .limit(1);

  if (!gb || gb.organiserId !== username) {
    res.status(403).json({ error: "Not your Group Buy" });
    return;
  }

  const text = `📢 <b>Message from your GB Organiser</b>\n<b>Group Buy:</b> ${escapeHtml(gb.name)}\n<b>Organiser:</b> @${escapeHtml(username)}\n\n${escapeHtml(message.trim())}`;

  const recipientChatIds: Map<string, string | null> = new Map();
  const hasProductFilter = Array.isArray(productFilter) && productFilter.length > 0;
  const hasStatusFilter = !!paymentStatusFilter && paymentStatusFilter !== "all";

  const applyStatusFilter = (orders: { telegramUsername: string; paymentStatus: string | null; status: string | null }[]) =>
    orders.filter(o => {
      if (paymentStatusFilter === "paid") return o.paymentStatus === "confirmed" || o.paymentStatus === "test_confirmed";
      if (paymentStatusFilter === "unpaid") return o.paymentStatus === "unpaid";
      if (paymentStatusFilter === "pending_confirmation") return o.paymentStatus === "pending_confirmation";
      if (paymentStatusFilter === "submitted") return o.status === "Submitted";
      if (paymentStatusFilter === "processing") return o.status === "Processing";
      if (paymentStatusFilter === "dispatched") return o.status === "Dispatched";
      return true;
    });

  if (audience === "pool_non_voters") {
    // Testing-pool members who opted in but have not cast a vote yet.
    // Only meaningful for vote-mode pools; skip rejected/refunded contributions.
    const pools = await db
      .select({ id: testingPoolsTable.id })
      .from(testingPoolsTable)
      .where(and(eq(testingPoolsTable.groupBuyId, gbId), eq(testingPoolsTable.votingMode, "vote")));

    const poolIds = pools.map(p => p.id);
    if (poolIds.length > 0) {
      const participants = await db
        .select({
          accountUsername: poolParticipantsTable.accountUsername,
          accountId: poolParticipantsTable.accountId,
          contactTelegram: poolParticipantsTable.contactTelegram,
          paymentStatus: poolParticipantsTable.paymentStatus,
          voteTestIds: poolParticipantsTable.voteTestIds,
        })
        .from(poolParticipantsTable)
        .where(inArray(poolParticipantsTable.poolId, poolIds));

      const nonVoterUsernames = new Set<string>();
      for (const p of participants) {
        if (p.paymentStatus === "rejected" || p.paymentStatus === "refunded") continue;
        const hasVoted = Array.isArray(p.voteTestIds) && p.voteTestIds.length > 0;
        if (hasVoted) continue;
        const handle = p.accountUsername ?? p.accountId ?? p.contactTelegram;
        if (handle) nonVoterUsernames.add(handle.replace(/^@/, "").toLowerCase());
      }

      if (nonVoterUsernames.size > 0) {
        const accountRows = await db
          .select({ telegramUsername: accountsTable.telegramUsername, chatId: accountsTable.telegramChatId })
          .from(accountsTable)
          .where(inArray(accountsTable.telegramUsername, Array.from(nonVoterUsernames)));
        for (const a of accountRows) recipientChatIds.set(a.telegramUsername.toLowerCase(), a.chatId);
      }
    }
  } else if (hasStatusFilter || hasProductFilter) {
    let rows: { telegramUsername: string; paymentStatus: string | null; status: string | null }[];

    if (hasProductFilter) {
      rows = await db
        .selectDistinct({ telegramUsername: ordersTable.telegramUsername, paymentStatus: ordersTable.paymentStatus, status: ordersTable.status })
        .from(ordersTable)
        .innerJoin(orderLineItemsTable, eq(orderLineItemsTable.orderId, ordersTable.id))
        .where(and(eq(ordersTable.groupBuyId, gbId), inArray(orderLineItemsTable.productName, productFilter!)));
    } else {
      rows = await db
        .select({ telegramUsername: ordersTable.telegramUsername, paymentStatus: ordersTable.paymentStatus, status: ordersTable.status })
        .from(ordersTable)
        .where(eq(ordersTable.groupBuyId, gbId));
    }

    const filtered = hasStatusFilter ? applyStatusFilter(rows) : rows;
    const filteredUsernames = Array.from(new Set(filtered.map(o => o.telegramUsername.replace(/^@/, "").toLowerCase())));

    if (filteredUsernames.length > 0) {
      const accountRows = await db
        .select({ telegramUsername: accountsTable.telegramUsername, chatId: accountsTable.telegramChatId })
        .from(accountsTable)
        .where(inArray(accountsTable.telegramUsername, filteredUsernames));
      for (const a of accountRows) recipientChatIds.set(a.telegramUsername.toLowerCase(), a.chatId);
    }
  } else {
    const allMembers = await db
      .select({ telegramChatId: accountsTable.telegramChatId, telegramUsername: accountsTable.telegramUsername })
      .from(accountGroupBuysTable)
      .innerJoin(accountsTable, eq(accountGroupBuysTable.accountId, accountsTable.telegramUsername))
      .where(eq(accountGroupBuysTable.groupBuyId, gbId));

    const targeting = Array.isArray(targetUsernames) && targetUsernames.length > 0;
    const targetSet = targeting ? new Set(targetUsernames.map(u => u.replace(/^@/, "").toLowerCase())) : null;
    const members = targeting ? allMembers.filter(m => targetSet!.has(m.telegramUsername.toLowerCase())) : allMembers;
    for (const m of members) recipientChatIds.set(m.telegramUsername.toLowerCase(), m.telegramChatId);
  }

  let sent = 0;
  let skipped = 0;

  for (const [, chatId] of recipientChatIds) {
    if (!chatId) { skipped++; continue; }
    const ok = await sendTelegramMessage(chatId, text, "HTML").catch(() => false);
    if (ok) sent++; else skipped++;
  }

  writeLog("change", "info", "organiser_broadcast", `Organiser @${username} broadcast to ${sent}/${recipientChatIds.size} members of GB ${gb.name}`, { gbId, sent, skipped, paymentStatusFilter, productFilter, audience }).catch(() => {});

  res.json({ ok: true, sent, skipped, total: recipientChatIds.size });
});

// POST /api/organiser/group-buys/:gbId/orders/bulk-add-product
// Add a product from this GB to multiple selected orders. Skips orders that
// already contain the product. Respects organiserOrderEditEnabled +
// organiserCanEditQuantities permissions. Recalculates totals for each order.
router.post("/organiser/group-buys/:gbId/orders/bulk-add-product", requireOrganiser, async (req, res): Promise<void> => {
  const gbId = String(req.params["gbId"]);

  const [gb] = await db
    .select({
      id: groupBuysTable.id,
      name: groupBuysTable.name,
      currency: groupBuysTable.currency,
      organiserOrderEditEnabled: groupBuysTable.organiserOrderEditEnabled,
      organiserCanEditQuantities: groupBuysTable.organiserCanEditQuantities,
      adminFeeEnabled: groupBuysTable.adminFeeEnabled,
      adminFeeType: groupBuysTable.adminFeeType,
      adminFeeAmount: groupBuysTable.adminFeeAmount,
      adminFeeLabel: groupBuysTable.adminFeeLabel,
    })
    .from(groupBuysTable)
    .where(gbOwner(req, gbId));

  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }
  if (!gb.organiserOrderEditEnabled) { res.status(403).json({ error: "Order editing is not enabled for this group buy" }); return; }
  if (!gb.organiserCanEditQuantities) { res.status(403).json({ error: "Product editing is not permitted for this group buy" }); return; }

  const { orderIds, productId, quantity } = req.body as { orderIds?: string[]; productId?: string; quantity?: number };
  if (!Array.isArray(orderIds) || orderIds.length === 0) { res.status(400).json({ error: "orderIds required" }); return; }
  if (!productId) { res.status(400).json({ error: "productId required" }); return; }
  const qty = parseFloat(String(quantity ?? 1));
  if (isNaN(qty) || qty <= 0) { res.status(400).json({ error: "quantity must be a positive number" }); return; }

  // Optional: ask each paid customer to pay for the added product (per order).
  let paymentRequest: AddedProductPaymentRequest | null;
  try {
    paymentRequest = parseAddedProductPaymentRequest((req.body as { requestPayment?: unknown }).requestPayment);
  } catch (error) {
    if (error instanceof AddedProductPaymentError) { res.status(400).json({ error: error.message, code: error.code }); return; }
    throw error;
  }

  // Verify product belongs to this GB
  const [gbProduct] = await db
    .select({ productId: groupBuyProductsTable.productId, priceOverride: groupBuyProductsTable.priceOverride, productName: productsTable.name, basePrice: productsTable.price })
    .from(groupBuyProductsTable)
    .innerJoin(productsTable, eq(productsTable.id, groupBuyProductsTable.productId))
    .where(and(eq(groupBuyProductsTable.groupBuyId, gbId), eq(groupBuyProductsTable.productId, productId)));

  if (!gbProduct) { res.status(404).json({ error: "Product not found in this group buy" }); return; }

  const unitPrice = parseFloat(String(gbProduct.priceOverride ?? gbProduct.basePrice));
  const lineTotal = parseFloat((qty * unitPrice).toFixed(2));

  let added = 0;
  let skipped = 0;
  const paymentRequests: { orderId: string; code: string | null; telegramUsername: string; requestedAmount: number; amountDue: number }[] = [];

  try {
  await withRefundMutationGuard(db, orderIds, async tx => {
    for (const orderId of orderIds) {
    const [order] = await tx
      .select({ id: ordersTable.id, code: ordersTable.code, telegramUsername: ordersTable.telegramUsername, paymentStatus: ordersTable.paymentStatus, balancePaymentStatus: ordersTable.balancePaymentStatus, amountDue: ordersTable.amountDue, deliveryPrice: ordersTable.deliveryPrice, vendorShipping: ordersTable.vendorShipping, tip: ordersTable.tip, testingContribution: ordersTable.testingContribution, adminFee: ordersTable.adminFee, adminFeeLabel: ordersTable.adminFeeLabel })
      .from(ordersTable)
      .where(and(eq(ordersTable.id, orderId), eq(ordersTable.groupBuyId, gbId)));
    if (!order) { skipped++; continue; }

    const existing = await tx
      .select({ id: orderLineItemsTable.id })
      .from(orderLineItemsTable)
      .where(and(eq(orderLineItemsTable.orderId, orderId), eq(orderLineItemsTable.productId, productId)));
    if (existing.length > 0) { skipped++; continue; }

    await tx.insert(orderLineItemsTable).values({
      id: randomUUID(),
      orderId,
      productId,
      productName: gbProduct.productName,
      quantity: String(qty) as any,
      unitPrice: String(unitPrice) as any,
      lineTotal: String(lineTotal) as any,
      isOos: false,
    });

    const allItems = await tx.select({ lineTotal: orderLineItemsTable.lineTotal }).from(orderLineItemsTable).where(eq(orderLineItemsTable.orderId, orderId));
    const newSubtotal = parseFloat(allItems.reduce((s, li) => s + parseFloat(String(li.lineTotal)), 0).toFixed(2));
    const extras = parseFloat(String(order.deliveryPrice ?? 0)) + parseFloat(String(order.vendorShipping ?? 0)) + parseFloat(String(order.tip ?? 0)) + parseFloat(String(order.testingContribution ?? 0));
    const { resolvedAdminFee, resolvedAdminFeeLabel } = resolveAdminFeeOnRecompute(order.adminFee, order.adminFeeLabel, gb, newSubtotal);
    const newGrandTotal = parseFloat((newSubtotal + extras + resolvedAdminFee).toFixed(2));
    let plan: AddedProductPaymentPlan;
    try {
      plan = planAddedProductPayment({
        request: paymentRequest, paymentStatus: order.paymentStatus, balancePaymentStatus: order.balancePaymentStatus,
        currentAmountDue: Number(order.amountDue ?? 0), addedProductsTotal: lineTotal,
      });
    } catch (error) {
      // Abort the whole batch (rolled back) and name the order to resolve.
      if (error instanceof AddedProductPaymentError) {
        throw new AddedProductPaymentError(error.code, `Order ${order.code ?? orderId}: ${error.message} Nothing was added.`);
      }
      throw error;
    }
    await tx.update(ordersTable).set({
      productSubtotal: String(newSubtotal) as any, grandTotal: String(newGrandTotal) as any, adminFee: resolvedAdminFee.toFixed(2) as any, adminFeeLabel: resolvedAdminFeeLabel as any,
      ...(plan.requested ? { amountDue: plan.amountDue.toFixed(2), balancePaymentStatus: plan.balancePaymentStatus, balanceCryptoQuote: null } : {}),
    }).where(refundMutableOrderWhere(eq(ordersTable.id, orderId)));
    if (plan.requested) {
      paymentRequests.push({ orderId, code: order.code, telegramUsername: order.telegramUsername, requestedAmount: plan.requestedAmount, amountDue: plan.amountDue });
      await tx.insert(orderNotesTable).values({
        id: `${BALANCE_NOTE_PREFIX}${randomUUID()}`, orderId, author: req.organiser!.telegramUsername,
        body: balanceNoteBody({
          currency: gb.currency, requestedAmount: plan.requestedAmount, actor: req.organiser!.telegramUsername,
          items: [{ name: gbProduct.productName, quantity: qty, amount: lineTotal }],
        }),
      });
    }

    added++;
    }
  });
  } catch (error) {
    if (error instanceof AddedProductPaymentError) { res.status(409).json({ error: error.message, code: error.code }); return; }
    throw error;
  }

  for (const request of paymentRequests) {
    notifyUser(request.telegramUsername, "payment", addedProductPaymentMessage({
      groupBuyName: gb.name, orderCode: request.code, currency: gb.currency,
      products: [{ productName: gbProduct.productName, quantity: qty }],
      requestedAmount: request.requestedAmount, amountDue: request.amountDue,
    })).catch(() => {});
  }
  if (paymentRequests.length > 0) {
    writeLog("payment", "info", "organiser_requested_added_product_payment",
      `Organiser @${req.organiser!.telegramUsername} requested payment for ${gbProduct.productName} added to ${paymentRequests.length} order(s)`,
      { gbId, productId, quantity: qty, mode: paymentRequest?.mode, requests: paymentRequests.map(r => ({ orderId: r.orderId, requestedAmount: r.requestedAmount, amountDue: r.amountDue })) },
      (req.ip ?? "unknown") as string,
    ).catch(() => {});
  }

  res.json({
    added, skipped, productName: gbProduct.productName, unitPrice, quantity: qty,
    paymentRequested: paymentRequests.length,
    paymentRequestedTotal: Number(paymentRequests.reduce((sum, r) => sum + r.requestedAmount, 0).toFixed(2)),
  });
});

// ─── POST /api/organiser/group-buys/:gbId/orders/apply-intl-shipping ──────────
// Apply a pre-configured international shipping rate to a set of orders
router.post("/organiser/group-buys/:gbId/orders/apply-intl-shipping", requireOrganiser, async (req, res): Promise<void> => {
  const gbId = String(req.params["gbId"]);
  const { rateId, orderIds, notify, paid } = req.body as { rateId: string; orderIds: string[]; notify?: boolean; paid?: boolean };
  // paid === true   → shipping already covered, no outstanding balance added
  // paid === false  → shipping is unpaid; the rate price is added to amountDue (additive, customer owes it)
  const isPaid = paid === true;

  const [gb] = await db
    .select({
      id: groupBuysTable.id,
      currency: groupBuysTable.currency,
      name: groupBuysTable.name,
      adminFeeEnabled: groupBuysTable.adminFeeEnabled,
      adminFeeType: groupBuysTable.adminFeeType,
      adminFeeAmount: groupBuysTable.adminFeeAmount,
      adminFeeLabel: groupBuysTable.adminFeeLabel,
    })
    .from(groupBuysTable)
    .where(gbOwner(req, gbId));
  if (!gb) { res.status(404).json({ error: "Group buy not found" }); return; }

  const [rate] = await db
    .select()
    .from(intlShippingRatesTable)
    .where(and(eq(intlShippingRatesTable.id, rateId), eq(intlShippingRatesTable.groupBuyId, gbId)));
  if (!rate) { res.status(404).json({ error: "Shipping rate not found for this group buy" }); return; }

  const currency = (gb.currency ?? "GBP").toUpperCase();
  const ratePrice = currency === "USD" ? parseFloat(String(rate.priceUsd))
    : currency === "EUR" ? parseFloat(String(rate.priceEur))
    : parseFloat(String(rate.priceGbp));

  const targetOrders = await db
    .select()
    .from(ordersTable)
    .where(and(eq(ordersTable.groupBuyId, gbId), inArray(ordersTable.id, orderIds)));

  if (targetOrders.length === 0) {
    res.json({ ok: true, updatedCount: 0 });
    return;
  }

  const halfIntlSnapshots = await halfKitShippingSnapshots(targetOrders.map(order => order.id));
  // Validate protected orders before writing the batch, using the normal pending-payment safeguards.
  const halfIntlPlans = new Map<string, { deliveryPrice: number; grandTotal: number; adminFee: number; amountDue: number; balancePaymentStatus: string | null; clearPrimaryPaymentLock: boolean }>();
  try {
    for (const order of targetOrders) {
      const totals = preserveHalfKitShipping(order, halfIntlSnapshots.get(order.id), { delivery: ratePrice });
      if (!totals) continue;
      const payment = reconcileShippingAdjustment({
        paymentStatus: order.paymentStatus, balancePaymentStatus: order.balancePaymentStatus,
        currentGrandTotal: Number(order.grandTotal), currentVendorShipping: Number(order.vendorShipping),
        currentAmountDue: Number(order.amountDue ?? 0), newGrandTotal: totals.grandTotal,
        newVendorShipping: totals.vendorShipping,
      });
      halfIntlPlans.set(order.id, { ...totals, ...payment,
        amountDue: isPaid ? Number(order.amountDue ?? 0) : payment.amountDue });
    }
  } catch (error) {
    if (error instanceof ShippingAdjustmentError) { res.status(409).json({ error: error.message, code: error.code }); return; }
    throw error;
  }
  const updatedOrders = await withRefundMutationGuard(db, targetOrders.map(order => order.id), async tx => {
    const updated: { id: string; telegramUsername: string; newGrandTotal: number; newAmountDue: number }[] = [];
    for (const order of targetOrders) {
      const productSubtotal = parseFloat(String(order.productSubtotal ?? "0"));
      const vendorShipping = parseFloat(String(order.vendorShipping ?? "0"));
      const tip = parseFloat(String(order.tip ?? "0"));
      const testingContribution = parseFloat(String((order as any).testingContribution ?? "0"));
      let { resolvedAdminFee, resolvedAdminFeeLabel } = resolveAdminFeeOnRecompute((order as any).adminFee, (order as any).adminFeeLabel, gb, productSubtotal);
      let newGrandTotal = parseFloat((productSubtotal + ratePrice + vendorShipping + tip + testingContribution + resolvedAdminFee).toFixed(2));
      const prevAmountDue = parseFloat(String((order as any).amountDue ?? "0"));
      let newAmountDue = isPaid ? prevAmountDue : parseFloat((prevAmountDue + ratePrice).toFixed(2));
      const halfPlan = halfIntlPlans.get(order.id);
      if (halfPlan) {
        newGrandTotal = halfPlan.grandTotal;
        newAmountDue = halfPlan.amountDue;
        resolvedAdminFee = halfPlan.adminFee;
        resolvedAdminFeeLabel = order.adminFeeLabel;
      }

      await tx.update(ordersTable).set({
        deliveryPrice: (halfPlan?.deliveryPrice ?? ratePrice).toFixed(2) as any,
        grandTotal: newGrandTotal.toFixed(2) as any,
        amountDue: newAmountDue.toFixed(2) as any,
        balanceCryptoQuote: null,
        adminFee: resolvedAdminFee.toFixed(2) as any,
        adminFeeLabel: resolvedAdminFeeLabel as any,
        ...(halfPlan ? {
          balancePaymentStatus: halfPlan.balancePaymentStatus,
          ...(halfPlan.clearPrimaryPaymentLock ? { paymentUsdAmount: null } : {}),
        } : {}),
      }).where(refundMutableOrderWhere(eq(ordersTable.id, order.id)));
      updated.push({ id: order.id, telegramUsername: order.telegramUsername, newGrandTotal, newAmountDue });
    }
    return updated;
  });

  if (notify) {
    const sym = currency === "GBP" ? "£" : currency === "USD" ? "$" : currency === "EUR" ? "€" : `${currency} `;
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    for (const o of updatedOrders) {
      const regionPart = rate.region ? ` (${esc(rate.region)})` : "";
      const dueLine = isPaid
        ? `<b>Status:</b> Already covered — no further payment required.\n`
        : `<b>Outstanding balance:</b> ${sym}${o.newAmountDue.toFixed(2)}\n`;
      const tail = isPaid
        ? `Your order total has been updated to reflect the shipping cost.`
        : `Please send the additional shipping payment to complete your order.`;
      const text =
        `📦 <b>Shipping Added to Your Order</b>\n\n` +
        `Your organiser has added international shipping to your order for <b>${esc(gb.name ?? "the group buy")}</b>.\n\n` +
        `<b>Shipping charge:</b> ${sym}${ratePrice.toFixed(2)} — ${esc(rate.carrier)} · ${esc(rate.country)}${regionPart}\n` +
        `<b>Your new total: ${sym}${o.newGrandTotal.toFixed(2)}</b>\n` +
        dueLine +
        `\n${tail}`;
      notifyUser(o.telegramUsername, "status", text).catch(() => {});
    }
  }

  writeLog("order", "info", "organiser_applied_intl_shipping",
    `Organiser applied intl shipping rate (${rate.country} / ${rate.carrier}) to ${updatedOrders.length} order(s) — ${isPaid ? "paid" : "unpaid"}`,
    { gbId, rateId, orderIds, notify, paid: isPaid },
    (req.ip ?? "unknown") as string,
  ).catch(() => {});

  res.json({ ok: true, updatedCount: updatedOrders.length, ratePrice, currency, paid: isPaid });
});

// ─── GET /organiser/group-buys/:gbId/orders/trash ─────────────────────────
// Returns soft-deleted orders for this GB within the 2-day restore window.
// Scoped to orders belonging to the requesting organiser's own GB.
router.get("/organiser/group-buys/:gbId/orders/trash", requireOrganiser, async (req, res): Promise<void> => {
  const gbId = String(req.params["gbId"]);

  // Verify organiser owns (or has admin-organiser access to) this GB
  const [gb] = await db
    .select({ id: groupBuysTable.id, name: groupBuysTable.name })
    .from(groupBuysTable)
    .where(gbOwner(req, gbId))
    .limit(1);
  if (!gb) { res.status(403).json({ error: "Not your group buy" }); return; }

  const cutoff = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  const orders = await db
    .select()
    .from(ordersTable)
    .where(and(
      eq(ordersTable.groupBuyId, gbId),
      isNotNull(ordersTable.deletedAt),
      gt(ordersTable.deletedAt, cutoff),
      // Orders retired by a merge are not restorable: their items and payments already moved.
      sql`COALESCE(${ordersTable.deletedBy}, '') NOT LIKE 'merged%'`,
    ))
    .orderBy(desc(ordersTable.deletedAt));

  const orderIds = orders.map(o => o.id);
  const lineItems = orderIds.length > 0
    ? await db.select().from(orderLineItemsTable).where(inArray(orderLineItemsTable.orderId, orderIds))
    : [];

  res.json(orders.map(o => ({
    id: o.id,
    code: o.code,
    telegramUsername: o.telegramUsername,
    status: o.status,
    grandTotal: o.grandTotal,
    deletedAt: o.deletedAt,
    deletedBy: o.deletedBy,
    expiresAt: new Date(new Date(o.deletedAt!).getTime() + 2 * 24 * 60 * 60 * 1000).toISOString(),
    lineItems: lineItems
      .filter(li => li.orderId === o.id)
      .map(li => ({ productName: li.productName, quantity: li.quantity })),
  })));
});

// ─── POST /organiser/group-buys/:gbId/orders/:orderId/restore ──────────────
// Restores a soft-deleted order within the 2-day window.
// Scoped to the requesting organiser's own GB.
router.post("/organiser/group-buys/:gbId/orders/:orderId/restore", requireOrganiser, async (req, res): Promise<void> => {
  const gbId = req.params.gbId as string;
  const orderId = req.params.orderId as string;
  const actorUsername = req.organiser!.telegramUsername;

  // Verify organiser owns (or has admin-organiser access to) this GB
  const [gb] = await db
    .select({ id: groupBuysTable.id, name: groupBuysTable.name })
    .from(groupBuysTable)
    .where(gbOwner(req, gbId))
    .limit(1);
  if (!gb) { res.status(403).json({ error: "Not your group buy" }); return; }

  const [order] = await db
    .select()
    .from(ordersTable)
    .where(and(
      eq(ordersTable.id, orderId),
      eq(ordersTable.groupBuyId, gbId),
      isNotNull(ordersTable.deletedAt),
    ))
    .limit(1);

  if (!order) { res.status(404).json({ error: "Deleted order not found" }); return; }
  if (isMergedAwayOrder(order.deletedBy)) {
    res.status(409).json({ error: "This order was merged into another order and cannot be restored: its items and payments already moved." });
    return;
  }

  const cutoff = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  if (order.deletedAt! < cutoff) {
    res.status(410).json({ error: "Restore window has expired for this order" });
    return;
  }

  await db
    .update(ordersTable)
    .set({ deletedAt: null, deletedBy: null })
    .where(refundMutableOrderWhere(eq(ordersTable.id, orderId)));

  writeLog("order", "info", "order_restored_by_organiser",
    `Organiser @${actorUsername} restored order ${order.code} (${order.telegramUsername}) in GB ${gb.name}`,
    { orderId: order.id, code: order.code, telegramUsername: order.telegramUsername, gbId, previousDeletedBy: order.deletedBy },
    (req.ip ?? "unknown") as string,
  ).catch(() => {});

  res.json({ ok: true, code: order.code });
});

export default router;

