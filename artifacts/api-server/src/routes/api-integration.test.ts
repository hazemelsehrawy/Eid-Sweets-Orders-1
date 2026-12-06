import { describe, it, expect, vi } from "vitest";
import request from "supertest";
import app from "../app";
import { verifyCollectedOrderOverride } from "../services/shop-settings.service";
import {
  ADMIN_INITIAL_PASSWORD,
  createSessionToken,
  fallbackUsers,
  hashPassword,
  normalizeWhatsAppNumber,
} from "./eid-sweets";

describe("API HTTP Integration Tests (Supertest)", () => {
  it("GET /categories - should return list of available sweet categories", async () => {
    const res = await request(app).get("/categories");
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThan(0);
    expect(res.body[0]).toHaveProperty("name");
    expect(res.body[0]).toHaveProperty("pricePerUnit");
    expect(res.body[0]).toHaveProperty("availableStock");
  });

  it("FIN-01: POST /orders - unauthenticated guest cannot tamper with depositAmount or paymentStatus", async () => {
    const maliciousOrder = {
      customerName: "عميل مخترق",
      phoneNumber: "01012345678",
      pickupDate: "2026-04-15",
      pickupTime: "11:00",
      items: [{ categoryId: 1, quantity: 2, unit: "kilo" }],
      depositAmount: 500, // Malicious override
      paymentStatus: "paid", // Malicious override
      createdBy: "guest",
    };

    const res = await request(app).post("/orders").send(maliciousOrder);
    expect(res.status).toBe(201);
    // FIN-01 verified: guest deposit forced to 0, payment status forced to unpaid
    expect(res.body.depositAmount).toBe(0);
    expect(res.body.paymentStatus).toBe("unpaid");
    expect(res.body.remainingBalance).toBe(res.body.totalPrice);
  });

  it("FIN-02: POST /orders - disallows unit: half_kilo on items sold as box or piece", async () => {
    // Category 3 is "بيتي فور مشكل فاخر" with unit: "box"
    const invalidUnitOrder = {
      customerName: "أحمد علي",
      phoneNumber: "01099887766",
      pickupDate: "2026-04-15",
      pickupTime: "12:00",
      items: [{ categoryId: 3, quantity: 1, unit: "half_kilo" }],
      createdBy: "guest",
    };

    const res = await request(app).post("/orders").send(invalidUnitOrder);
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("نصف كيلو");
  });

  it("IDOR-01 & IDOR-02: GET /orders/track - enforces orderNumber + phone and masks customer PII", async () => {
    // 1. First place a valid order
    const orderRes = await request(app).post("/orders").send({
      customerName: "سارة محمود",
      phoneNumber: "01098765432",
      pickupDate: "2026-04-16",
      pickupTime: "14:00",
      notes: "ملاحظات سرية للطلب",
      items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      createdBy: "guest",
    });

    const orderNumber = orderRes.body.orderNumber;
    expect(orderNumber).toBeDefined();

    // 2. Reject tracking with empty query
    const emptyRes = await request(app).get("/orders/track");
    expect(emptyRes.status).toBe(400);

    // 3. Reject tracking with short phone (< 10 digits)
    const shortPhoneRes = await request(app).get("/orders/track?phone=123");
    expect(shortPhoneRes.status).toBe(400);

    // 4. Tracking by orderNumber succeeds and PII is masked (IDOR-02)
    const trackByOrderRes = await request(app).get(`/orders/track?orderNumber=${orderNumber}`);
    expect(trackByOrderRes.status).toBe(200);
    expect(Array.isArray(trackByOrderRes.body)).toBe(true);
    expect(trackByOrderRes.body.length).toBe(1);
    expect(trackByOrderRes.body[0].customerName).toBe("سا***");
    expect(trackByOrderRes.body[0].phoneNumber).toContain("****");
    expect(trackByOrderRes.body[0].notes).toBe("");

    // 5. Tracking by phone succeeds and PII is masked (IDOR-02)
    const trackByPhoneRes = await request(app).get("/orders/track?phone=01098765432");
    expect(trackByPhoneRes.status).toBe(200);
    expect(Array.isArray(trackByPhoneRes.body)).toBe(true);
    expect(trackByPhoneRes.body.length).toBe(1);
    expect(trackByPhoneRes.body[0].customerName).toBe("سا***");
  });

  it("SEC-04: POST /staff/login - rejects empty username", async () => {
    const res = await request(app).post("/staff/login").send({
      username: "",
      password: ADMIN_INITIAL_PASSWORD,
      role: "owner",
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("اسم المستخدم مطلوب");
  });

  it("SEC-06: POST /staff/login - successful owner login sets HttpOnly SameSite=Strict cookie without leaking raw token in JSON", async () => {
    const res = await request(app).post("/staff/login").send({
      username: "admin",
      password: ADMIN_INITIAL_PASSWORD,
      role: "owner",
    });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.token).toBeUndefined();

    const rawCookies = res.headers["set-cookie"];
    const cookies: string[] = Array.isArray(rawCookies)
      ? rawCookies
      : typeof rawCookies === "string"
      ? [rawCookies]
      : [];
    expect(cookies.length).toBeGreaterThan(0);
    const sessionCookie = cookies.find((c: string) => c.startsWith("staff_session="));
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie).toContain("SameSite=Strict");
    expect(sessionCookie).toContain("HttpOnly");
  });

  it("SEC-03: POST /staff/claim-owner - blocks claiming when owner already exists", async () => {
    const token = createSessionToken(1);
    const res = await request(app)
      .post("/staff/claim-owner")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("مالك المتجر");
  });

  it("GET /orders - requires staff authorization", async () => {
    const unauthRes = await request(app).get("/orders");
    expect(unauthRes.status).toBe(401);

    const validToken = createSessionToken(1);
    const authRes = await request(app)
      .get("/orders")
      .set("Authorization", `Bearer ${validToken}`);

    expect(authRes.status).toBe(200);
    expect(Array.isArray(authRes.body)).toBe(true);
  });

  it("normalizeWhatsAppNumber - formats Egyptian phone numbers correctly", () => {
    expect(normalizeWhatsAppNumber("01012345678")).toBe("201012345678");
    expect(normalizeWhatsAppNumber("01198765432")).toBe("201198765432");
    expect(normalizeWhatsAppNumber("01234567890")).toBe("201234567890");
    expect(normalizeWhatsAppNumber("01555555555")).toBe("201555555555");
    expect(normalizeWhatsAppNumber("201012345678")).toBe("201012345678");
    expect(normalizeWhatsAppNumber("+20-101-234-5678")).toBe("201012345678");
  });

  it("GET /customers - requires staff authorization and classifies direct vs other customers", async () => {
    const unauthRes = await request(app).get("/customers");
    expect(unauthRes.status).toBe(401);

    const validToken = createSessionToken(1);

    // Create a direct POS customer order as authenticated staff
    const posRes = await request(app)
      .post("/orders")
      .set("Authorization", `Bearer ${validToken}`)
      .send({
        customerName: "عميل مباشر",
        phoneNumber: "01088887777",
        pickupDate: "2026-04-16",
        pickupTime: "استلام فوري (كاشير)",
        paymentMethod: "cash",
        paymentStatus: "paid",
        depositAmount: 100,
        createdBy: "admin",
        status: "delivered",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(posRes.status).toBe(201);

    const authRes = await request(app)
      .get("/customers")
      .set("Authorization", `Bearer ${validToken}`);

    expect(authRes.status).toBe(200);
    expect(Array.isArray(authRes.body)).toBe(true);
    expect(authRes.body.length).toBeGreaterThanOrEqual(2);

    const directCustomer = authRes.body.find((c: any) => c.phoneNumber === "01088887777");
    expect(directCustomer).toBeDefined();
    expect(directCustomer.customerType).toBe("direct");
    expect(directCustomer.directOrdersCount).toBe(1);
    expect(directCustomer.otherOrdersCount).toBe(0);

    const onlineCustomer = authRes.body.find((c: any) => c.customerType === "other");
    expect(onlineCustomer).toBeDefined();
    expect(onlineCustomer.otherOrdersCount).toBeGreaterThanOrEqual(1);
    expect(onlineCustomer).toHaveProperty("normalizedPhone");

    // Two different customer names sharing the same phone should both appear
    const sharedPhoneRes = await request(app)
      .post("/orders")
      .set("Authorization", `Bearer ${validToken}`)
      .send({
        customerName: "سارة إبراهيم",
        phoneNumber: "01088887777",
        pickupDate: "2026-04-17",
        pickupTime: "04:00 م",
        paymentMethod: "cash",
        paymentStatus: "unpaid",
        createdBy: "guest",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(sharedPhoneRes.status).toBe(201);

    const afterSharedRes = await request(app)
      .get("/customers")
      .set("Authorization", `Bearer ${validToken}`);
    expect(afterSharedRes.status).toBe(200);
    const matchingPhoneEntries = afterSharedRes.body.filter((c: any) => c.phoneNumber === "01088887777");
    expect(matchingPhoneEntries.length).toBe(2);
    expect(matchingPhoneEntries.some((c: any) => c.customerType === "direct")).toBe(true);
    expect(matchingPhoneEntries.some((c: any) => c.customerType === "other" && c.customerName === "سارة إبراهيم")).toBe(true);
  });

  it("GET /orders/:orderId - retrieves any order by id (not only the latest) even after status change", async () => {
    const validToken = createSessionToken(1);

    const firstOrderRes = await request(app)
      .post("/orders")
      .send({
        customerName: "أول طلب",
        phoneNumber: "01077771111",
        pickupDate: "2026-04-20",
        pickupTime: "11:00",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(firstOrderRes.status).toBe(201);
    const firstId = firstOrderRes.body.id;

    const secondOrderRes = await request(app)
      .post("/orders")
      .send({
        customerName: "ثاني طلب",
        phoneNumber: "01077772222",
        pickupDate: "2026-04-20",
        pickupTime: "12:00",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(secondOrderRes.status).toBe(201);

    // Fetch the older (first) order by ID directly
    const fetchOldRes = await request(app)
      .get(`/orders/${firstId}`)
      .set("Authorization", `Bearer ${validToken}`);
    expect(fetchOldRes.status).toBe(200);
    expect(fetchOldRes.body.id).toBe(firstId);
    expect(fetchOldRes.body.customerName).toBe("أول طلب");

    // Accept the order and verify it is still retrievable by ID with updated status
    const patchRes = await request(app)
      .patch(`/orders/${firstId}`)
      .set("Authorization", `Bearer ${validToken}`)
      .send({ status: "accepted" });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.status).toBe("accepted");

    const fetchAfterAcceptRes = await request(app)
      .get(`/orders/${firstId}`)
      .set("Authorization", `Bearer ${validToken}`);
    expect(fetchAfterAcceptRes.status).toBe(200);
    expect(fetchAfterAcceptRes.body.id).toBe(firstId);
    expect(fetchAfterAcceptRes.body.status).toBe("accepted");
  });

  it("GET /dashboard/analytics - filters accurately by specific date, today, week, month, and aggregates kilo + half_kilo counts", async () => {
    const validToken = createSessionToken(1);
    const todayCairo = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Cairo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());

    // Create two delivered orders on a specific historical date (with both kilo & half_kilo of category 1)
    const specificDate = "2026-02-14";
    const ord1 = await request(app)
      .post("/orders")
      .set("Authorization", `Bearer ${validToken}`)
      .send({
        customerName: "عميل يوم محدد 1",
        phoneNumber: "01066661111",
        pickupDate: specificDate,
        pickupTime: "11:00",
        status: "delivered",
        createdBy: "admin",
        items: [{ categoryId: 1, quantity: 2, unit: "kilo" }],
      });
    expect(ord1.status).toBe(201);

    const ord2 = await request(app)
      .post("/orders")
      .set("Authorization", `Bearer ${validToken}`)
      .send({
        customerName: "عميل يوم محدد 2",
        phoneNumber: "01066662222",
        pickupDate: specificDate,
        pickupTime: "12:00",
        status: "delivered",
        createdBy: "admin",
        items: [{ categoryId: 1, quantity: 1, unit: "half_kilo" }],
      });
    expect(ord2.status).toBe(201);

    // Create a delivered order for today
    const ordToday = await request(app)
      .post("/orders")
      .set("Authorization", `Bearer ${validToken}`)
      .send({
        customerName: "عميل اليوم",
        phoneNumber: "01066663333",
        pickupDate: todayCairo,
        pickupTime: "01:00 م",
        status: "delivered",
        createdBy: "admin",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(ordToday.status).toBe(201);

    // 1. Specific date filter returns ONLY the 2 orders on 2026-02-14
    const specificRes = await request(app)
      .get(`/dashboard/analytics?timeframe=custom&date=${specificDate}&statusMode=delivered`)
      .set("Authorization", `Bearer ${validToken}`);
    expect(specificRes.status).toBe(200);
    expect(specificRes.body.summary.totalOrders).toBe(2);
    expect(specificRes.body.summary.totalWeightKg).toBe(2.5);
    expect(specificRes.body.dailyOrders).toHaveLength(1);
    expect(specificRes.body.dailyOrders[0].date).toBe(specificDate);

    const cat1 = specificRes.body.categoryTotals.find((c: any) => c.categoryId === 1);
    expect(cat1).toBeDefined();
    expect(cat1.ordersCount).toBe(2);
    expect(cat1.kilosSold).toBe(2);
    expect(cat1.halfKilosSold).toBe(1);
    expect(cat1.totalWeightKg).toBe(2.5);

    // 2. Today timeframe returns ONLY today's orders (excludes 2026-02-14)
    const todayRes = await request(app)
      .get("/dashboard/analytics?timeframe=today&statusMode=delivered")
      .set("Authorization", `Bearer ${validToken}`);
    expect(todayRes.status).toBe(200);
    expect(todayRes.body.dailyOrders.every((d: any) => d.date === todayCairo)).toBe(true);
    expect(todayRes.body.dailyOrders.some((d: any) => d.date === specificDate)).toBe(false);

    // 3. Empty date returns zero orders (not full season!)
    const emptyDateRes = await request(app)
      .get("/dashboard/analytics?timeframe=custom&date=2025-01-01&statusMode=delivered")
      .set("Authorization", `Bearer ${validToken}`);
    expect(emptyDateRes.status).toBe(200);
    expect(emptyDateRes.body.summary.totalOrders).toBe(0);
    expect(emptyDateRes.body.summary.totalRevenue).toBe(0);
    expect(emptyDateRes.body.categoryTotals).toEqual([]);
  });

  it("Staff Shifts & Per-Employee Delivered Revenue: tracks shifts, simultaneous multi-staff isolation, off-shift deliveries, and Owner-only profiles", async () => {
    const ownerToken = createSessionToken(1);

    // Add a regular staff cashier to fallbackUsers for multi-staff test
    const cashierId = 99;
    if (!fallbackUsers.some((u) => u.id === cashierId)) {
      fallbackUsers.push({
        id: cashierId,
        username: "cashier_ali",
        fullName: "علي كاشير",
        email: "ali@local",
        passwordHash: hashPassword("pass123"),
        role: "staff",
        status: "approved",
        staffAccess: true,
        permissions: ["orders"],
      });
    }
    const staffToken = createSessionToken(cashierId);

    const todayCairo = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Cairo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());

    // 1. Non-owner staff CANNOT place/deliver a POS order before starting a shift (403 SHIFT_REQUIRED)
    const offShiftStaffBlocked = await request(app)
      .post("/orders")
      .set("Authorization", `Bearer ${staffToken}`)
      .send({
        customerName: "عميل مباشر",
        phoneNumber: "01055550001",
        pickupDate: todayCairo,
        pickupTime: "استلام فوري (كاشير)",
        paymentMethod: "cash",
        paymentStatus: "paid",
        depositAmount: 100,
        createdBy: "admin",
        status: "delivered",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(offShiftStaffBlocked.status).toBe(403);
    expect(offShiftStaffBlocked.body.code).toBe("SHIFT_REQUIRED");

    // Owner (exempt from mandatory shift lock) delivers an off-shift POS order
    const offShiftPosRes = await request(app)
      .post("/orders")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        customerName: "عميل مباشر",
        phoneNumber: "01055550001",
        pickupDate: todayCairo,
        pickupTime: "استلام فوري (كاشير)",
        paymentMethod: "cash",
        paymentStatus: "paid",
        depositAmount: 100,
        createdBy: "admin",
        status: "delivered",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(offShiftPosRes.status).toBe(201);
    const offShiftPrice = offShiftPosRes.body.totalPrice;

    // 2. Staff starts shift (201), duplicate start rejected (409)
    const startRes = await request(app)
      .post("/shifts/start")
      .set("Authorization", `Bearer ${staffToken}`);
    expect(startRes.status).toBe(201);
    expect(startRes.body.shift.status).toBe("active");

    const dupStartRes = await request(app)
      .post("/shifts/start")
      .set("Authorization", `Bearer ${staffToken}`);
    expect(dupStartRes.status).toBe(409);

    // 3. Owner starts shift simultaneously on another session
    const ownerStartRes = await request(app)
      .post("/shifts/start")
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(ownerStartRes.status).toBe(201);

    // 4. Staff creates a delivered POS sale (instapay) + marks an online pending order delivered (vodafone_cash)
    const staffPosRes = await request(app)
      .post("/orders")
      .set("Authorization", `Bearer ${staffToken}`)
      .send({
        customerName: "عميل مباشر",
        phoneNumber: "01055550002",
        pickupDate: todayCairo,
        pickupTime: "استلام فوري (كاشير)",
        paymentMethod: "instapay",
        paymentStatus: "paid",
        depositAmount: 200,
        createdBy: "admin",
        status: "delivered",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(staffPosRes.status).toBe(201);

    const onlinePendingRes = await request(app)
      .post("/orders")
      .send({
        customerName: "عميل أونلاين",
        phoneNumber: "01055550003",
        pickupDate: todayCairo,
        pickupTime: "04:00 م",
        paymentMethod: "vodafone_cash",
        items: [{ categoryId: 1, quantity: 2, unit: "kilo" }],
      });
    expect(onlinePendingRes.status).toBe(201);

    const deliverRes = await request(app)
      .patch(`/orders/${onlinePendingRes.body.id}`)
      .set("Authorization", `Bearer ${staffToken}`)
      .send({ status: "delivered", paymentMethod: "vodafone_cash" });
    expect(deliverRes.status).toBe(200);

    // Owner makes a separate POS sale during owner's active shift — should NOT mix with cashier_ali's shift
    const ownerPosRes = await request(app)
      .post("/orders")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        customerName: "عميل مباشر",
        phoneNumber: "01055550004",
        pickupDate: todayCairo,
        pickupTime: "استلام فوري (كاشير)",
        paymentMethod: "card",
        paymentStatus: "paid",
        createdBy: "admin",
        status: "delivered",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(ownerPosRes.status).toBe(201);

    // 5. GET /shifts/me hides revenue & payment breakdown from non-owner staff (blind handover)
    const meRes = await request(app)
      .get("/shifts/me")
      .set("Authorization", `Bearer ${staffToken}`);
    expect(meRes.status).toBe(200);
    const expectedStaffShiftRev = Number(
      (staffPosRes.body.totalPrice + onlinePendingRes.body.totalPrice).toFixed(2),
    );
    expect(meRes.body.activeShift.deliveredOrdersCount).toBe(2);
    expect(meRes.body.activeShift.deliveredRevenue).toBeNull();
    expect(meRes.body.activeShift.paymentBreakdown).toBeNull();
    expect(meRes.body.activeShift.revenueHidden).toBe(true);

    // 6. RBAC: regular staff cannot access Owner-only overview or employee profile
    const forbiddenOverview = await request(app)
      .get("/shifts/overview")
      .set("Authorization", `Bearer ${staffToken}`);
    expect(forbiddenOverview.status).toBe(403);

    const forbiddenProfile = await request(app)
      .get(`/staff/users/${cashierId}/revenue-profile`)
      .set("Authorization", `Bearer ${staffToken}`);
    expect(forbiddenProfile.status).toBe(403);

    // 7. Staff ends shift with handover notes -> freezes totals, still redacted from staff response
    const endRes = await request(app)
      .post("/shifts/end")
      .set("Authorization", `Bearer ${staffToken}`)
      .send({ notes: "تم تسليم الدرج كامل" });
    expect(endRes.status).toBe(200);
    expect(endRes.body.shift.status).toBe("closed");
    expect(endRes.body.shift.deliveredOrdersCount).toBe(2);
    expect(endRes.body.shift.deliveredRevenue).toBeNull();
    expect(endRes.body.shift.paymentBreakdown).toBeNull();
    expect(endRes.body.shift.revenueHidden).toBe(true);
    expect(endRes.body.shift.notes).toBe("تم تسليم الدرج كامل");

    // 8. Owner views /shifts/overview and /staff/users/:userId/revenue-profile
    const overviewRes = await request(app)
      .get("/shifts/overview")
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(overviewRes.status).toBe(200);
    expect(overviewRes.body.closedShifts.some((s: any) => s.userId === String(cashierId))).toBe(true);
    expect(overviewRes.body.activeShifts.some((s: any) => s.userId === "1")).toBe(true);

    const profileRes = await request(app)
      .get(`/staff/users/${cashierId}/revenue-profile?timeframe=today`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(profileRes.status).toBe(200);
    expect(profileRes.body.employee.username).toBe("cashier_ali");
    expect(profileRes.body.days).toHaveLength(1);
    const todayDay = profileRes.body.days[0];
    expect(todayDay.date).toBe(todayCairo);
    // Staff has 2 in-shift deliveries and 0 off-shift deliveries (off-shift work blocked)
    expect(todayDay.deliveredOrdersCount).toBe(2);
    expect(todayDay.offShiftOrdersCount).toBe(0);
    expect(todayDay.offShiftRevenue).toBe(0);
    expect(todayDay.deliveredRevenue).toBe(expectedStaffShiftRev);
    expect(todayDay.paymentBreakdown.cash).toBe(0);
    expect(todayDay.paymentBreakdown.instapay).toBe(staffPosRes.body.totalPrice);
    expect(todayDay.paymentBreakdown.vodafone_cash).toBe(onlinePendingRes.body.totalPrice);

    // Owner's off-shift delivery attribution is still recorded under Owner profile
    const ownerProfileRes = await request(app)
      .get("/staff/users/1/revenue-profile?timeframe=today")
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(ownerProfileRes.status).toBe(200);
    const ownerToday = ownerProfileRes.body.days[0];
    expect(ownerToday.offShiftOrdersCount).toBeGreaterThanOrEqual(1);
    expect(ownerToday.offShiftRevenue).toBeGreaterThanOrEqual(offShiftPrice);

    // Owner closing their own shift still receives full revenue & payment breakdown
    const ownerEndRes = await request(app)
      .post("/shifts/end")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    expect(ownerEndRes.status).toBe(200);
    expect(typeof ownerEndRes.body.shift.deliveredRevenue).toBe("number");
    expect(ownerEndRes.body.shift.paymentBreakdown).toBeTruthy();
  });
});

describe("Staff User Workflow & Security Audit Regressions", () => {
  const ownerToken = createSessionToken(1);

  it("supports x-staff-session header auth, case-insensitive/email login, and distinct pending vs disabled 403 notices", async () => {
    // 1. Register mixed-case staff user -> stored lowercased & pending
    const regRes = await request(app).post("/staff/register").send({
      username: "Cashier_Case",
      fullName: "Nour ElDin",
      email: "nour@fetoh.test",
      password: "Password123",
    });
    expect(regRes.status).toBe(201);

    // 2. Pending login returns pendingApproval: true
    const pendingLogin = await request(app).post("/staff/login").send({
      username: "CASHIER_CASE",
      password: "Password123",
      role: "staff",
    });
    expect(pendingLogin.status).toBe(403);
    expect(pendingLogin.body.pendingApproval).toBe(true);
    expect(pendingLogin.body.accountDisabled).toBe(false);

    // 3. Approve staff & verify 'team' permission cannot be assigned to non-owner staff
    const listRes = await request(app)
      .get("/staff/users")
      .set("x-staff-session", ownerToken);
    expect(listRes.status).toBe(200);
    const nour = listRes.body.find((u: any) => u.username === "cashier_case");
    expect(nour).toBeDefined();

    const patchRes = await request(app)
      .patch(`/staff/users/${nour.userId}`)
      .set("x-staff-session", ownerToken)
      .send({ staffAccess: true, status: "approved", permissions: ["orders", "team"] });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.permissions).toEqual(["orders"]);

    // 4. Login via email with mixed case sets HttpOnly cookie (without leaking token in JSON)
    const emailLogin = await request(app).post("/staff/login").send({
      username: "NOUR@FETOH.TEST",
      password: "Password123",
      role: "staff",
    });
    expect(emailLogin.status).toBe(200);
    expect(emailLogin.body.token).toBeUndefined();
    const rawCookies = emailLogin.headers["set-cookie"];
    const cookieList: string[] = Array.isArray(rawCookies)
      ? rawCookies
      : typeof rawCookies === "string"
      ? [rawCookies]
      : [];
    const staffCookieEntry = cookieList.find((c) => c.startsWith("staff_session=")) || "";
    const staffToken = decodeURIComponent(staffCookieEntry.split(";")[0].replace(/^staff_session=/, ""));
    expect(staffToken).toBeTruthy();

    // 5. Authenticate exclusively with x-staff-session (no Authorization header or cookie)
    const accessRes = await request(app)
      .get("/staff/access")
      .set("x-staff-session", staffToken);
    expect(accessRes.status).toBe(200);
    expect(accessRes.body.staffAccess).toBe(true);
    expect(accessRes.body.name).toBe("Nour ElDin");
    expect(accessRes.body.username).toBe("cashier_case");

    // 6. Disable staff -> login returns accountDisabled: true
    const disableRes = await request(app)
      .patch(`/staff/users/${nour.userId}`)
      .set("x-staff-session", ownerToken)
      .send({ staffAccess: false });
    expect(disableRes.status).toBe(200);

    const disabledLogin = await request(app).post("/staff/login").send({
      username: "cashier_case",
      password: "Password123",
      role: "staff",
    });
    expect(disabledLogin.status).toBe(403);
    expect(disabledLogin.body.pendingApproval).toBe(false);
    expect(disabledLogin.body.accountDisabled).toBe(true);
  });

  it("enforces inventory-only permission boundaries and blocks owner deletion + auto-closes deleted staff shifts", async () => {
    const invUser = {
      id: 992,
      username: "inv_only_user",
      fullName: "Inventory Manager",
      email: "inv@fetoh.test",
      passwordHash: hashPassword("inv1234"),
      role: "staff" as const,
      status: "approved" as const,
      staffAccess: true,
      permissions: ["inventory" as const],
    };
    fallbackUsers.push(invUser);
    const invToken = createSessionToken(invUser.id);

    // inventory-only staff cannot access GET /orders without an active shift (403 SHIFT_REQUIRED)
    const preShiftOrdersRes = await request(app)
      .get("/orders")
      .set("x-staff-session", invToken);
    expect(preShiftOrdersRes.status).toBe(403);
    expect(preShiftOrdersRes.body.code).toBe("SHIFT_REQUIRED");

    // inventory-only staff CAN start a shift (201), then read GET /orders (for Stock Demand)
    const shiftStartRes = await request(app)
      .post("/shifts/start")
      .set("x-staff-session", invToken);
    expect(shiftStartRes.status).toBe(201);

    const ordersRes = await request(app)
      .get("/orders")
      .set("x-staff-session", invToken);
    expect(ordersRes.status).toBe(200);

    // inventory-only staff submitting createdBy: admin is downgraded to guest/pending
    const orderAttempt = await request(app)
      .post("/orders")
      .set("x-staff-session", invToken)
      .send({
        customerName: "عميل غير مصرح",
        phoneNumber: "01055551111",
        pickupDate: "2026-04-20",
        pickupTime: "12:00",
        createdBy: "admin",
        status: "delivered",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(orderAttempt.status).toBe(201);
    expect(orderAttempt.body.createdBy).toBe("guest");
    expect(orderAttempt.body.status).toBe("pending");

    // Cannot delete Owner account (400)
    const delOwnerRes = await request(app)
      .delete("/staff/users/1")
      .set("x-staff-session", ownerToken);
    expect(delOwnerRes.status).toBe(400);

    // Grant cashier active shift then delete user -> active shift auto-closed
    const tempStaff = {
      id: 993,
      username: "temp_cashier",
      fullName: "Temp Cashier",
      email: "temp@fetoh.test",
      passwordHash: hashPassword("temp1234"),
      role: "staff" as const,
      status: "approved" as const,
      staffAccess: true,
      permissions: ["orders" as const],
    };
    fallbackUsers.push(tempStaff);
    const tempToken = createSessionToken(tempStaff.id);
    const startTempShift = await request(app)
      .post("/shifts/start")
      .set("x-staff-session", tempToken);
    expect(startTempShift.status).toBe(201);

    const delStaffRes = await request(app)
      .delete(`/staff/users/${tempStaff.id}`)
      .set("x-staff-session", ownerToken);
    expect(delStaffRes.status).toBe(200);

    const overviewRes = await request(app)
      .get("/shifts/overview")
      .set("x-staff-session", ownerToken);
    expect(overviewRes.status).toBe(200);
    expect(overviewRes.body.activeShifts.some((s: any) => s.userId === String(tempStaff.id))).toBe(false);
  });

  it("auto-marks delivered orders paid, recalculates closed shifts on revert/paymentMethod edit, and allows owner force-end", async () => {
    const revStaff = {
      id: 994,
      username: "rev_cashier",
      fullName: "Revenue Cashier",
      email: "rev@fetoh.test",
      passwordHash: hashPassword("rev1234"),
      role: "staff" as const,
      status: "approved" as const,
      staffAccess: true,
      permissions: ["orders" as const],
    };
    fallbackUsers.push(revStaff);
    const revToken = createSessionToken(revStaff.id);

    // 1. Start shift
    const sRes = await request(app).post("/shifts/start").set("x-staff-session", revToken);
    expect(sRes.status).toBe(201);
    const shiftId = sRes.body.shift.id;

    // 2. Non-owner cannot force-end shift (403)
    const nonOwnerForce = await request(app)
      .post(`/shifts/${shiftId}/force-end`)
      .set("x-staff-session", revToken)
      .send({});
    expect(nonOwnerForce.status).toBe(403);

    // 3. Create 2 guest orders & deliver both via PATCH
    const o1 = await request(app).post("/orders").send({
      customerName: "عميل 1",
      phoneNumber: "01055552201",
      pickupDate: "2026-04-21",
      pickupTime: "01:00 م",
      items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
    });
    const o2 = await request(app).post("/orders").send({
      customerName: "عميل 2",
      phoneNumber: "01055552202",
      pickupDate: "2026-04-21",
      pickupTime: "02:00 م",
      items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
    });

    const d1 = await request(app)
      .patch(`/orders/${o1.body.id}`)
      .set("x-staff-session", revToken)
      .send({ status: "delivered", paymentMethod: "cash" });
    expect(d1.status).toBe(200);
    // Auto-settled Paid on delivered transition
    expect(d1.body.paymentStatus).toBe("paid");
    expect(d1.body.remainingBalance).toBe(0);
    expect(d1.body.depositAmount).toBe(o1.body.totalPrice);

    const d2 = await request(app)
      .patch(`/orders/${o2.body.id}`)
      .set("x-staff-session", revToken)
      .send({ status: "delivered", paymentMethod: "card" });
    expect(d2.status).toBe(200);

    // 4. Owner force-ends the shift cleanly
    const forceEndRes = await request(app)
      .post(`/shifts/${shiftId}/force-end`)
      .set("x-staff-session", ownerToken)
      .send({ notes: "إغلاق إداري" });
    expect(forceEndRes.status).toBe(200);
    expect(forceEndRes.body.shift.status).toBe("closed");
    expect(forceEndRes.body.shift.deliveredOrdersCount).toBe(2);
    expect(forceEndRes.body.shift.notes).toBe("إغلاق إداري");

    // 5. Edit paymentMethod of delivered order #2 while shift is already closed (card -> instapay)
    const methodEdit = await request(app)
      .patch(`/orders/${o2.body.id}`)
      .set("x-staff-session", ownerToken)
      .send({ paymentMethod: "instapay" });
    expect(methodEdit.status).toBe(200);

    // 6. Revert order #1 out of delivered back to ready -> closed shift snapshot recalculates!
    const revertRes = await request(app)
      .patch(`/orders/${o1.body.id}`)
      .set("x-staff-session", ownerToken)
      .send({ status: "ready" });
    expect(revertRes.status).toBe(200);

    const profileRes = await request(app)
      .get(`/staff/users/${revStaff.id}/revenue-profile`)
      .set("x-staff-session", ownerToken);
    expect(profileRes.status).toBe(200);
    expect(profileRes.body.summary.totalOrders).toBe(1);
    expect(profileRes.body.summary.totalRevenue).toBe(o2.body.totalPrice);
    expect(profileRes.body.summary.paymentBreakdown.cash).toBe(0);
    expect(profileRes.body.summary.paymentBreakdown.card).toBe(0);
    expect(profileRes.body.summary.paymentBreakdown.instapay).toBe(o2.body.totalPrice);
  });
});

describe("Collected Order Override Password Protection", () => {
  const ownerToken = createSessionToken(1);

  it("enforces fail-closed protection when unset, requires valid admin PIN for staff, logs audit note, recalculates closed shifts, and lets owner bypass & change PIN", async () => {
    const cashier = {
      id: 995,
      username: "pin_cashier",
      fullName: "PIN Cashier",
      email: "pin@fetoh.test",
      passwordHash: hashPassword("pin1234"),
      role: "staff" as const,
      status: "approved" as const,
      staffAccess: true,
      permissions: ["orders" as const],
    };
    fallbackUsers.push(cashier);
    const staffToken = createSessionToken(cashier.id);

    // Ensure clean state (no override password configured initially)
    await request(app).delete("/staff/override-password").set("x-staff-session", ownerToken);

    // 1. Non-owner staff cannot inspect or modify override password settings
    const staffGetPin = await request(app)
      .get("/staff/override-password")
      .set("x-staff-session", staffToken);
    expect(staffGetPin.status).toBe(403);

    const staffPutPin = await request(app)
      .put("/staff/override-password")
      .set("x-staff-session", staffToken)
      .send({ newPassword: "1234" });
    expect(staffPutPin.status).toBe(403);

    // 2. Owner checks status -> initially unconfigured
    const initialStatus = await request(app)
      .get("/staff/override-password")
      .set("x-staff-session", ownerToken);
    expect(initialStatus.status).toBe(200);
    expect(initialStatus.body.isConfigured).toBe(false);

    // 3. Staff starts shift and marks an order delivered (collected)
    const startShiftRes = await request(app)
      .post("/shifts/start")
      .set("x-staff-session", staffToken);
    expect(startShiftRes.status).toBe(201);
    const shiftId = startShiftRes.body.shift.id;

    const order1Res = await request(app).post("/orders").send({
      customerName: "عميل محمي 1",
      phoneNumber: "01055553301",
      pickupDate: "2026-04-22",
      pickupTime: "03:00 م",
      items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
    });
    const order2Res = await request(app).post("/orders").send({
      customerName: "عميل محمي 2",
      phoneNumber: "01055553302",
      pickupDate: "2026-04-22",
      pickupTime: "04:00 م",
      items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
    });
    expect(order1Res.status).toBe(201);
    expect(order2Res.status).toBe(201);

    const deliver1 = await request(app)
      .patch(`/orders/${order1Res.body.id}`)
      .set("x-staff-session", staffToken)
      .send({ status: "delivered", paymentMethod: "cash" });
    expect(deliver1.status).toBe(200);

    const deliver2 = await request(app)
      .patch(`/orders/${order2Res.body.id}`)
      .set("x-staff-session", staffToken)
      .send({ status: "delivered", paymentMethod: "instapay" });
    expect(deliver2.status).toBe(200);

    // Staff ends shift -> shift #shiftId is closed with 2 delivered orders
    const endShiftRes = await request(app)
      .post("/shifts/end")
      .set("x-staff-session", staffToken)
      .send({});
    expect(endShiftRes.status).toBe(200);
    expect(endShiftRes.body.shift.deliveredOrdersCount).toBe(2);

    // Start a fresh shift before testing collected-order override enforcement
    const secondShiftRes = await request(app)
      .post("/shifts/start")
      .set("x-staff-session", staffToken);
    expect(secondShiftRes.status).toBe(201);

    // 4. Fail-closed: staff cannot revert a delivered order while override PIN is unset
    const blockedUnconfigured = await request(app)
      .patch(`/orders/${order1Res.body.id}`)
      .set("x-staff-session", staffToken)
      .send({ status: "rejected" });
    expect(blockedUnconfigured.status).toBe(403);
    expect(blockedUnconfigured.body.code).toBe("OVERRIDE_NOT_CONFIGURED");

    const bulkBlockedUnconfigured = await request(app)
      .post("/orders/bulk-status")
      .set("x-staff-session", staffToken)
      .send({ orderIds: [order1Res.body.id], status: "rejected" });
    expect(bulkBlockedUnconfigured.status).toBe(403);
    expect(bulkBlockedUnconfigured.body.code).toBe("OVERRIDE_NOT_CONFIGURED");

    // 5. Owner sets a 6-char PIN (short <6 rejected with 400)
    const shortPin = await request(app)
      .put("/staff/override-password")
      .set("x-staff-session", ownerToken)
      .send({ newPassword: "1234" });
    expect(shortPin.status).toBe(400);

    const setPin = await request(app)
      .put("/staff/override-password")
      .set("x-staff-session", ownerToken)
      .send({ newPassword: "482910" });
    expect(setPin.status).toBe(200);
    expect(setPin.body.isConfigured).toBe(true);

    // 6. Staff attempts edit on delivered order without password or with wrong password -> 403
    const missingPwdRes = await request(app)
      .patch(`/orders/${order1Res.body.id}`)
      .set("x-staff-session", staffToken)
      .send({ status: "rejected" });
    expect(missingPwdRes.status).toBe(403);
    expect(missingPwdRes.body.code).toBe("OVERRIDE_PASSWORD_REQUIRED");

    const wrongPwdRes = await request(app)
      .patch(`/orders/${order1Res.body.id}`)
      .set("x-staff-session", staffToken)
      .send({ status: "rejected", overridePassword: "000000" });
    expect(wrongPwdRes.status).toBe(403);
    expect(wrongPwdRes.body.code).toBe("OVERRIDE_PASSWORD_INVALID");

    // 7. Staff provides valid PIN + reason -> succeeds, logs audit note, and updates closed shift snapshot
    const validOverrideRes = await request(app)
      .patch(`/orders/${order1Res.body.id}`)
      .set("x-staff-session", staffToken)
      .send({
        status: "rejected",
        overridePassword: "482910",
        overrideReason: "العميل استرد العلبة",
      });
    expect(validOverrideRes.status).toBe(200);
    expect(validOverrideRes.body.status).toBe("rejected");
    expect(validOverrideRes.body.notes).toContain("pin_cashier");
    expect(validOverrideRes.body.notes).toContain("العميل استرد العلبة");

    const profileAfter = await request(app)
      .get(`/staff/users/${cashier.id}/revenue-profile`)
      .set("x-staff-session", ownerToken);
    expect(profileAfter.status).toBe(200);
    expect(profileAfter.body.summary.totalOrders).toBe(1);
    expect(profileAfter.body.summary.totalRevenue).toBe(order2Res.body.totalPrice);

    // 8. Owner changes PIN anytime -> old PIN fails, new PIN works on bulk-status for order #2
    const rotatePinRes = await request(app)
      .put("/staff/override-password")
      .set("x-staff-session", ownerToken)
      .send({ newPassword: "991122" });
    expect(rotatePinRes.status).toBe(200);

    const oldPinBulk = await request(app)
      .post("/orders/bulk-status")
      .set("x-staff-session", staffToken)
      .send({ orderIds: [order2Res.body.id], status: "ready", overridePassword: "482910" });
    expect(oldPinBulk.status).toBe(403);
    expect(oldPinBulk.body.code).toBe("OVERRIDE_PASSWORD_INVALID");

    const newPinBulk = await request(app)
      .post("/orders/bulk-status")
      .set("x-staff-session", staffToken)
      .send({
        orderIds: [order2Res.body.id],
        status: "ready",
        overridePassword: "991122",
        overrideReason: "تعديل جماعي",
      });
    expect(newPinBulk.status).toBe(200);

    // 9. Owner bypasses override password completely even after deleting PIN
    await request(app).delete("/staff/override-password").set("x-staff-session", ownerToken);

    const ownerOrder = await request(app).post("/orders").send({
      customerName: "عميل المالك",
      phoneNumber: "01055553303",
      pickupDate: "2026-04-22",
      pickupTime: "05:00 م",
      items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
    });
    const ownerDeliver = await request(app)
      .patch(`/orders/${ownerOrder.body.id}`)
      .set("x-staff-session", ownerToken)
      .send({ status: "delivered" });
    expect(ownerDeliver.status).toBe(200);

    const ownerRevertNoPin = await request(app)
      .patch(`/orders/${ownerOrder.body.id}`)
      .set("x-staff-session", ownerToken)
      .send({ status: "rejected" });
    expect(ownerRevertNoPin.status).toBe(200);
    expect(ownerRevertNoPin.body.status).toBe("rejected");
  });

  it("verifyCollectedOrderOverride uses passed txExecutor instead of top-level db pool to avoid Vercel max:1 deadlocks", async () => {
    const prevDbUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgresql://mock:mock@localhost:5432/mock";
    const storedHash = hashPassword("7410");

    const limitMock = vi.fn().mockResolvedValue([{ value: storedHash }]);
    const whereMock = vi.fn(() => ({ limit: limitMock }));
    const fromMock = vi.fn(() => ({ where: whereMock }));
    const selectMock = vi.fn(() => ({ from: fromMock }));
    const mockTxExecutor = { select: selectMock } as any;

    try {
      const okResult = await verifyCollectedOrderOverride("7410", mockTxExecutor);
      expect(okResult).toEqual({ ok: true });
      expect(selectMock).toHaveBeenCalledTimes(1);
      expect(fromMock).toHaveBeenCalledTimes(1);
      expect(whereMock).toHaveBeenCalledTimes(1);
      expect(limitMock).toHaveBeenCalledWith(1);

      const badResult = await verifyCollectedOrderOverride("0000", mockTxExecutor);
      expect(badResult.ok).toBe(false);
      if (!badResult.ok) {
        expect(badResult.code).toBe("OVERRIDE_PASSWORD_INVALID");
      }
      expect(selectMock).toHaveBeenCalledTimes(2);
    } finally {
      if (prevDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = prevDbUrl;
      }
    }
  });

  it("Owner can change a staff member's username and/or password with validation and duplicate protection", async () => {
    const owner = fallbackUsers.find((u) => u.role === "owner")!;
    const ownerToken = createSessionToken(owner.id);

    const uniqueSuffix = Date.now();
    const targetUsername = `cred_staff_${uniqueSuffix}`;
    const targetUser = {
      id: Math.max(...fallbackUsers.map((u) => u.id)) + 1,
      username: targetUsername,
      fullName: "Credential Staff",
      email: `${targetUsername}@test.com`,
      passwordHash: hashPassword("OldPass123"),
      role: "staff" as const,
      status: "approved" as const,
      staffAccess: true,
      permissions: ["orders"] as any,
    };
    const conflictUser = {
      id: targetUser.id + 1,
      username: `taken_user_${uniqueSuffix}`,
      fullName: "Other Staff",
      email: `taken_${uniqueSuffix}@test.com`,
      passwordHash: hashPassword("OtherPass123"),
      role: "staff" as const,
      status: "approved" as const,
      staffAccess: true,
      permissions: ["orders"] as any,
    };
    fallbackUsers.push(targetUser, conflictUser);

    const staffToken = createSessionToken(targetUser.id);

    // 1. Regular staff is forbidden (403)
    const staffAttempt = await request(app)
      .patch(`/staff/users/${targetUser.id}/credentials`)
      .set("x-staff-session", staffToken)
      .send({ username: `hacked_${uniqueSuffix}` });
    expect(staffAttempt.status).toBe(403);

    // 2. Owner cannot edit owner account via staff credentials endpoint (400)
    const ownerSelfAttempt = await request(app)
      .patch(`/staff/users/${owner.id}/credentials`)
      .set("x-staff-session", ownerToken)
      .send({ username: "newowner" });
    expect(ownerSelfAttempt.status).toBe(400);

    // 3. Invalid inputs rejected with 400 (empty, whitespace username, short password)
    const emptyAttempt = await request(app)
      .patch(`/staff/users/${targetUser.id}/credentials`)
      .set("x-staff-session", ownerToken)
      .send({});
    expect(emptyAttempt.status).toBe(400);

    const spaceUsernameAttempt = await request(app)
      .patch(`/staff/users/${targetUser.id}/credentials`)
      .set("x-staff-session", ownerToken)
      .send({ username: "bad name" });
    expect(spaceUsernameAttempt.status).toBe(400);

    const shortPwdAttempt = await request(app)
      .patch(`/staff/users/${targetUser.id}/credentials`)
      .set("x-staff-session", ownerToken)
      .send({ newPassword: "123" });
    expect(shortPwdAttempt.status).toBe(400);

    // 4. Duplicate username returns 409
    const dupAttempt = await request(app)
      .patch(`/staff/users/${targetUser.id}/credentials`)
      .set("x-staff-session", ownerToken)
      .send({ username: conflictUser.username });
    expect(dupAttempt.status).toBe(409);

    // 5. Owner updates username only -> new username works with existing password; old username fails
    const renamedUsername = `renamed_${uniqueSuffix}`;
    const updateUsernameRes = await request(app)
      .patch(`/staff/users/${targetUser.id}/credentials`)
      .set("x-staff-session", ownerToken)
      .send({ username: `  ${renamedUsername.toUpperCase()}  ` });
    expect(updateUsernameRes.status).toBe(200);
    expect(updateUsernameRes.body.user.username).toBe(renamedUsername);

    const loginNewUsername = await request(app)
      .post("/staff/login")
      .send({ username: renamedUsername, password: "OldPass123", role: "staff" });
    expect(loginNewUsername.status).toBe(200);

    const loginOldUsername = await request(app)
      .post("/staff/login")
      .send({ username: targetUsername, password: "OldPass123", role: "staff" });
    expect(loginOldUsername.status).toBe(401);

    // 6. Owner updates password only -> new password works; old password fails
    const updatePwdRes = await request(app)
      .patch(`/staff/users/${targetUser.id}/credentials`)
      .set("x-staff-session", ownerToken)
      .send({ newPassword: "NewStrongPass456" });
    expect(updatePwdRes.status).toBe(200);

    const loginOldPwd = await request(app)
      .post("/staff/login")
      .send({ username: renamedUsername, password: "OldPass123", role: "staff" });
    expect(loginOldPwd.status).toBe(401);

    const loginNewPwd = await request(app)
      .post("/staff/login")
      .send({ username: renamedUsername, password: "NewStrongPass456", role: "staff" });
    expect(loginNewPwd.status).toBe(200);
  });

  it("Delivery vs Pickup: validates address when delivery, clears on pickup, masks on /track, filters in admin & exports CSV", async () => {
    const owner = fallbackUsers.find((u) => u.role === "owner")!;
    const ownerToken = createSessionToken(owner.id);

    // 1. Delivery without address or short address is rejected with 400
    const missingAddrRes = await request(app).post("/orders").send({
      customerName: "عميل توصيل ناقص",
      phoneNumber: "01066661111",
      pickupDate: "2026-04-20",
      pickupTime: "12:00",
      deliveryMethod: "delivery",
      items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
    });
    expect(missingAddrRes.status).toBe(400);

    const shortAddrRes = await request(app).post("/orders").send({
      customerName: "عميل توصيل قصير",
      phoneNumber: "01066661112",
      pickupDate: "2026-04-20",
      pickupTime: "12:00",
      deliveryMethod: "delivery",
      deliveryAddress: "ش 1",
      items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
    });
    expect(shortAddrRes.status).toBe(400);

    // 2. Valid delivery order persists method & full address with items-only pricing
    const fullAddress = "مدينة نصر - شارع عباس العقاد - عمارة 14 الدور 3";
    const deliveryOrderRes = await request(app).post("/orders").send({
      customerName: "عميل توصيل كامل",
      phoneNumber: "01066661113",
      pickupDate: "2026-04-20",
      pickupTime: "14:00",
      deliveryMethod: "delivery",
      deliveryAddress: fullAddress,
      items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
    });
    expect(deliveryOrderRes.status).toBe(201);
    expect(deliveryOrderRes.body.deliveryMethod).toBe("delivery");
    expect(deliveryOrderRes.body.deliveryAddress).toBe(fullAddress);

    // 3. Pickup order ignores/clears any passed deliveryAddress
    const pickupOrderRes = await request(app).post("/orders").send({
      customerName: "عميل استلام محل",
      phoneNumber: "01066661114",
      pickupDate: "2026-04-20",
      pickupTime: "15:00",
      deliveryMethod: "pickup",
      deliveryAddress: "عنوان قديم يجب مسحه",
      items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
    });
    expect(pickupOrderRes.status).toBe(201);
    expect(pickupOrderRes.body.deliveryMethod).toBe("pickup");
    expect(pickupOrderRes.body.deliveryAddress).toBeNull();

    // 4. Public /orders/track returns deliveryMethod without exposing raw deliveryAddress
    const trackRes = await request(app)
      .get("/orders/track")
      .query({ orderNumber: deliveryOrderRes.body.orderNumber });
    expect(trackRes.status).toBe(200);
    expect(trackRes.body[0].deliveryMethod).toBe("delivery");
    expect(trackRes.body[0].deliveryAddress).toBeNull();

    // 5. Admin /orders?deliveryMethod=delivery returns only delivery orders & searches by address
    const filterDeliveryRes = await request(app)
      .get("/orders")
      .set("x-staff-session", ownerToken)
      .query({ deliveryMethod: "delivery" });
    expect(filterDeliveryRes.status).toBe(200);
    expect(filterDeliveryRes.body.every((o: any) => o.deliveryMethod === "delivery")).toBe(true);
    expect(filterDeliveryRes.body.some((o: any) => o.id === deliveryOrderRes.body.id)).toBe(true);

    // 6. Admin can switch an order between pickup and delivery via PATCH
    const switchToDeliveryBad = await request(app)
      .patch(`/orders/${pickupOrderRes.body.id}`)
      .set("x-staff-session", ownerToken)
      .send({ deliveryMethod: "delivery", deliveryAddress: "12" });
    expect(switchToDeliveryBad.status).toBe(400);

    const switchedAddress = "المعادي - شارع 9 - برج السلام الدور الثاني";
    const switchToDeliveryOk = await request(app)
      .patch(`/orders/${pickupOrderRes.body.id}`)
      .set("x-staff-session", ownerToken)
      .send({ deliveryMethod: "delivery", deliveryAddress: switchedAddress });
    expect(switchToDeliveryOk.status).toBe(200);
    expect(switchToDeliveryOk.body.deliveryMethod).toBe("delivery");
    expect(switchToDeliveryOk.body.deliveryAddress).toBe(switchedAddress);

    const switchBackPickup = await request(app)
      .patch(`/orders/${pickupOrderRes.body.id}`)
      .set("x-staff-session", ownerToken)
      .send({ deliveryMethod: "pickup" });
    expect(switchBackPickup.status).toBe(200);
    expect(switchBackPickup.body.deliveryMethod).toBe("pickup");
    expect(switchBackPickup.body.deliveryAddress).toBeNull();

    // 7. CSV Export includes delivery method & address columns
    const exportRes = await request(app)
      .get("/orders/export")
      .set("x-staff-session", ownerToken)
      .query({ range: "day" });
    expect(exportRes.status).toBe(200);
    expect(exportRes.text).toContain("طريقة الاستلام");
    expect(exportRes.text).toContain("عنوان التوصيل");
    expect(exportRes.text).toContain("توصيل للمنزل");
  });

  it("Customer Security & Validation: blocks inactive items, cross-unit substitution, oversized/fractional discrete qty, wildcard tracking, and revokes tokens on password change", async () => {
    const owner = fallbackUsers.find((u) => u.role === "owner")!;
    const ownerToken = createSessionToken(owner.id, undefined, owner.tokenVersion ?? 1);

    // 1. Soft-deleted / inactive category cannot be ordered
    const catRes = await request(app)
      .post("/categories")
      .set("x-staff-session", ownerToken)
      .send({
        name: "صنف مؤقت للاختبار",
        unit: "box",
        pricePerUnit: 250,
        stockQuantity: 20,
      });
    expect(catRes.status).toBe(201);
    const tempCatId = catRes.body.id;

    const delCatRes = await request(app)
      .delete(`/categories/${tempCatId}`)
      .set("x-staff-session", ownerToken);
    expect(delCatRes.status).toBe(204);

    const inactiveOrderRes = await request(app).post("/orders").send({
      customerName: "اختبار صنف محذوف",
      phoneNumber: "01077778888",
      pickupDate: "2026-04-20",
      pickupTime: "12:00",
      items: [{ categoryId: tempCatId, quantity: 1, unit: "box" }],
    });
    expect(inactiveOrderRes.status).toBe(409);

    // 2. Cross-unit substitution and fractional discrete quantities rejected
    // Category 3 is unit: "box"
    const crossUnitRes = await request(app).post("/orders").send({
      customerName: "اختبار تبديل وحدة",
      phoneNumber: "01077778889",
      pickupDate: "2026-04-20",
      pickupTime: "12:00",
      items: [{ categoryId: 3, quantity: 1, unit: "kilo" }],
    });
    expect(crossUnitRes.status).toBe(409);

    const fractionalBoxRes = await request(app).post("/orders").send({
      customerName: "اختبار كمية كسرية",
      phoneNumber: "01077778890",
      pickupDate: "2026-04-20",
      pickupTime: "12:00",
      items: [{ categoryId: 3, quantity: 1.5, unit: "box" }],
    });
    expect(fractionalBoxRes.status).toBe(409);

    const oversizedQtyRes = await request(app).post("/orders").send({
      customerName: "اختبار كمية كبيرة جداً",
      phoneNumber: "01077778891",
      pickupDate: "2026-04-20",
      pickupTime: "12:00",
      items: [{ categoryId: 1, quantity: 1001, unit: "kilo" }],
    });
    expect(oversizedQtyRes.status).toBe(400);

    // 3. Arabic-Indic phone normalization + # prefix stripping + wildcard block + AND logic on /orders/track
    const arabicPhoneOrder = await request(app).post("/orders").send({
      customerName: "عميل أرقام عربية",
      phoneNumber: "٠١٠٣٣٣٣٤٤٤٤",
      pickupDate: "2026-04-21",
      pickupTime: "14:00",
      items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
    });
    expect(arabicPhoneOrder.status).toBe(201);
    expect(arabicPhoneOrder.body.phoneNumber).toBe("01033334444");

    const wildcardRes = await request(app).get("/orders/track").query({ orderNumber: "%" });
    expect(wildcardRes.status).toBe(400);

    const hashPrefixRes = await request(app)
      .get("/orders/track")
      .query({ orderNumber: `#${arabicPhoneOrder.body.orderNumber}` });
    expect(hashPrefixRes.status).toBe(200);
    expect(hashPrefixRes.body.length).toBe(1);
    expect(hashPrefixRes.body[0].shiftId).toBeUndefined();
    expect(hashPrefixRes.body[0].deliveredByUserId).toBeUndefined();

    const arabicTrackPhoneRes = await request(app)
      .get("/orders/track")
      .query({ phone: "٠١٠٣٣٣٣٤٤٤٤" });
    expect(arabicTrackPhoneRes.status).toBe(200);
    expect(arabicTrackPhoneRes.body.some((o: any) => o.orderNumber === arabicPhoneOrder.body.orderNumber)).toBe(true);

    const mismatchedAndRes = await request(app)
      .get("/orders/track")
      .query({ orderNumber: arabicPhoneOrder.body.orderNumber, phone: "01099990000" });
    expect(mismatchedAndRes.status).toBe(200);
    expect(mismatchedAndRes.body).toEqual([]);

    // 4. Public /categories strips internal stock/threshold/reservation details; staff receives full metrics
    const pubCatsRes = await request(app).get("/categories");
    expect(pubCatsRes.status).toBe(200);
    expect(pubCatsRes.body[0].availableStock).toBeDefined();
    expect(pubCatsRes.body[0].stockQuantity).toBeUndefined();
    expect(pubCatsRes.body[0].reservedStock).toBeUndefined();

    const staffCatsRes = await request(app)
      .get("/categories")
      .set("x-staff-session", ownerToken);
    expect(staffCatsRes.status).toBe(200);
    expect(staffCatsRes.body[0].stockQuantity).toBeDefined();

    // 5. GET /orders clamps invalid limit/offset cleanly
    const badLimitRes = await request(app)
      .get("/orders")
      .set("x-staff-session", ownerToken)
      .query({ limit: "-5" });
    expect(badLimitRes.status).toBe(400);

    // 6. Token version revocation when staff credentials are updated
    const staffUsername = `revtest_${Date.now()}`;
    await request(app).post("/staff/register").send({
      fullName: "موظف إلغاء الجلسة",
      username: staffUsername,
      password: "Password123!",
    });
    const usersList = await request(app)
      .get("/staff/users")
      .set("x-staff-session", ownerToken);
    const createdStaff = usersList.body.find((u: any) => u.username === staffUsername);
    await request(app)
      .patch(`/staff/users/${createdStaff.userId}`)
      .set("x-staff-session", ownerToken)
      .send({ staffAccess: true, permissions: ["orders"], status: "approved" });

    const staffLoginRes = await request(app).post("/staff/login").send({
      username: staffUsername,
      password: "Password123!",
      role: "staff",
    });
    expect(staffLoginRes.status).toBe(200);
    const staffCookie = (Array.isArray(staffLoginRes.headers["set-cookie"])
      ? staffLoginRes.headers["set-cookie"][0]
      : staffLoginRes.headers["set-cookie"] || ""
    ).split(";")[0];

    await request(app)
      .patch(`/staff/users/${createdStaff.userId}/credentials`)
      .set("x-staff-session", ownerToken)
      .send({ newPassword: "NewPassword456!" });

    const revokedRes = await request(app)
      .get("/staff/access")
      .set("Cookie", staffCookie);
    expect(revokedRes.status).toBe(200);
    expect(revokedRes.body.staffAccess).toBe(false);
  });

  it("Optional Quarter Kilo (0.25 kg): rejects disabled/box items, reserves separate stock, calculates price, and aggregates analytics", async () => {
    const ownerToken = createSessionToken(1);

    // 1. Reject quarter_kilo on box item (category 3) and kilo item without quarterKiloEnabled (category 1)
    const boxReject = await request(app).post("/orders").send({
      customerName: "عميل ربع كيلو مرفوض",
      phoneNumber: "01055551111",
      pickupDate: "2026-04-15",
      pickupTime: "12:00",
      items: [{ categoryId: 3, quantity: 1, unit: "quarter_kilo" }],
      createdBy: "guest",
    });
    expect(boxReject.status).toBe(409);
    expect(boxReject.body.error).toContain("ربع كيلو");

    const disabledKiloReject = await request(app).post("/orders").send({
      customerName: "عميل ربع كيلو غير مفعل",
      phoneNumber: "01055551112",
      pickupDate: "2026-04-15",
      pickupTime: "12:00",
      items: [{ categoryId: 1, quantity: 1, unit: "quarter_kilo" }],
      createdBy: "guest",
    });
    expect(disabledKiloReject.status).toBe(409);
    expect(disabledKiloReject.body.error).toContain("ربع كيلو");

    // 2. Create new kilo dessert with quarterKiloEnabled = true (blank quarterKiloPrice -> 250 / 4 = 62.5)
    const createCatRes = await request(app)
      .post("/categories")
      .set("x-staff-session", ownerToken)
      .send({
        name: "كحك بالمكسرات جديد",
        unit: "kilo",
        pricePerUnit: 250,
        stockQuantity: 10,
        lowStockThreshold: 2,
        halfKiloPrice: 130,
        halfKiloStock: 6,
        halfKiloThreshold: 2,
        quarterKiloEnabled: true,
        quarterKiloPrice: null,
        quarterKiloStock: 8,
        quarterKiloThreshold: 2,
      });
    expect(createCatRes.status).toBe(201);
    const newCatId = createCatRes.body.id;
    expect(createCatRes.body.quarterKiloEnabled).toBe(true);
    expect(createCatRes.body.quarterKiloStock).toBe(8);

    // 3. Place pending guest order with quarter_kilo (2 x 62.5 = 125) and verify reserved & available quarter stock
    const quarterOrderRes = await request(app).post("/orders").send({
      customerName: "عميل ربع كيلو متاح",
      phoneNumber: "01055552222",
      pickupDate: "2026-03-10",
      pickupTime: "14:00",
      items: [{ categoryId: newCatId, quantity: 2, unit: "quarter_kilo" }],
      createdBy: "guest",
    });
    expect(quarterOrderRes.status).toBe(201);
    expect(quarterOrderRes.body.totalPrice).toBe(125);
    expect(quarterOrderRes.body.items[0].unit).toBe("quarter_kilo");

    const catsAfterPending = await request(app)
      .get("/categories")
      .set("x-staff-session", ownerToken);
    expect(catsAfterPending.status).toBe(200);
    const createdRow = catsAfterPending.body.find((c: any) => c.id === newCatId);
    expect(createdRow.reservedQuarterKiloStock).toBe(2);
    expect(createdRow.availableQuarterKiloStock).toBe(6);

    // 4. Reject oversized quarter_kilo demand exceeding remaining 6 units
    const overStockRes = await request(app).post("/orders").send({
      customerName: "عميل كمية زائدة",
      phoneNumber: "01055553333",
      pickupDate: "2026-03-10",
      pickupTime: "15:00",
      items: [{ categoryId: newCatId, quantity: 7, unit: "quarter_kilo" }],
      createdBy: "guest",
    });
    expect(overStockRes.status).toBe(409);

    // 5. Update custom quarterKiloPrice, create delivered order, verify analytics quarterKilosSold & totalWeightKg
    const patchCatRes = await request(app)
      .patch(`/categories/${newCatId}`)
      .set("x-staff-session", ownerToken)
      .send({ quarterKiloPrice: 70 });
    expect(patchCatRes.status).toBe(200);
    expect(patchCatRes.body.quarterKiloPrice).toBe(70);

    const quarterDate = "2026-01-20";
    const deliveredQuarterOrder = await request(app)
      .post("/orders")
      .set("x-staff-session", ownerToken)
      .send({
        customerName: "عميل كاشير ربع كيلو",
        phoneNumber: "01055554444",
        pickupDate: quarterDate,
        pickupTime: "استلام فوري (كاشير)",
        status: "delivered",
        createdBy: "admin",
        items: [{ categoryId: newCatId, quantity: 3, unit: "quarter_kilo" }],
      });
    expect(deliveredQuarterOrder.status).toBe(201);
    expect(deliveredQuarterOrder.body.totalPrice).toBe(210);

    const analyticsRes = await request(app)
      .get(`/dashboard/analytics?timeframe=custom&date=${quarterDate}&statusMode=delivered`)
      .set("x-staff-session", ownerToken);
    expect(analyticsRes.status).toBe(200);
    expect(analyticsRes.body.summary.totalWeightKg).toBe(0.75);
    const catAnalytics = analyticsRes.body.categoryTotals.find((c: any) => c.categoryId === newCatId);
    expect(catAnalytics).toBeDefined();
    expect(catAnalytics.quarterKilosSold).toBe(3);
    expect(catAnalytics.totalWeightKg).toBe(0.75);
  });

  it("By-Amount unit: validates min amount & availability toggle, computes exact EGP price, and never tracks or deducts stock", async () => {
    const ownerToken = createSessionToken(1);

    // 1. Create a By-Amount category (min 50 EGP, stockQuantity: 1 = available)
    const createAmountCat = await request(app)
      .post("/categories")
      .set("x-staff-session", ownerToken)
      .send({
        name: "بسبوسة مشكلة بالمبلغ",
        unit: "amount",
        pricePerUnit: 50,
        stockQuantity: 1,
        lowStockThreshold: 0,
      });
    expect(createAmountCat.status).toBe(201);
    const amountCatId = createAmountCat.body.id;

    // 2. Reject amount below configured minimum (50 EGP)
    const tooLowRes = await request(app).post("/orders").send({
      customerName: "عميل مبلغ أقل",
      phoneNumber: "01077771111",
      pickupDate: "2026-04-20",
      pickupTime: "12:00",
      items: [{ categoryId: amountCatId, quantity: 20, unit: "amount" }],
      createdBy: "guest",
    });
    expect(tooLowRes.status).toBe(409);

    // 3. Accept valid 100 EGP order & confirm totalPrice === 100 and availableStock stays 1
    const validRes = await request(app).post("/orders").send({
      customerName: "عميل 100 جنيه",
      phoneNumber: "01077772222",
      pickupDate: "2026-04-20",
      pickupTime: "13:00",
      items: [{ categoryId: amountCatId, quantity: 100, unit: "amount" }],
      createdBy: "guest",
    });
    expect(validRes.status).toBe(201);
    expect(validRes.body.totalPrice).toBe(100);
    expect(validRes.body.items[0].unit).toBe("amount");
    expect(validRes.body.items[0].subtotal).toBe(100);

    // Place another large order (1500 EGP) -> must NOT be blocked by stockQuantity = 1!
    const largeRes = await request(app).post("/orders").send({
      customerName: "عميل 1500 جنيه",
      phoneNumber: "01077773333",
      pickupDate: "2026-04-20",
      pickupTime: "14:00",
      items: [{ categoryId: amountCatId, quantity: 1500, unit: "amount" }],
      createdBy: "guest",
    });
    expect(largeRes.status).toBe(201);
    expect(largeRes.body.totalPrice).toBe(1500);

    const catsRes = await request(app).get("/categories");
    const catAfterOrders = catsRes.body.find((c: any) => c.id === amountCatId);
    expect(catAfterOrders.availableStock).toBe(1);

    // 4. Mark unavailable (stockQuantity: 0) -> rejects new orders
    const disableRes = await request(app)
      .patch(`/categories/${amountCatId}`)
      .set("x-staff-session", ownerToken)
      .send({ stockQuantity: 0 });
    expect(disableRes.status).toBe(200);
    expect(disableRes.body.availableStock).toBe(0);

    const unavailRes = await request(app).post("/orders").send({
      customerName: "عميل غير متاح",
      phoneNumber: "01077774444",
      pickupDate: "2026-04-20",
      pickupTime: "15:00",
      items: [{ categoryId: amountCatId, quantity: 100, unit: "amount" }],
      createdBy: "guest",
    });
    expect(unavailRes.status).toBe(409);
  });
});
