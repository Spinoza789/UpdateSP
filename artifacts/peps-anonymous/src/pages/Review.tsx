import { hasFreeDirectHomeShipping } from "@workspace/shipping/group-buy-direct";
import { useLocation } from "wouter";
import { motion } from "framer-motion";
import {
  Loader2, CheckCircle, ArrowLeft, TriangleAlert,
} from "lucide-react";
import { PageLayout } from "@/components/PageLayout";
import { HubBottomNav, type HubSection } from "@/components/HubBottomNav";
import { SiteAnnouncements } from "@/components/SiteAnnouncements";
import { formatGroupCouponAmount } from "@/lib/group-buy-coupon-currency";
import { resolveShippingDestinationCountry, type CustomPostageOption } from "@/lib/country-shipping-options";
import { useDraftStore } from "@/hooks/use-draft-store";
import { useToast } from "@/hooks/use-toast";
import { useUpdateOrder } from "@workspace/api-client-react";
import { useMyGroupBuys, useAccount, useAccountOrders, useCountryLegs, useLogout } from "@/hooks/use-account";
import { RulesetModal } from "@/components/RulesetModal";
import { useState, useEffect, type ReactNode } from "react";
import { useSidebarExpanded } from "@/hooks/use-sidebar-expanded";
import { DashboardShell, type DashOrder } from "@/components/DashboardShell";
import type { PortalNavProps } from "@/pages/CustomerPortal";
import { resolveReviewAdminFee } from "@/lib/group-buy-admin-fee";
import { safeMinMoney, safeSubtractMoneyClamped } from "@/lib/exact-money";
import { resolveOrderSubmitDestination } from "./order-submit-destination";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { MemberOffersResponse } from "@/lib/half-kit-api";
import { ReviewShippingDetails } from "@/components/ReviewShippingDetails";
import { reviewShippingRequirements, validateReviewShippingDetails } from "@/lib/review-shipping-details";
import { COUNTRY_LIST } from "@/data/countries";
import { formatOrderPrice } from "@/lib/order-money";
import { calculateOrderKitFees } from "@/lib/order-form-total";
import { useGroupBuyProducts } from "@/hooks/use-group-buy-products";

function ReviewShell({ children }: { children: ReactNode }) {
  const [, navigate] = useLocation();
  const { account, isLoggedIn } = useAccount();
  const { data: ordersData } = useAccountOrders(null, isLoggedIn);
  const logoutMutation = useLogout();
  const [hubMoreOpen, setHubMoreOpen] = useState(false);
  const handleLogout = () => { logoutMutation.mutate(); navigate("/"); };
  const goSection = (s: string) =>
    navigate(s === "home" ? "/account" : `/account?s=${encodeURIComponent(s)}`);

  const navProps = {
    section: "orders",
    setSection: goSection,
    hubMoreOpen,
    setHubMoreOpen,
    account,
  } as unknown as PortalNavProps;

  return (
    <DashboardShell
      activeSection="orders"
      title="Review Order"
      username={account?.telegramUsername ?? ""}
      credits={account?.credits ?? null}
      orders={(ordersData ?? []) as DashOrder[]}
      activeCompounds={[]}
      groupBuys={[]}
      onSection={goSection}
      onLogout={handleLogout}
      navProps={navProps}
    >
      {children}
    </DashboardShell>
  );
}

export default function Review() {
  const { toast } = useToast();
  const [, setLocation] = useLocation();
  const draft = useDraftStore();
  const queryClient = useQueryClient();
  const [error, setError] = useState("");
  const [eligibleGroupBuys, setEligibleGroupBuys] = useState<Array<{ id: string; name: string }>>([]);
  const [selectedGroupBuyId, setSelectedGroupBuyId] = useState("");
  const [isCreatingOrder, setIsCreatingOrder] = useState(false);
  const [retried, setRetried] = useState(false);
  const [globalVendorShippingWarning, setGlobalVendorShippingWarning] = useState<boolean | null>(null);
  const [showRulesetModal, setShowRulesetModal] = useState(false);
  const { account, isLoggedIn, isLoading: accountLoading } = useAccount();
  const checkoutUsername = account?.telegramUsername
    ? `@${account.telegramUsername.trim().replace(/^@/, "")}`
    : draft.telegramUsername;
  const useDashChrome = isLoggedIn || accountLoading;
  const Chrome = useDashChrome ? ReviewShell : PageLayout;
  const sidebarExpanded = useSidebarExpanded();
  const [isMdPlus, setIsMdPlus] = useState(() =>
    typeof window !== "undefined" && window.matchMedia("(min-width: 768px)").matches
  );
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    const handler = (e: MediaQueryListEvent) => setIsMdPlus(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);
  const [isLgPlus, setIsLgPlus] = useState(() =>
    typeof window !== "undefined" && window.matchMedia("(min-width: 1024px)").matches
  );
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1024px)");
    const handler = (e: MediaQueryListEvent) => setIsLgPlus(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  const isNewOrder = !draft.orderId;
  // Wholesale is always its own order, even if an older persisted group-buy
  // draft left an addition ID behind. Never apply top-up UI, totals or guards.
  const isTopUp = draft.orderType !== "wholesale" && draft.additionOfOrderId != null;
  const additionAdvice = useQuery<{ additionOutcome: "separate" | "merged"; canAddItems: boolean; reason: string | null }>({
    queryKey: ["addition-eligibility", account?.telegramUsername ?? null, draft.additionOfOrderId],
    enabled: isLoggedIn && isTopUp && isNewOrder && draft.orderType !== "wholesale",
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: async ({ signal }) => {
      const response = await fetch(`/api/orders/${encodeURIComponent(draft.additionOfOrderId!)}/addition-eligibility`,
        { credentials: "include", signal });
      if (!response.ok) throw new Error("Could not check the original order.");
      return response.json();
    },
  });

  const { data: myGroupBuys } = useMyGroupBuys();
  const feeGroupBuyId = selectedGroupBuyId || draft.groupBuyId;
  const activeGb = feeGroupBuyId ? myGroupBuys?.find(g => g.id === feeGroupBuyId) : null;
  const needsKitFeeRates = Boolean(feeGroupBuyId) && draft.orderType !== "wholesale"
    && !isTopUp && !draft.directShippingRequested && !draft.halfKitCheckout;
  const kitFeeProducts = useGroupBuyProducts(feeGroupBuyId, needsKitFeeRates);
  const loadingKitFees = needsKitFeeRates && kitFeeProducts.isPending;
  const kitFeesFailed = needsKitFeeRates && kitFeeProducts.isError;
  const kitFees = calculateOrderKitFees({ ...draft, groupBuyId: feeGroupBuyId }, kitFeeProducts.data ?? []);
  const { data: countryLegs = [] } = useCountryLegs(
    activeGb?.countryLegsEnabled && draft.groupBuyId ? draft.groupBuyId : null,
  );
  const activeCountryLeg = activeGb?.countryLegId
    ? countryLegs.find(leg => leg.id === activeGb.countryLegId)
    : null;
  const needsShippingOptions = Boolean(draft.groupBuyId && draft.orderType !== "wholesale" && !isTopUp && !draft.directShippingRequested);
  const shippingOptionsQuery = useQuery<CustomPostageOption[]>({
    queryKey: ["review-shipping-options", draft.groupBuyId, draft.shippingCountry, account?.telegramUsername ?? null],
    enabled: needsShippingOptions,
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: async ({ signal }) => {
      const suffix = draft.shippingCountry ? `?shippingCountry=${encodeURIComponent(draft.shippingCountry)}` : "";
      const response = await fetch(`/api/group-buys${suffix}`, { credentials: "include", signal });
      if (!response.ok) throw new Error("Could not load delivery requirements. Please try again.");
      const groups = await response.json() as Array<{ id: string; shippingOptions?: CustomPostageOption[] }>;
      const group = Array.isArray(groups) ? groups.find(g => g.id === draft.groupBuyId) : undefined;
      if (!group || (group.shippingOptions != null && !Array.isArray(group.shippingOptions))) {
        throw new Error("Could not load this group buy's delivery settings. Return to your order and check your delivery option.");
      }
      return group.shippingOptions ?? [];
    },
  });
  const loadingShippingOptions = needsShippingOptions && shippingOptionsQuery.isPending;
  const shippingOptionsFailed = needsShippingOptions && shippingOptionsQuery.isError;
  const selectedShippingOption = shippingOptionsQuery.data?.find(option => option.id === draft.deliveryMethodId);
  const shippingRequirements = reviewShippingRequirements(draft, selectedShippingOption);
  useEffect(() => {
    if (!shippingRequirements.show || draft.shippingCountry) return;
    const code = resolveShippingDestinationCountry(null, account?.country, activeCountryLeg?.countryCode);
    if (code) draft.setShippingCountry(COUNTRY_LIST.find(country => country.code === code)?.name ?? code);
  }, [shippingRequirements.show, draft.shippingCountry, account?.country, activeCountryLeg?.countryCode, draft.setShippingCountry]);
  const gbCurrency = activeGb?.currency ?? null;
  const hideOrderFormPrices = (activeGb?.status === "closed") && (activeGb?.hidePricesOnOrderForm ?? false);
  const formatPrice = (amount: number) => formatOrderPrice(amount, gbCurrency);

  const isWholesale = draft.orderType === "wholesale";
  const vendorShippingEnabled = isWholesale ? true : (activeGb ? activeGb.vendorShippingEnabled : (globalVendorShippingWarning ?? false));
  const vendorShippingMessage = activeGb?.vendorShippingMessage ?? null;
  // For existing orders, use the value stored on the order (draft.vendorShipping) rather than
  // the current GB setting. This prevents a later admin-set GB amount from inflating the displayed
  // price when a customer edits an order that was originally submitted with TBD vendor shipping.
  // New orders always use the current GB amount so pricing is up to date.
  const vendorShippingAmount = isWholesale
    ? draft.vendorShipping
    : isNewOrder
      ? (activeGb?.vendorShippingAmount ?? null)          // new: current GB amount
      : draft.vendorShipping > 0
        ? draft.vendorShipping                             // existing, known stored amount
        : null;                                            // existing, TBD → show TBD if enabled
  // Product subtotal is needed up here to resolve percentage-based admin fees.
  const productSubtotal = parseFloat(
    draft.lineItems.reduce((sum, item) => sum + item.lineTotal, 0).toFixed(2)
  );
  const hasEnabledCountryAdminFee = activeGb?.adminFeeCountries?.some(entry => entry.enabled) ?? false;
  const adminFeeIsPercent = !!(
    activeGb?.adminFeeType === "percent"
    && (activeGb.adminFeeEnabled || hasEnabledCountryAdminFee)
  );
  // Percentage fees are recomputed against the product subtotal for new orders, and for existing
  // orders only when they already carry a fee — matching the backend, which never adds a fee to an
  // order that never had one. This keeps the displayed total in sync with what gets saved.
  const recomputePercentFee = adminFeeIsPercent && (isNewOrder || (draft.adminFee ?? 0) > 0);
  const resolvedConfiguredAdminFee = resolveReviewAdminFee({
    enabled: activeGb?.adminFeeEnabled,
    feeType: activeGb?.adminFeeType,
    baseAmount: activeGb?.adminFeeAmount,
    label: activeGb?.adminFeeLabel,
    countryOverrides: activeGb?.adminFeeCountries,
    shippingCountry: draft.shippingCountry,
    fallbackCountry: activeCountryLeg?.countryName ?? account?.country,
    productSubtotal,
  });
  const adminFeeAmount = draft.directShippingRequested || isTopUp
    ? 0
    : isNewOrder || recomputePercentFee
      ? resolvedConfiguredAdminFee.amount
      : (draft.adminFee ?? 0);
  const adminFeeLabel = recomputePercentFee
    ? resolvedConfiguredAdminFee.label
    : isNewOrder
      ? resolvedConfiguredAdminFee.label
      : (draft.adminFeeLabel ?? null);
  // Additions (top-ups) ride along with the parent's shipment — the server always saves
  // vendor shipping as 0, so it must never be shown, marked TBD, or added to any total here.
  const selectedFreeDirectHome = draft.directShippingRequested && hasFreeDirectHomeShipping(draft.groupBuyId);
  const vendorShippingIsKnown = isTopUp || selectedFreeDirectHome ? false : (isWholesale ? true : (vendorShippingEnabled && vendorShippingAmount != null && vendorShippingAmount > 0));
  const vendorShippingIsTbd = isTopUp || selectedFreeDirectHome ? false : (isWholesale ? false : (vendorShippingEnabled && vendorShippingAmount == null));
  const paymentMessageEnabled = activeGb ? activeGb.paymentMessageEnabled : false;
  const paymentMessageText = activeGb?.paymentMessage ?? null;

  useEffect(() => {
    if (draft.groupBuyId) return;
    fetch("/api/config")
      .then(r => r.json())
      .then(d => setGlobalVendorShippingWarning(d.vendorShippingWarning !== false))
      .catch(() => setGlobalVendorShippingWarning(true));
  }, [draft.groupBuyId]);

  const { mutate: updateOrder, isPending: isUpdating } = useUpdateOrder();

  // Credits opt-in state
  const [useCredits, setUseCredits] = useState(true);

  // Coupon state
  const [couponInput, setCouponInput] = useState("");
  const [couponCode, setCouponCode] = useState<string | null>(null);
  const [couponDiscount, setCouponDiscount] = useState(0);
  const [couponCurrency, setCouponCurrency] = useState<string | null>(null);
  const [couponApplying, setCouponApplying] = useState(false);
  const [couponMsg, setCouponMsg] = useState("");

  const applyCoupon = async () => {
    const code = couponInput.trim().toUpperCase();
    if (!code) return;
    setCouponApplying(true); setCouponMsg("");
    try {
      const res = await fetch("/api/coupons/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ code, groupBuyId: draft.groupBuyId, productSubtotal, orderTotal: productSubtotal + (isTopUp ? 0 : draft.deliveryPrice) + (vendorShippingIsKnown ? vendorShippingAmount! : 0) + draft.tip + draft.testingContribution }),
      });
      const data = await res.json();
      if (res.ok && data.valid) {
        setCouponCode(code);
        setCouponDiscount(data.discountAmount ?? 0);
        const appliedCurrency = data.currency || gbCurrency || "USD";
        setCouponCurrency(appliedCurrency);
        setCouponMsg(`${data.discountType === "percentage" ? `${data.discountValue}% discount` : `${formatGroupCouponAmount(Number(data.discountValue), appliedCurrency)} off`} applied ✓`);
      } else {
        setCouponCode(null); setCouponDiscount(0); setCouponCurrency(null);
        setCouponMsg(data.error ?? "Invalid or expired coupon code");
      }
    } catch { setCouponMsg("Failed to validate coupon"); }
    setCouponApplying(false);
  };

  const removeCoupon = () => { setCouponCode(null); setCouponDiscount(0); setCouponCurrency(null); setCouponInput(""); setCouponMsg(""); };

  const isPending = isCreatingOrder || isUpdating;

  const effectiveDeliveryPrice = isTopUp || selectedFreeDirectHome ? 0 : draft.deliveryPrice;
  const effectiveVendorShipping = vendorShippingIsKnown ? vendorShippingAmount! : 0;
  const grandTotal = parseFloat(
    Math.max(0, productSubtotal + effectiveDeliveryPrice + effectiveVendorShipping + draft.tip + draft.testingContribution + adminFeeAmount + kitFees - couponDiscount).toFixed(2)
  );
  const creditsAvailable = account?.credits ?? 0;
  const creditsAllowed = !draft.groupBuyId || activeGb?.allowCredits === true;
  const creditsApplied = account && creditsAvailable > 0 && useCredits && creditsAllowed
    ? safeMinMoney(creditsAvailable, grandTotal)
    : 0;
  const amountDue = safeSubtractMoneyClamped(grandTotal, creditsApplied);

  if (draft.lineItems.length === 0 || !draft.telegramUsername) {
    window.location.href = "/order";
    return null;
  }

  const needsRuleAcceptance = !!account && (account.ruleAcceptedVersion ?? 0) < (account.rulesetVersion ?? 1);

  const doSubmit = () => {
    if (loadingKitFees || kitFeesFailed) {
      setError(loadingKitFees ? "Please wait for kit fees to load." : "Could not load kit fees. Please retry before placing your order.");
      return;
    }
    if (loadingShippingOptions || shippingOptionsFailed) {
      setError(loadingShippingOptions ? "Please wait for delivery requirements to load." : "Could not load delivery requirements. Please retry before placing your order.");
      return;
    }
    const shippingError = validateReviewShippingDetails(draft, selectedShippingOption);
    if (shippingError) { setError(shippingError); return; }
    const payload = {
      halfKitCheckout: draft.halfKitCheckout ?? undefined,
      telegramUsername: checkoutUsername,
      deliveryMethodId: draft.deliveryMethodId,
      deliveryMethod: draft.deliveryMethod,
      deliveryPrice: effectiveDeliveryPrice,
      vendorShipping: selectedFreeDirectHome ? 0 : draft.vendorShipping,
      productSubtotal,
      tip: draft.tip,
      testingContribution: draft.testingContribution,
      grandTotal,
      couponCode: couponCode ?? undefined,
      couponDiscountQuoted: couponCode ? couponDiscount : undefined,
      creditsApplied: creditsApplied > 0 ? creditsApplied : undefined,
      notes: draft.notes || null,
      groupBuyId: eligibleGroupBuys.length > 0 && selectedGroupBuyId
        ? selectedGroupBuyId
        : draft.groupBuyId ?? undefined,
      orderType: draft.orderType ?? null,
      wholesaleVendorId: isWholesale ? (draft.wholesaleVendorId ?? undefined) : undefined,
      shippingName: draft.shippingName || null,
      shippingPhone: draft.shippingPhone || null,
      shippingEmail: draft.shippingEmail || null,
      shippingAddress: draft.shippingAddress || null,
      shippingCountry: resolveShippingDestinationCountry(
        draft.shippingCountry,
        account?.country,
        activeCountryLeg?.countryCode ?? null,
      ),
      reshipperUsername: draft.preferredReshipperUsername || undefined,
      directShippingRequested: draft.directShippingRequested || undefined,
      directShippingCost: selectedFreeDirectHome ? 0 : draft.directShippingRequested && draft.deliveryPrice > 0 ? draft.deliveryPrice : undefined,
      reshipperCode: draft.reshipperCode || undefined,
      // Wholesale orders can never be additions — guard against a stale draft field
      // left over from a previous GB top-up flow in the same browser session.
      additionOfOrderId: isWholesale ? undefined : (draft.additionOfOrderId ?? undefined),
      additionRequestId: !isWholesale && isTopUp && isNewOrder ? draft.ensureAdditionRequestId() : undefined,
      lineItems: draft.lineItems.map(item => ({
        productId: item.productId,
        productName: item.productName,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        lineTotal: item.lineTotal
      }))
    };

    const existingOrderId = draft.orderId;
    const existingCode = draft.code;

    const onSuccess = (data: {
      code: string; id?: string; telegramUsername?: string;
      mergedIntoExistingOrder?: boolean;
      additionOutcome?: "separate" | "merged";
      amountDue?: number;
      balancePaymentStatus?: string | null;
      deliveryMethod?: string; deliveryPrice?: number; vendorShipping?: number; productSubtotal?: number;
      vendorShippingIsTbd?: boolean | null;
      tip?: number; testingContribution?: number; grandTotal?: number;
      creditsApplied?: number; adminFee?: number; adminFeeLabel?: string | null;
      creditPolicyBlocked?: boolean;
      groupBuyId?: string | null;
      notes?: string | null;
      lineItems?: { productName: string; quantity: number; unitPrice: number; lineTotal: number }[];
      shippingName?: string | null;
      shippingAddress?: string | null;
      shippingCountry?: string | null;
    }) => {
      const oid = data.id ?? existingOrderId ?? "";
      queryClient.invalidateQueries({ queryKey: ["account", "orders"] });
      queryClient.invalidateQueries({ queryKey: ["account", "me"] });
      queryClient.invalidateQueries({ queryKey: ["addition-eligibility"] });
      if (data.additionOutcome === "separate") toast({
        title: "Separate addition order created",
        description: "Your original order is already batched and has not changed. Pay for these additional items on the new order.",
      });
      if (draft.halfKitCheckout && draft.groupBuyId) {
        const groupId = draft.groupBuyId;
        const offerIds = new Set([draft.halfKitCheckout.offerId, ...(draft.halfKitCheckout.additionalOffers ?? []).map(selection => selection.offerId)]);
        queryClient.setQueryData<MemberOffersResponse>(["member-half-kits", groupId], previous =>
          previous ? { ...previous, offers: previous.offers.filter(offer => !offerIds.has(offer.id)) } : previous);
        queryClient.setQueryData<{ counts: Record<string, number> }>(["account", "half-kit-availability"], previous =>
          previous ? { ...previous, counts: { ...previous.counts, [groupId]: Math.max(0, (previous.counts[groupId] ?? 0) - offerIds.size) } } : previous);
        queryClient.invalidateQueries({ queryKey: ["member-half-kits", groupId] });
        queryClient.invalidateQueries({ queryKey: ["account", "half-kit-availability"] });
        queryClient.invalidateQueries({ queryKey: ["account", "orders"] });
        queryClient.invalidateQueries({ queryKey: ["account", "me"] });
      }
      if (data.creditPolicyBlocked) {
        toast({
          title: "Store credits unavailable",
          description: "This group buy no longer allows credits. Your order was saved without using credits; the remaining payment amount reflects this.",
          variant: "destructive",
        });
      }
      if (data.mergedIntoExistingOrder) {
        draft.clearDraft();
        setLocation(resolveOrderSubmitDestination(data, existingOrderId));
        return;
      }
      // Prefer the totals the SERVER computed and persisted over the client's pre-submission
      // estimate. The server independently recomputes wholesale shipping tiers, percentage-based
      // admin fees, etc. on every edit — if we trust the local draft numbers instead, the payment
      // screen can show (and charge) a stale amount whenever the server's recompute differs from
      // what the client guessed before the edit was even submitted.
      const serverGrandTotal = data.grandTotal ?? grandTotal;
      const serverCreditsApplied = data.creditsApplied ?? creditsApplied;
      const serverAdminFee = data.adminFee ?? adminFeeAmount;
      const savedGroupBuyId = data.groupBuyId ?? draft.groupBuyId ?? null;
      const savedGroupBuy = savedGroupBuyId
        ? myGroupBuys?.find(groupBuy => groupBuy.id === savedGroupBuyId) ?? null
        : null;
      // The order response snapshots TBD-ness from the server-side group-buy configuration;
      // use it for the saved receipt, while the server's recomputed amount remains authoritative.
      const receivedVendorShipping = data.vendorShipping ?? (vendorShippingIsKnown ? vendorShippingAmount : null);
      const serverVendorShippingIsTbd = data.vendorShippingIsTbd ?? vendorShippingIsTbd;
      const serverVendorShipping = serverVendorShippingIsTbd || receivedVendorShipping == null || receivedVendorShipping <= 0
        ? null
        : receivedVendorShipping;
      localStorage.setItem("peps:lastReceipt", JSON.stringify({
        orderId: oid,
        shippingName: data.shippingName !== undefined ? data.shippingName : draft.shippingName || null,
        shippingAddress: data.shippingAddress !== undefined ? data.shippingAddress : draft.shippingAddress || null,
        shippingCountry: data.shippingCountry !== undefined ? data.shippingCountry : payload.shippingCountry,
        code: data.code,
        telegramUsername: data.telegramUsername ?? checkoutUsername,
        deliveryMethod: data.deliveryMethod ?? draft.deliveryMethod,
        deliveryPrice: data.deliveryPrice ?? effectiveDeliveryPrice,
        productSubtotal: data.productSubtotal ?? productSubtotal,
        tip: data.tip ?? draft.tip,
        grandTotal: serverGrandTotal,
        creditsApplied: serverCreditsApplied,
        amountDue: data.additionOutcome === "separate"
          ? safeSubtractMoneyClamped(serverGrandTotal, serverCreditsApplied)
          : data.amountDue ?? safeSubtractMoneyClamped(serverGrandTotal, serverCreditsApplied),
        notes: data.notes ?? (draft.notes || null),
        lineItems: (data.lineItems ?? draft.lineItems).map(item => ({
          productName: item.productName,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          lineTotal: item.lineTotal
        })),
        createdAt: new Date().toISOString(),
        groupBuyId: savedGroupBuyId,
        currency: savedGroupBuy?.currency ?? (savedGroupBuyId === draft.groupBuyId ? gbCurrency : null),
        paymentsEnabled: savedGroupBuy
          ? (draft.directShippingRequested
              ? (savedGroupBuy.directShippingPaymentsEnabled !== false)
              : (savedGroupBuy.paymentsEnabled !== false))
          : undefined,
        vendorShippingAmount: serverVendorShipping,
        vendorShippingIsTbd: serverVendorShippingIsTbd,
        isWholesale: isWholesale,
        hidePrices: savedGroupBuy?.hidePricesOnInvoice ?? false,
        adminFeeAmount: serverAdminFee > 0 ? serverAdminFee : null,
        adminFeeLabel: serverAdminFee > 0 ? (data.adminFeeLabel ?? adminFeeLabel ?? null) : null,
      }));
      draft.clearDraft();
      if (isWholesale) {
        fetch("/api/account/wholesale-draft", {
          method: "PUT",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ draft: null }),
        }).catch(() => {});
      }
      setLocation(resolveOrderSubmitDestination(data, existingOrderId));
    };

    const postCreateOrder = async (createPayload: typeof payload) => {
      setIsCreatingOrder(true);
      setError("");
      try {
        const response = await fetch("/api/orders", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify(createPayload),
        });
        const data = await response.json();
        if (
          response.status === 409 &&
          data.code === "GROUP_BUY_SELECTION_REQUIRED" &&
          Array.isArray(data.eligibleGroupBuys) &&
          data.eligibleGroupBuys.length > 0
        ) {
          const options = data.eligibleGroupBuys as Array<{ id: string; name: string }>;
          setEligibleGroupBuys(options);
          setSelectedGroupBuyId(current => options.some(option => option.id === current) ? current : options[0]?.id ?? "");
          return;
        }
        if (!response.ok) throw new Error(data.error || "Failed to create order");
        setEligibleGroupBuys([]);
        onSuccess(data);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to create order");
      } finally {
        setIsCreatingOrder(false);
      }
    };

    if (existingOrderId) {
      updateOrder({
        orderId: existingOrderId,
        data: { ...payload, code: existingCode! }
      }, {
        onSuccess,
        onError: (err: any) => {
          const errMsg: string = (err.data as any)?.error || err.message || "";
          const is404 = err.status === 404 || errMsg.toLowerCase().includes("not found");
          // The stale orderId points to an order that's now in a non-editable status
          // (e.g. Processing). Treat it the same as a deleted order — clear the stale
          // ID and place a fresh order so the user isn't stuck.
          const isStaleStatus = errMsg.toLowerCase().includes("cannot be edited");
          if ((is404 || isStaleStatus) && !retried) {
            // The order was deleted or moved to a non-editable status — clear the stale
            // ID and place a fresh one
            setRetried(true);
            draft.clearOrderId();
            void postCreateOrder(payload);
          } else {
            setError(errMsg || "Failed to update order");
          }
        }
      });
    } else {
      void postCreateOrder(payload);
    }
  };

  const handleSubmit = () => {
    if (isTopUp && isNewOrder && (additionAdvice.data?.canAddItems === false || additionAdvice.isPending || additionAdvice.isError)) return;
    doSubmit();
  };

  return (
    <Chrome>
    <div className="flex flex-col" style={{ background: "var(--t-bg)", minHeight: "100%" }}>
      <SiteAnnouncements />

      <main className={`flex-1 px-4 py-5 max-w-2xl mx-auto w-full space-y-4 ${useDashChrome ? "pb-40 lg:pb-32" : "pb-52 md:pb-36"}`}>
        <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className="space-y-4">
          {isTopUp && isNewOrder && (
            <div role="status" className="rounded-xl border p-4 text-sm" style={{ borderColor: "var(--t-border)", background: "var(--t-surface2)", color: "var(--t-text)" }}>
              {additionAdvice.isError
                ? "Could not check whether additions are still open. Retry before submitting."
                : additionAdvice.data?.canAddItems === false
                ? additionAdvice.data.reason
                : additionAdvice.data?.additionOutcome === "separate"
                ? "Your original order is already confirmed in a supplier batch. These items will form a separate order with its own payment. The original order and batch will not change."
                : additionAdvice.data?.additionOutcome === "merged"
                  ? "These items will be added to your original order and any extra amount will be payable as a balance. If that order is confirmed into a supplier batch before you submit, the items will form a separate order instead."
                  : "The server will check your original order when you submit. If it is already confirmed in a supplier batch, these items will form a separate order with its own payment; otherwise they will be added to the original order."}
              {additionAdvice.data?.canAddItems !== false && !additionAdvice.isError && <> Delivery remains included and uses the original order's address.</>}
              {additionAdvice.isError && <button type="button" className="ml-2 underline" onClick={() => void additionAdvice.refetch()}>Retry check</button>}
              {additionAdvice.data?.canAddItems === false && draft.groupBuyId && (
                <div className="mt-3 space-y-2">
                  <p>You can still order these items as a new, separate order with its own delivery and payment.</p>
                  <button type="button" className="w-full rounded-md px-4 py-2.5 text-sm font-semibold text-white" style={{ background: "var(--t-blue-deep, #1B3A7A)" }}
                    onClick={() => { draft.clearTopUp(); setLocation(`/order?gbId=${draft.groupBuyId}`); }}>
                    Continue as a new order
                  </button>
                </div>
              )}
            </div>
          )}

          <section className="space-y-2">
            <p className="text-xs font-bold uppercase tracking-wider px-1" style={{ color: "#8A9AAA" }}>Customer & Delivery</p>
            <div className="rounded-xl p-5 space-y-3 bg-white border border-gray-100 shadow-sm">
              <div className="flex justify-between text-sm">
                <span className="text-gray-400">Telegram</span>
                <span className="font-semibold text-gray-800">{checkoutUsername}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-gray-400">Delivery</span>
                <span className="font-semibold text-gray-800">
                  {draft.deliveryMethod}
                  {isTopUp && <span className="ml-1 text-xs text-green-600 font-normal">(included)</span>}
                </span>
              </div>
              {!shippingRequirements.show && (draft.directShippingRequested || !draft.groupBuyId || draft.onwardDeliveryMethod || draft.deliveryMethodId?.startsWith("eu-postage-")) && (draft.shippingName || draft.shippingAddress || draft.shippingCountry || draft.shippingPhone || draft.shippingEmail) && (
                <div>
                  <p className="text-xs mb-1 text-gray-400">Shipping Details</p>
                  <div className="text-sm rounded-lg p-3 text-gray-600 bg-gray-50 border border-gray-100 space-y-0.5">
                    {draft.shippingName && <p className="font-semibold text-gray-800">{draft.shippingName}</p>}
                    {draft.shippingAddress && <p className="whitespace-pre-wrap">{draft.shippingAddress}</p>}
                    {draft.shippingCountry && <p>{draft.shippingCountry}</p>}
                    {draft.shippingPhone && <p>📞 {draft.shippingPhone}</p>}
                    {draft.shippingEmail && <p>✉ {draft.shippingEmail}</p>}
                  </div>
                </div>
              )}
              {!shippingRequirements.show && draft.groupBuyId && !draft.directShippingRequested && !draft.onwardDeliveryMethod && !draft.deliveryMethodId?.startsWith("eu-postage-") && draft.shippingAddress && (
                <div>
                  <p className="text-xs mb-1 text-gray-400">Delivery Address</p>
                  <p className="text-sm rounded-lg p-3 whitespace-pre-wrap text-gray-600 bg-gray-50 border border-gray-100">
                    {draft.shippingAddress}
                  </p>
                </div>
              )}
              {draft.notes && (
                <div>
                  <p className="text-xs mb-1 text-gray-400">Notes</p>
                  <p className="text-sm rounded-lg p-3 whitespace-pre-wrap text-gray-600 bg-gray-50 border border-gray-100">
                    {draft.notes}
                  </p>
                </div>
              )}
            </div>
          </section>

          {loadingKitFees && <p role="status">Loading kit fees…</p>}
          {kitFeesFailed && <div role="alert" className="text-sm space-y-2">
            <p>{kitFeeProducts.error?.message}</p>
            <button type="button" onClick={() => void kitFeeProducts.refetch()}>Retry kit fees</button>
          </div>}
          {loadingShippingOptions && <p role="status" className="text-sm" style={{ color: "var(--t-muted)" }}>Loading delivery details…</p>}
          {shippingOptionsFailed && <div role="alert" className="rounded-xl border p-4 space-y-2 text-sm" style={{ borderColor: "var(--t-border)", color: "var(--t-text)" }}>
            <p>{shippingOptionsQuery.error instanceof Error ? shippingOptionsQuery.error.message : "Could not load delivery requirements."}</p>
            <button type="button" onClick={() => void shippingOptionsQuery.refetch()} className="font-semibold underline" style={{ color: "var(--t-blue)" }}>Retry loading delivery details</button>
          </div>}
          {shippingRequirements.show && <ReviewShippingDetails requireEuContact={shippingRequirements.requireEuContact}
            countryLocked={Boolean(draft.groupBuyId)}
            onChangeDelivery={() => setLocation(draft.groupBuyId ? `/order?gbId=${draft.groupBuyId}` : "/order")} />}

          <section>
            <div className="rounded-xl p-5" style={{ background: "linear-gradient(to right, #1a2040, #252f55, #1f2848)", border: "1px solid rgba(255,255,255,0.07)" }}>
              <p className="text-xs font-bold uppercase tracking-wider mb-3" style={{ color: "rgba(255,255,255,0.4)" }}>Items</p>
              <div className="space-y-3">
                {draft.lineItems.map(item => (
                  <div key={item.id} className="flex justify-between items-start text-sm">
                    <div className="flex-1 pr-4">
                      <span className="font-medium" style={{ color: "#ffffff" }}>{item.productName}</span>
                      <span className="ml-2" style={{ color: "rgba(255,255,255,0.45)" }}>
                        × {item.quantity % 1 === 0 ? item.quantity : item.quantity.toFixed(1)}
                      </span>
                      {!hideOrderFormPrices && (
                        <span className="ml-1" style={{ color: "rgba(255,255,255,0.3)" }}>
                          @ {formatPrice(item.unitPrice)}
                        </span>
                      )}
                    </div>
                    {!hideOrderFormPrices && (
                      <span className="font-semibold whitespace-nowrap" style={{ color: "#ffffff" }}>
                        {formatPrice(item.lineTotal)}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </section>

          {!hideOrderFormPrices && (<section className="space-y-2">
            <p className="text-xs font-bold uppercase tracking-wider px-1" style={{ color: "#8A9AAA" }}>Price Breakdown</p>
            <div className="rounded-xl p-5 space-y-2.5 bg-white border border-gray-100 shadow-sm">
              <div className="flex justify-between text-sm text-gray-400">
                <span>Products Subtotal</span>
                <span>{formatPrice(productSubtotal)}</span>
              </div>
              {kitFees > 0 && (
                <div className="flex justify-between text-sm text-gray-400" data-testid="text-review-kit-fees">
                  <span>Kit fees</span>
                  <span>{formatPrice(kitFees)}</span>
                </div>
              )}
              {!isWholesale && (
                <div className="flex justify-between text-sm text-gray-400">
                  <span>Delivery ({draft.deliveryMethod})</span>
                  {isTopUp ? (
                    <span className="text-green-600 font-semibold">Free</span>
                  ) : (
                    <span>{selectedFreeDirectHome ? "FREE" : formatPrice(draft.deliveryPrice)}</span>
                  )}
                </div>
              )}
              {vendorShippingIsKnown && (
                <div className="flex justify-between text-sm text-gray-400">
                  <span>Vendor Shipping</span>
                  <span>{isWholesale && vendorShippingAmount === 0 ? "Free shipping" : formatPrice(vendorShippingAmount!)}</span>
                </div>
              )}
              {vendorShippingIsTbd && (
                <div className="flex justify-between text-sm text-gray-400">
                  <span>Vendor Shipping</span>
                  <span className="font-semibold text-blue-600">TBD</span>
                </div>
              )}
              {draft.tip > 0 && (
                <div className="flex justify-between text-sm text-gray-400">
                  <span>Tip</span>
                  <span>{formatPrice(draft.tip)}</span>
                </div>
              )}
              {draft.testingContribution > 0 && (
                <div className="flex justify-between text-sm text-gray-400">
                  <span>Lab Test Contribution</span>
                  <span>{formatPrice(draft.testingContribution)}</span>
                </div>
              )}
              {adminFeeAmount > 0 && (
                <div className="flex justify-between text-sm text-gray-400">
                  <span>{adminFeeLabel ?? "Admin Fee"}</span>
                  <span>{formatPrice(adminFeeAmount)}</span>
                </div>
              )}
              {couponDiscount > 0 && (
                <div className="flex justify-between text-sm font-medium text-green-600">
                  <span>Coupon ({couponCode})</span>
                  <span>−{formatGroupCouponAmount(couponDiscount, couponCurrency || gbCurrency || "USD")}</span>
                </div>
              )}
              {account && creditsAvailable > 0 && !creditsAllowed && (
                <p className="pt-2 text-sm text-gray-500">
                  {activeGb?.allowCredits === false
                    ? "Store credits cannot be used for this group buy."
                    : "Store credits are unavailable until this group buy’s settings can be verified."}
                </p>
              )}
              {account && creditsAvailable > 0 && creditsAllowed && (
                <div className="flex items-center justify-between pt-2 border-t border-gray-100">
                  <label className="flex items-center gap-2 cursor-pointer select-none text-sm font-medium text-gray-700">
                    <input
                      type="checkbox"
                      checked={useCredits}
                      onChange={e => setUseCredits(e.target.checked)}
                      className="w-4 h-4 accent-green-600 cursor-pointer"
                    />
                    Use store credits
                  </label>
                  <span className="text-sm font-semibold" style={{ color: "#16a34a" }}>
                    {formatPrice(creditsAvailable)} available
                  </span>
                </div>
              )}
              {creditsApplied > 0 && (
                <>
                  <div className="flex justify-between text-sm text-gray-400 pt-2 border-t border-gray-100">
                    <span>{vendorShippingIsTbd ? "Estimated Total" : "Total"}</span>
                    <span>{formatPrice(grandTotal)}</span>
                  </div>
                  <div className="flex justify-between text-sm font-medium" style={{ color: "#16a34a" }}>
                    <span>Store Credits Applied</span>
                    <span>−{formatPrice(creditsApplied)}</span>
                  </div>
                  <div className="flex justify-between text-xl font-bold pt-2 border-t border-gray-100 text-gray-800">
                    <span>Amount Due</span>
                    <span className="text-blue-600">{formatPrice(amountDue)}</span>
                  </div>
                </>
              )}
              {creditsApplied === 0 && (
                <div className="flex justify-between text-xl font-bold pt-3 border-t border-gray-100 text-gray-800">
                  <span>{vendorShippingIsTbd ? "Estimated Total" : "Total"}</span>
                  <span className="text-blue-600">{formatPrice(grandTotal)}</span>
                </div>
              )}
            </div>

            {/* Coupon code input */}
            {!draft.halfKitCheckout && <div className="mt-4 pt-3 border-t border-gray-100">
              {!couponCode ? (
                <div className="flex gap-2 items-center">
                  <input
                    value={couponInput}
                    onChange={e => setCouponInput(e.target.value.toUpperCase())}
                    onKeyDown={e => e.key === "Enter" && applyCoupon()}
                    placeholder="Coupon code"
                    className="flex-1 text-sm border rounded-lg px-3 py-1.5 font-mono uppercase focus:outline-none focus:ring-1 focus:ring-blue-400"
                    disabled={couponApplying}
                  />
                  <button
                    onClick={applyCoupon}
                    disabled={couponApplying || !couponInput.trim()}
                    className="text-sm px-3 py-1.5 rounded-lg bg-blue-600 text-white font-medium hover:bg-blue-700 disabled:opacity-50 transition-colors flex items-center gap-1"
                  >
                    {couponApplying ? <Loader2 className="w-3 h-3 animate-spin" /> : null}
                    Apply
                  </button>
                </div>
              ) : (
                <div className="flex items-center justify-between text-sm">
                  <span className="text-green-600 font-medium">✓ Code <span className="font-mono">{couponCode}</span> applied</span>
                  <button onClick={removeCoupon} className="text-gray-400 hover:text-red-500 text-xs underline">Remove</button>
                </div>
              )}
              {couponMsg && (
                <p className={`mt-1 text-xs ${couponMsg.includes("✓") ? "text-green-600" : "text-red-500"}`}>{couponMsg}</p>
              )}
            </div>}
          </section>)}

          {vendorShippingIsTbd && (
            <div className="flex gap-3 items-start p-4 rounded-xl" style={{ background: "color-mix(in srgb, #F59E0B 12%, var(--t-surface))", border: "1px solid color-mix(in srgb, #F59E0B 40%, transparent)" }}>
              <TriangleAlert className="w-5 h-5 mt-0.5 shrink-0" style={{ color: "#D97706" }} />
              <div className="text-sm">
                <p className="font-semibold mb-0.5" style={{ color: "var(--t-text)" }}>This is not your final total</p>
                <p className="leading-relaxed" style={{ color: "var(--t-muted)" }}>
                  {vendorShippingMessage ?? "Vendor shipping is calculated after orders close and will be added separately. You will be notified of your final amount via Telegram before payment is taken."}
                </p>
              </div>
            </div>
          )}


          {error && (
            <div className="p-4 bg-red-50 border border-red-200 text-red-700 rounded-xl text-sm font-medium">
              {error}
            </div>
          )}
          {eligibleGroupBuys.length > 0 && (
            <section className="rounded-xl border border-blue-200 bg-blue-50 p-4 space-y-2">
              <label htmlFor="group-buy-choice" className="block text-sm font-semibold text-blue-950">
                Choose which group buy this order belongs to
              </label>
              <p className="text-xs text-blue-800">
                You belong to more than one group buy that accepts every product in this order.
              </p>
              <select
                id="group-buy-choice"
                value={selectedGroupBuyId}
                onChange={event => {
                  setSelectedGroupBuyId(event.target.value);
                  setError("");
                }}
                disabled={isPending}
                className="w-full rounded-lg border border-blue-200 bg-white px-3 py-2 text-sm text-gray-800"
              >
                {eligibleGroupBuys.map(groupBuy => (
                  <option key={groupBuy.id} value={groupBuy.id}>{groupBuy.name}</option>
                ))}
              </select>
              <p className="text-xs text-blue-800">
                The group buy will recheck availability and recalculate the order before it is saved.
              </p>
            </section>
          )}

        </motion.div>
      </main>

      <div
        className="fixed bottom-0 right-0 backdrop-blur-xl border-t z-20"
        style={{
          left: useDashChrome
            ? (isLgPlus ? "var(--dh-ml, 0px)" : 0)
            : (isMdPlus ? (sidebarExpanded ? 240 : 56) : 0),
          transition: "left 220ms ease",
          background: "var(--t-surface)",
          borderColor: "var(--t-border)",
        }}
      >
        <div className={`max-w-2xl mx-auto px-4 pt-3 ${(useDashChrome ? isLgPlus : isMdPlus) ? "pb-[calc(1rem+env(safe-area-inset-bottom))]" : "pb-[calc(76px+env(safe-area-inset-bottom))]"}`}>
          <div className="flex gap-3 mb-2">
            <button
              onClick={() => setLocation(isWholesale ? "/wholesale" : (draft.groupBuyId ? `/order?gbId=${draft.groupBuyId}` : "/order"))}
              disabled={isPending}
              className="flex-1 h-12 rounded-xl text-sm font-bold flex items-center justify-center gap-2 active:scale-[0.98] transition-all disabled:opacity-50"
              style={{ border: "1px solid var(--t-border)", color: "var(--t-muted)", background: "transparent" }}
            >
              <ArrowLeft className="w-4 h-4" /> Edit
            </button>
            <button
              onClick={handleSubmit}
              disabled={isPending || loadingShippingOptions || shippingOptionsFailed || loadingKitFees || kitFeesFailed || (isTopUp && isNewOrder && (additionAdvice.data?.canAddItems === false || additionAdvice.isPending || additionAdvice.isError)) || (eligibleGroupBuys.length > 0 && !selectedGroupBuyId)}
              className="flex-[2] h-12 rounded-xl text-sm font-bold text-white flex items-center justify-center gap-2 hover:brightness-110 active:scale-[0.98] transition-all disabled:opacity-50"
              style={{ background: "var(--t-blue)" }}
            >
              {isPending ? (
                <Loader2 className="w-5 h-5 animate-spin" />
              ) : (
                <><CheckCircle className="w-4 h-4" /> {eligibleGroupBuys.length > 0 ? "Continue with selected group buy" : isTopUp ? "Add to Order" : draft.orderId ? "Update Order" : "Place Order"}</>
              )}
            </button>
          </div>
          {paymentMessageEnabled && (
            <p className="text-xs text-center border-t pt-2 text-slate-400 border-slate-100" style={{ color: "var(--t-subtle)", borderColor: "var(--t-border)" }}>
              {paymentMessageText ?? "Payments are to be made through the website once sleeping pep confirms"}
            </p>
          )}
        </div>
      </div>

      {showRulesetModal && (
        <RulesetModal
          onAccepted={() => { setShowRulesetModal(false); doSubmit(); }}
          onClose={() => setShowRulesetModal(false)}
        />
      )}
    </div>
    {!useDashChrome && (
      <HubBottomNav
        section={"orders" as HubSection}
        setSection={(s: HubSection) => setLocation(`/account?s=${s}`)}
        hubMoreOpen={false}
        setHubMoreOpen={() => {}}
        account={account}
      />
    )}
    </Chrome>
  );
}
