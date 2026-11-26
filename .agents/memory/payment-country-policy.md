---
name: Payment country eligibility
description: Country restrictions govern joining and ordering, not payments for existing orders.
---

Group-buy allowed/excluded country lists must not restrict payment submissions for an existing order. Account country, shipping country, missing profile country and country-code formatting must not prevent payment.

**Why:** The user explicitly requested no allowed-country restriction on payments after a customer had already sent funds. The previous payment gate also compared expanded country names against ISO-code lists, falsely rejecting eligible destinations.

**How to apply:** Keep country eligibility at joining/ordering. Preserve ownership requirements where applicable, payment-enabled switches, explicit country-leg payment pauses, wallet routing, transaction verification and replay protection. Apply the policy consistently to test amounts, crypto, AnonPay, fiat and combined checkout; do not disable security checks or mark a payment confirmed merely to bypass country eligibility.

New group-buy orders must qualify using both the current account country and the actual delivery country, even for members who already joined. An eligible country leg must not substitute for checking the account's country. Re-check when a member changes an existing order's delivery country.

**Why:** A UK profile could order to Poland because the restriction only checked profile country at joining. The user approved checkout and delivery-country enforcement while preserving existing orders and their payments.

**How to apply:** Respect each group's allowed and excluded lists and normalize names/codes/UK aliases. Preserve existing overseas orders; ordinary address corrections that keep the same country must not retroactively invalidate them. This remains separate from payment eligibility.
