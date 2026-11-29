import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { OrderResponse } from '@workspace/api-client-react';

export interface DraftLineItem {
  id: string;
  productId: string | null;
  productName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

interface DraftState {
  halfKitCheckout: { offerId: string; productId: string; version: number; price: number; requestId: string; additionalOffers?: { offerId: string; productId: string; version: number; price: number; requestId: string }[] } | null;
  // Order Identity
  orderId: string | null;
  code: string | null;

  // Group Buy
  groupBuyId: string | null;

  // Customer
  telegramUsername: string;

  // Delivery (selected method from delivery_methods table)
  deliveryMethodId: string;
  deliveryMethod: string;  // display name e.g. "Royal Mail"
  deliveryPrice: number;   // price for the chosen delivery method

  // Vendor Shipping (flat fee from server config)
  vendorShipping: number;

  // Tip (optional)
  tip: number;

  // Notes
  notes: string;

  // Line items
  lineItems: DraftLineItem[];

  // When set, this draft is an "addition" (top-up) of the referenced parent order.
  // The backend keeps delivery free and locks the address to the parent's; this carries
  // the link so the create payload and an existing addition's edit screen stay consistent.
  // isTopUp is always derived from this field (additionOfOrderId !== null) — never stored
  // separately, so the two can never fall out of sync.
  additionOfOrderId: string | null;
  additionRequestId: string | null;
  ensureAdditionRequestId: () => string;

  // Lab Test Contribution ($15 optional)
  testingContribution: number;

  // Order type (e.g. "wholesale" for orders from WholesaleOrder page)
  orderType: string | null;

  // Wholesale vendor chosen by a standard wholesale buyer (server re-validates).
  wholesaleVendorId: string | null;

  // Wholesale shipping address (collected upfront on wholesale page)
  shippingName: string;
  shippingPhone: string;
  shippingEmail: string;
  shippingAddress: string;
  shippingCountry: string;

  // Preferred reshipper (when multiple reshippers serve the same country leg)
  preferredReshipperUsername: string | null;

  // Direct shipping preference (customer requests delivery straight to home address)
  directShippingRequested: boolean;

  // Optional EU onward-delivery preference (reshipper -> member). Never part of any total.
  onwardDeliveryMethod: 'pickup' | 'home' | null;
  // Country used only to preview onward estimates (not sent in payload).
  onwardDeliveryCountry: string | null;

  // Reshipper code (entered by customer to be routed to a specific reshipper)
  reshipperCode: string | null;

  // Admin fee (stored from existing order for edits)
  adminFee: number;
  adminFeeLabel: string | null;

  // Actions
  setGroupBuyId: (id: string | null) => void;
  clearOrderId: () => void;
  setTelegramUsername: (username: string) => void;
  setDeliveryMethod: (id: string, name: string, price: number) => void;
  setVendorShipping: (amount: number) => void;
  setTip: (amount: number) => void;
  setNotes: (notes: string) => void;
  setTestingContribution: (amount: number) => void;
  setPreferredReshipperUsername: (username: string | null) => void;
  setDirectShippingRequested: (value: boolean) => void;
  setReshipperCode: (code: string | null) => void;
  setOnwardDeliveryMethod: (m: 'pickup' | 'home' | null) => void;
  setOnwardDeliveryCountry: (c: string | null) => void;
  setShippingName: (name: string) => void;
  setShippingAddress: (address: string) => void;
  setShippingPhone: (phone: string) => void;
  setShippingEmail: (email: string) => void;
  setShippingCountry: (country: string) => void;

  addLineItem: () => void;
  updateLineItem: (id: string, updates: Partial<DraftLineItem>) => void;
  removeLineItem: (id: string) => void;
  addProductLineItem: (productId: string, productName: string, unitPrice: number) => void;

  loadExistingOrder: (order: OrderResponse) => void;

  // Start a new add-on order for a customer who has already paid
  // Delivery is locked to $0 (already covered by the original order)
  startTopUpOrder: (order: OrderResponse) => void;

  // Cancel the top-up carry-over so delivery can be chosen normally
  clearTopUp: () => void;
  // Start a completely new, separate order in a group buy (normal delivery, own payment).
  startNewOrderInGroup: (groupBuyId: string) => void;

  clearDraft: () => void;
}

const generateId = () => Math.random().toString(36).substring(2, 9);

export const useDraftStore = create<DraftState>()(
  persist(
    (set, get) => ({
      orderId: null,
      code: null,
      groupBuyId: null,
      halfKitCheckout: null,
      telegramUsername: '',
      deliveryMethodId: '',
      deliveryMethod: '',
      deliveryPrice: 0,
      vendorShipping: 0,
      tip: 0,
      notes: '',
      lineItems: [],
      additionOfOrderId: null,
      additionRequestId: null,
      ensureAdditionRequestId: () => {
        const state = get();
        if (state.additionRequestId) return state.additionRequestId;
        const additionRequestId = crypto.randomUUID();
        set({ additionRequestId });
        return additionRequestId;
      },
      testingContribution: 0,
      orderType: null,
      wholesaleVendorId: null,
      shippingName: '',
      shippingPhone: '',
      shippingEmail: '',
      shippingAddress: '',
      shippingCountry: '',
      preferredReshipperUsername: null,
      directShippingRequested: false,
      reshipperCode: null,
      onwardDeliveryMethod: null,
      onwardDeliveryCountry: null,
      adminFee: 0,
      adminFeeLabel: null,

      setGroupBuyId: (groupBuyId) => set((state) => {
        if (groupBuyId !== null) {
          const isChangingGb = groupBuyId !== state.groupBuyId;
          return {
            groupBuyId,
            // Only clear the addition link when actually switching to a different group buy.
            // Preserving it when the GB is the same allows the "Place Another Order" top-up
            // flow to keep its delivery-free state after the OrderForm mounts.
            additionOfOrderId: isChangingGb ? null : state.additionOfOrderId,
            additionRequestId: isChangingGb ? null : state.additionRequestId,
            // When switching to a different group buy, clear stale delivery, line items, and orderId
            ...(isChangingGb
              ? {
                  deliveryMethodId: '',
                  deliveryMethod: '',
                  deliveryPrice: 0,
                  orderId: null,
                  halfKitCheckout: null,
                  code: null,
                  preferredReshipperUsername: null,
                  directShippingRequested: false,
                  lineItems: [{ id: generateId(), productId: '', productName: '', quantity: 1, unitPrice: 0, lineTotal: 0 }],
                }
              : {}),
          };
        }
        return { groupBuyId, halfKitCheckout: null };
      }),

      clearOrderId: () => set({ orderId: null, code: null }),
      setTelegramUsername: (telegramUsername) => set({ telegramUsername }),
      setDeliveryMethod: (deliveryMethodId, deliveryMethod, deliveryPrice) =>
        set({ deliveryMethodId, deliveryMethod, deliveryPrice }),
      setVendorShipping: (vendorShipping) => set({ vendorShipping }),
      setTip: (tip) => set({ tip: Math.max(0, tip) }),
      setNotes: (notes) => set({ notes }),
      setTestingContribution: (testingContribution) => set({ testingContribution: Math.max(0, testingContribution) }),
      setPreferredReshipperUsername: (preferredReshipperUsername) => set({ preferredReshipperUsername }),
      setDirectShippingRequested: (directShippingRequested) => set({ directShippingRequested }),
      setReshipperCode: (reshipperCode) => set({ reshipperCode }),
      setOnwardDeliveryMethod: (onwardDeliveryMethod) => set({ onwardDeliveryMethod }),
      setOnwardDeliveryCountry: (onwardDeliveryCountry) => set({ onwardDeliveryCountry }),
      setShippingName: (shippingName) => set({ shippingName }),
      setShippingAddress: (shippingAddress) => set({ shippingAddress }),
      setShippingPhone: (shippingPhone) => set({ shippingPhone }),
      setShippingEmail: (shippingEmail) => set({ shippingEmail }),
      setShippingCountry: (shippingCountry) => set({ shippingCountry }),

      addLineItem: () => set((state) => state.halfKitCheckout ? {} : ({
        lineItems: [
          ...state.lineItems,
          { id: generateId(), productId: '', productName: '', quantity: 1, unitPrice: 0, lineTotal: 0 }
        ]
      })),

      updateLineItem: (id, updates) => set((state) => state.halfKitCheckout ? {} : ({
        lineItems: state.lineItems.map(item => {
          if (item.id !== id) return item;
          const updatedItem = { ...item, ...updates };
          updatedItem.lineTotal = parseFloat((updatedItem.quantity * updatedItem.unitPrice).toFixed(2));
          return updatedItem;
        })
      })),

      removeLineItem: (id) => set((state) => state.halfKitCheckout ? {} : ({
        lineItems: state.lineItems.filter(item => item.id !== id)
      })),

      addProductLineItem: (productId, productName, unitPrice) => set((state) => {
        if (state.halfKitCheckout) return {};
        const emptyItem = state.lineItems.find(item => !item.productId);
        if (emptyItem) {
          return {
            lineItems: state.lineItems.map(item =>
              item.id === emptyItem.id
                ? { ...item, productId, productName, unitPrice, lineTotal: unitPrice }
                : item
            )
          };
        }
        return {
          lineItems: [
            ...state.lineItems,
            { id: generateId(), productId, productName, quantity: 1, unitPrice, lineTotal: unitPrice }
          ]
        };
      }),

      loadExistingOrder: (order) => {
        const isDirectShipping = (order as any).directShippingRequested === true;
        return set({
          halfKitCheckout: null,
          orderId: order.id,
          code: order.code,
          groupBuyId: (order as any).groupBuyId ?? null,
          telegramUsername: order.telegramUsername,
          // For direct-to-home orders the virtual "__direct_shipping" method must
          // be used so the backend accepts the PUT without looking up the DB row.
          deliveryMethodId: isDirectShipping ? '__direct_shipping' : ((order as any).deliveryMethodId || ''),
          deliveryMethod: order.deliveryMethod,
          deliveryPrice: order.deliveryPrice,
          vendorShipping: order.vendorShipping,
          tip: order.tip,
          notes: order.notes || '',
          // An existing addition keeps free delivery and a locked address on edit; mirror that
          // here so the edit screen shows the same state the backend will enforce.
          // isTopUp is derived from additionOfOrderId !== null — not stored separately.
          additionOfOrderId: (order as any).additionOfOrderId ?? null,
          additionRequestId: null,
          directShippingRequested: isDirectShipping,
          onwardDeliveryMethod: ((order as any).onwardDeliveryMethod === 'pickup' || (order as any).onwardDeliveryMethod === 'home') ? (order as any).onwardDeliveryMethod : null,
          shippingName: (order as any).shippingName ?? '',
          shippingPhone: (order as any).shippingPhone ?? '',
          shippingEmail: (order as any).shippingEmail ?? '',
          shippingAddress: (order as any).shippingAddress ?? '',
          shippingCountry: (order as any).shippingCountry ?? '',
          testingContribution: (order as any).testingContribution ?? 0,
          adminFee: (order as any).adminFee ?? 0,
          adminFeeLabel: (order as any).adminFeeLabel ?? null,
          lineItems: order.lineItems.map(item => ({
            id: generateId(),
            productId: item.productId,
            productName: item.productName,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            lineTotal: item.lineTotal
          }))
        });
      },

      startTopUpOrder: (order) => set({
        halfKitCheckout: null,
        orderId: null,
        code: null,
        groupBuyId: (order as any).groupBuyId ?? null,
        telegramUsername: order.telegramUsername,
        deliveryMethodId: (order as any).deliveryMethodId || '',
        deliveryMethod: order.deliveryMethod,
        deliveryPrice: 0,
        vendorShipping: 0,
        tip: 0,
        notes: '',
        // Link to the parent order; the backend copies its address + routing and forces free
        // shipping. Carry the parent's shipping fields so the review screen shows where it ships.
        // isTopUp is derived from additionOfOrderId !== null — setting this is enough.
        additionOfOrderId: order.id,
        additionRequestId: crypto.randomUUID(),
        orderType: null,
        wholesaleVendorId: null,
        preferredReshipperUsername: null,
        reshipperCode: null,
        onwardDeliveryMethod: null,
        directShippingRequested: (order as any).directShippingRequested === true,
        shippingName: (order as any).shippingName ?? '',
        shippingPhone: (order as any).shippingPhone ?? '',
        shippingEmail: (order as any).shippingEmail ?? '',
        shippingAddress: (order as any).shippingAddress ?? '',
        shippingCountry: (order as any).shippingCountry ?? '',
        adminFee: 0,
        adminFeeLabel: null,
        testingContribution: 0,
        lineItems: [{ id: generateId(), productId: '', productName: '', quantity: 1, unitPrice: 0, lineTotal: 0 }]
      }),

      clearTopUp: () => set({ additionOfOrderId: null, additionRequestId: null, deliveryMethodId: '', deliveryMethod: '', deliveryPrice: 0 }),

      startNewOrderInGroup: (groupBuyId) => set({
        halfKitCheckout: null, orderId: null, code: null, groupBuyId,
        additionOfOrderId: null, additionRequestId: null, orderType: null, wholesaleVendorId: null,
        deliveryMethodId: '', deliveryMethod: '', deliveryPrice: 0, vendorShipping: 0, tip: 0, notes: '',
        adminFee: 0, adminFeeLabel: null, testingContribution: 0,
        lineItems: [{ id: generateId(), productId: '', productName: '', quantity: 1, unitPrice: 0, lineTotal: 0 }],
      }),

      clearDraft: () => set({
        halfKitCheckout: null,
        orderId: null,
        code: null,
        groupBuyId: null,
        telegramUsername: '',
        deliveryMethodId: '',
        deliveryMethod: '',
        deliveryPrice: 0,
        vendorShipping: 0,
        tip: 0,
        notes: '',
        additionOfOrderId: null,
        additionRequestId: null,
        testingContribution: 0,
        orderType: null,
        wholesaleVendorId: null,
        shippingName: '',
        shippingPhone: '',
        shippingEmail: '',
        shippingAddress: '',
        shippingCountry: '',
        preferredReshipperUsername: null,
        directShippingRequested: false,
        reshipperCode: null,
        onwardDeliveryMethod: null,
        onwardDeliveryCountry: null,
        adminFee: 0,
        adminFeeLabel: null,
        lineItems: []
      })
    }),
    { name: 'peps-order-draft' }
  )
);
