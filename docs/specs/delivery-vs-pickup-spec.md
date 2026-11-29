# Feature Specification: Delivery vs. Store Pickup Fulfillment Options

**Status:** Approved & Scheduled for Implementation  
**Date:** 2026-11-29  
**Target Application:** Fetoh Cookies / Eid Sweets Orders (`artifacts/eid-sweets-orders` + `artifacts/api-server` + `lib/db`)

---

## 1. Goal & Scope
Give customers and cashiers a first-class choice between **Store Pickup (`استلام من المحل`)** and **Home Delivery (`توصيل للمنزل`)** when placing or managing an order, revealing a required detailed address field whenever Delivery is selected while preserving all existing pickup flows, inventory reservations, shift revenue tracking, and bot protection.

---

## 2. Business Rules & Requirements
1. **Fulfillment Methods:**
   - `pickup` (**استلام من المحل / Store Pickup**) — Default selection across Guest Checkout and Quick POS.
   - `delivery` (**توصيل للمنزل / Home Delivery**) — Reveals the required Delivery Address textarea.
2. **Delivery Fee Policy:**
   - Order subtotal and `totalPrice` remain strictly **items-only**.
   - Delivery fees are not calculated or added online; checkout and receipts inform customers that delivery cost is confirmed by phone or paid directly to the delivery courier upon arrival.
3. **Delivery Address Validation & Sanitization:**
   - Single smart textarea with clear guidance (`المنطقة / الشارع / رقم العمارة / الدور والشقة / علامة مميزة`).
   - Required when `deliveryMethod === "delivery"` (`5` to `300` sanitized characters; server rejects missing/short addresses with HTTP `400`).
   - Automatically cleared to `null` when `deliveryMethod === "pickup"` so stale addresses are never stored.
4. **End-to-End Surface Coverage:**
   - **Guest Checkout (`OrderDetails`):** Interactive 2-card selector, conditional address input, dynamic Arabic/English pickup/delivery copy, Turnstile & honeypot preserved.
   - **Order Confirmation (`OnScreenReceipt`):** Displays fulfillment badge and full delivery address for the customer who just placed the order.
   - **Public Track Order (`/track` & `GET /api/orders/track`):** Displays fulfillment badge and masks the delivery address (`maskDeliveryAddress`) for privacy (consistent with `maskCustomerName` and `maskPhoneNumber`).
   - **Quick POS (`QuickOrderPosModal`):** Defaults to `pickup` for fast counter walk-ins with an inline `استلام / توصيل` toggle and compact address input for phone-in delivery orders.
   - **Admin Orders Queue (`/admin/orders`):** Displays distinct `🚚 توصيل` vs `🏪 استلام` badges, 1-line address preview, searchable address matching, filter tabs (`الكل / استلام / توصيل`), full copyable address + editable delivery details in `OrderDetail` (protected by the supervisor override password on `delivered` orders).
   - **Printable Receipt (`PrintableReceipt`) & CSV Export (`GET /api/orders/export`):** Courier-friendly boxed delivery address on printed 72mm receipts and `طريقة الاستلام` + `عنوان التوصيل` columns in CSV exports (sanitized against formula injection).

---

## 3. Data Model (`orders` table)
- `delivery_method`: `varchar(16) NOT NULL DEFAULT 'pickup'` (values: `'pickup' | 'delivery'`), indexed via `orders_delivery_method_idx`.
- `delivery_address`: `text` (nullable; required 5–300 chars when `delivery_method = 'delivery'`, `NULL` when `'pickup'`).
- Existing rows safely backfill to `'pickup'` and `NULL` via idempotent `ALTER TABLE orders ADD COLUMN IF NOT EXISTS ...` in `ensureDatabaseSchema()`.

---

## 4. API Contracts
- `POST /api/orders`: Accepts `deliveryMethod` (default `'pickup'`) and `deliveryAddress`; validates via `HardenedCreateOrderBody`; returns persisted fields.
- `PATCH /api/orders/:orderId`: Accepts `deliveryMethod` and `deliveryAddress`; validates transitions (`pickup` <-> `delivery`), clears address on `pickup`, enforces `>= 5` chars on `delivery`.
- `GET /api/orders`: Supports optional `deliveryMethod=pickup|delivery` query parameter and searches inside `delivery_address`.
- `GET /api/orders/track`: Returns `deliveryMethod` and masked `deliveryAddress`.
- `GET /api/orders/export`: Appends `طريقة الاستلام` and `عنوان التوصيل` CSV columns.

---

## 5. Phased Implementation & Verification Plan
1. Update Drizzle schema (`lib/db/src/schema/eid-sweets.ts`), idempotent SQL initialization (`db-init.service.ts`), and `FallbackOrder` + `maskDeliveryAddress` (`order.service.ts`).
2. Update Express API validation, queries, mutations, tracking privacy, and CSV export (`eid-sweets.ts`).
3. Update shared API schemas (`lib/api-client-react/src/generated/api.schemas.ts`) and AR/EN locale dictionaries.
4. Update `PrintableReceipt.tsx` and `App.tsx` (Guest Checkout, Confirmation, Track Card, Quick POS, Admin Orders Table/Filters/Detail Modal, plus bottom padding fix so floating cart bar does not overlap footer copyright).
5. Add automated Supertest integration tests verifying validation, masking, filtering, updates, and CSV export; run `pnpm run typecheck`, `pnpm test`, and `pnpm run build` (regenerating `api/index.js`); commit and push to `origin/main`.
