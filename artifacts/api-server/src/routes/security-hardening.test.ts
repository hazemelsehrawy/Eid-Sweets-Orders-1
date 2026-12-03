import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import request from "supertest";
import app from "../app";
import {
  extractClientIp,
  resetMemoryRateLimitStore,
} from "../lib/ratelimit";
import {
  issueFormToken,
  verifyFormToken,
  verifyTurnstileToken,
  sanitizeTextInput,
  resetUsedFormTokenNonces,
  MAX_FORM_TOKEN_AGE_MS,
} from "../lib/bot-protection";
import { isBlockedApiUserAgent } from "../middlewares/security";
import { ADMIN_INITIAL_PASSWORD, createSessionToken, fallbackUsers, hashPassword } from "../services/staff-auth.service";
import {
  fallbackShopSettings,
  GUEST_ORDER_HOURLY_LIMIT_KEY,
  resetGuestOrderLimitsCache,
} from "../services/shop-settings.service";

describe("Security Hardening & Anti-Bot Suite", () => {
  beforeEach(() => {
    resetMemoryRateLimitStore();
    resetUsedFormTokenNonces();
    fallbackShopSettings.delete(GUEST_ORDER_HOURLY_LIMIT_KEY);
    resetGuestOrderLimitsCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.TURNSTILE_SECRET_KEY;
    delete process.env.VERCEL;
    delete process.env.TRUST_X_REAL_IP;
    fallbackShopSettings.delete(GUEST_ORDER_HOURLY_LIMIT_KEY);
    resetGuestOrderLimitsCache();
  });

  it("extracts client IP safely: ignores spoofable x-real-ip unless VERCEL/TRUST_X_REAL_IP is enabled", () => {
    const reqRealIp = {
      headers: {
        "x-real-ip": "203.0.113.5",
        "x-forwarded-for": "198.51.100.99",
      },
      ip: "10.0.0.2",
      socket: { remoteAddress: "127.0.0.1" },
    } as any;
    expect(extractClientIp(reqRealIp)).toBe("10.0.0.2");

    process.env.VERCEL = "1";
    expect(extractClientIp(reqRealIp)).toBe("203.0.113.5");
    delete process.env.VERCEL;

    const reqExpressIp = {
      headers: { "x-forwarded-for": "203.0.113.5, 10.0.0.1" },
      ip: "::ffff:198.51.100.7",
      socket: { remoteAddress: "::1" },
    } as any;
    expect(extractClientIp(reqExpressIp)).toBe("198.51.100.7");

    const reqMalformed = {
      headers: { "x-forwarded-for": "not-an-ip:1234" },
      ip: "",
      socket: { remoteAddress: "::ffff:192.0.2.10" },
    } as any;
    expect(extractClientIp(reqMalformed)).toBe("192.0.2.10");
  });

  it("identifies empty or known malicious/scraper User-Agents while sparing browsers & search crawlers", () => {
    expect(isBlockedApiUserAgent(undefined)).toBe(true);
    expect(isBlockedApiUserAgent("")).toBe(true);
    expect(isBlockedApiUserAgent("curl/8.4.0")).toBe(true);
    expect(isBlockedApiUserAgent("python-requests/2.31.0")).toBe(true);
    expect(isBlockedApiUserAgent("Scrapy/2.11 (+https://scrapy.org)")).toBe(true);
    expect(isBlockedApiUserAgent("GPTBot/1.0")).toBe(true);

    expect(
      isBlockedApiUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36",
      ),
    ).toBe(false);
    expect(
      isBlockedApiUserAgent(
        "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      ),
    ).toBe(false);
    expect(
      isBlockedApiUserAgent(
        "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
      ),
    ).toBe(false);
  });

  it("blocks scraper User-Agents with 403 on API routes but allows /healthz and browsers", async () => {
    const blockedRes = await request(app)
      .get("/categories")
      .set("x-test-enforce-ua", "1")
      .set("User-Agent", "python-requests/2.31.0");
    expect(blockedRes.status).toBe(403);

    const emptyUaRes = await request(app)
      .get("/categories")
      .set("x-test-enforce-ua", "1")
      .set("User-Agent", "");
    expect(emptyUaRes.status).toBe(403);

    const healthzRes = await request(app)
      .get("/healthz")
      .set("x-test-enforce-ua", "1")
      .set("User-Agent", "curl/8.4.0");
    expect(healthzRes.status).toBe(200);

    const browserRes = await request(app)
      .get("/categories")
      .set("x-test-enforce-ua", "1")
      .set(
        "User-Agent",
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
      );
    expect(browserRes.status).toBe(200);
  });

  it("enforces sensitive endpoint rate limit (5 req/min) and sets Retry-After on 429", async () => {
    const testIp = "198.51.100.77";
    for (let i = 0; i < 5; i++) {
      const okRes = await request(app)
        .get("/orders/track")
        .set("x-test-enforce-ratelimit", "1")
        .set("x-forwarded-for", testIp)
        .query({ orderNumber: "NON-EXISTENT-999" });
      expect(okRes.status).toBe(200);
    }

    const blocked = await request(app)
      .get("/orders/track")
      .set("x-test-enforce-ratelimit", "1")
      .set("x-forwarded-for", testIp)
      .query({ orderNumber: "NON-EXISTENT-999" });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(blocked.headers["x-ratelimit-remaining"]).toBe("0");
  });

  it("enforces general API rate limit (30 req/10s per IP) with 429 + Retry-After", async () => {
    const testIp = "198.51.100.88";
    for (let i = 0; i < 30; i++) {
      const okRes = await request(app)
        .get("/categories")
        .set("x-test-enforce-ratelimit", "1")
        .set("x-forwarded-for", testIp);
      expect(okRes.status).toBe(200);
    }

    const blocked = await request(app)
      .get("/categories")
      .set("x-test-enforce-ratelimit", "1")
      .set("x-forwarded-for", testIp);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("rejects unsupported HTTP methods on known API endpoints with 405 Method Not Allowed", async () => {
    const delTrack = await request(app).delete("/orders/track");
    expect(delTrack.status).toBe(405);
    expect(delTrack.headers["allow"]).toContain("GET");

    const putCategories = await request(app).put("/categories").send({});
    expect(putCategories.status).toBe(405);
    expect(putCategories.headers["allow"]).toContain("GET");
    expect(putCategories.headers["allow"]).toContain("POST");

    const unknownRes = await request(app).get("/definitely-missing-endpoint-xyz");
    expect(unknownRes.status).toBe(404);
  });

  it("rejects honeypot-filled submissions on public order, login, and register forms", async () => {
    const orderRes = await request(app).post("/orders").send({
      customerName: "Spam Bot",
      phoneNumber: "01012345678",
      pickupDate: "2026-04-15",
      pickupTime: "11:00",
      items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      website: "https://spam.example",
    });
    expect(orderRes.status).toBe(400);
    expect(orderRes.body.code).toBe("HONEYPOT_TRIGGERED");

    const regRes = await request(app).post("/staff/register").send({
      fullName: "Bot User",
      username: "bot_user",
      password: "Password123!",
      _hp: "filled-by-bot",
    });
    expect(regRes.status).toBe(400);
    expect(regRes.body.code).toBe("HONEYPOT_TRIGGERED");

    const loginRes = await request(app).post("/staff/login").send({
      username: "admin",
      password: "Password123!",
      website: "http://evil.bot",
    });
    expect(loginRes.status).toBe(400);
    expect(loginRes.body.code).toBe("HONEYPOT_TRIGGERED");
  });

  it("enforces signed timestamp token (>= 2s form fill delay) on public submissions", async () => {
    const now = Date.now();
    const freshToken = issueFormToken(now);
    const oldEnoughToken = issueFormToken(now - 3500);

    // Direct unit checks
    const tooFast = verifyFormToken(freshToken, now + 500);
    expect(tooFast.ok).toBe(false);
    if (!tooFast.ok) expect(tooFast.code).toBe("FORM_TOO_FAST");

    const tampered = verifyFormToken(`${freshToken.slice(0, -4)}0000`, now + 5000);
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.code).toBe("FORM_TOKEN_INVALID");

    expect(verifyFormToken(oldEnoughToken, now).ok).toBe(true);

    // End-to-end check on POST /staff/login
    const tokenRes = await request(app).get("/security/form-token");
    expect(tokenRes.status).toBe(200);
    expect(typeof tokenRes.body.token).toBe("string");
    expect(tokenRes.headers["cache-control"]).toBe("no-store");

    const fastAttempt = await request(app)
      .post("/staff/login")
      .set("x-test-enforce-bot", "1")
      .send({
        username: "admin",
        password: "wrong-password",
        _ft: tokenRes.body.token,
      });
    expect(fastAttempt.status).toBe(400);
    expect(fastAttempt.body.code).toBe("FORM_TOO_FAST");

    const validAgedRes = await request(app)
      .post("/staff/login")
      .set("x-test-enforce-bot", "1")
      .send({
        username: "admin",
        password: "wrong-password",
        _ft: issueFormToken(Date.now() - 3000),
      });
    // Passed bot checks cleanly and reached credential verification -> 401
    expect(validAgedRes.status).toBe(401);
  });

  it("verifies Cloudflare Turnstile tokens via siteverify when TURNSTILE_SECRET_KEY is configured", async () => {
    process.env.TURNSTILE_SECRET_KEY = "test-turnstile-secret";

    const missingToken = await verifyTurnstileToken("", "203.0.113.10");
    expect(missingToken.ok).toBe(false);
    if (!missingToken.ok) expect(missingToken.code).toBe("TURNSTILE_REQUIRED");

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: false }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), { status: 200 }),
      );

    const rejected = await verifyTurnstileToken("bad-token", "203.0.113.10");
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.code).toBe("TURNSTILE_FAILED");

    const accepted = await verifyTurnstileToken("valid-token", "203.0.113.10");
    expect(accepted).toEqual({ ok: true });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("sanitizes control characters, enforces max input lengths, and sets Cache-Control properly", async () => {
    expect(sanitizeTextInput("  hello\u0000\u0007 world  ", 10)).toBe("hello worl");

    const overlongNotesRes = await request(app).post("/orders").send({
      customerName: "عميل عادي",
      phoneNumber: "01012345678",
      pickupDate: "2026-04-15",
      pickupTime: "11:00",
      notes: "أ".repeat(501),
      items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
    });
    expect(overlongNotesRes.status).toBe(400);

    const publicCatRes = await request(app).get("/categories");
    expect(publicCatRes.status).toBe(200);
    expect(publicCatRes.headers["cache-control"]).toContain("s-maxage=10");
    expect(publicCatRes.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("enforces single-use _ft replay protection, expiry, missing token, and Turnstile end-to-end on POST /orders", async () => {
    process.env.TURNSTILE_SECRET_KEY = "test-turnstile-secret";

    // Missing form token
    const missingFtRes = await request(app)
      .post("/orders")
      .set("x-test-enforce-bot", "1")
      .send({
        customerName: "تجربة توكن مفقود",
        phoneNumber: "01012345678",
        pickupDate: "2026-04-15",
        pickupTime: "11:00",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(missingFtRes.status).toBe(400);
    expect(missingFtRes.body.code).toBe("FORM_TOKEN_MISSING");

    // Expired form token
    const expiredToken = issueFormToken(Date.now() - MAX_FORM_TOKEN_AGE_MS - 5_000);
    const expiredRes = await request(app)
      .post("/orders")
      .set("x-test-enforce-bot", "1")
      .send({
        customerName: "تجربة توكن منتهي",
        phoneNumber: "01012345678",
        pickupDate: "2026-04-15",
        pickupTime: "11:00",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
        _ft: expiredToken,
      });
    expect(expiredRes.status).toBe(400);
    expect(expiredRes.body.code).toBe("FORM_TOKEN_EXPIRED");

    // Valid aged token via x-form-token header, but missing turnstileToken -> 403 TURNSTILE_REQUIRED
    const agedToken = issueFormToken(Date.now() - 3500);
    const missingTurnstileRes = await request(app)
      .post("/orders")
      .set("x-test-enforce-bot", "1")
      .set("x-form-token", agedToken)
      .send({
        customerName: "تجربة كابتشا مفقودة",
        phoneNumber: "01012345678",
        pickupDate: "2026-04-15",
        pickupTime: "11:00",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(missingTurnstileRes.status).toBe(403);
    expect(missingTurnstileRes.body.code).toBe("TURNSTILE_REQUIRED");

    // Replaying the same consumed nonce must be rejected as FORM_TOKEN_REPLAYED
    const replayRes = await request(app)
      .post("/orders")
      .set("x-test-enforce-bot", "1")
      .set("x-form-token", agedToken)
      .send({
        customerName: "تجربة إعادة استخدام",
        phoneNumber: "01012345678",
        pickupDate: "2026-04-15",
        pickupTime: "11:00",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(replayRes.status).toBe(400);
    expect(replayRes.body.code).toBe("FORM_TOKEN_REPLAYED");

    // Full Turnstile siteverify flow on POST /orders
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("Upstream Error", { status: 502 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, action: "order" }), { status: 200 }));

    const upstreamFailRes = await request(app)
      .post("/orders")
      .set("x-test-enforce-bot", "1")
      .send({
        customerName: "تجربة فشل كلاودفلير",
        phoneNumber: "01012345678",
        pickupDate: "2026-04-15",
        pickupTime: "11:00",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
        _ft: issueFormToken(Date.now() - 3500),
        turnstileToken: "cf-tok-1",
      });
    expect(upstreamFailRes.status).toBe(403);
    expect(upstreamFailRes.body.code).toBe("TURNSTILE_FAILED");

    const passOrderRes = await request(app)
      .post("/orders")
      .set("x-test-enforce-bot", "1")
      .send({
        customerName: "عميل متحقق",
        phoneNumber: "01012345678",
        pickupDate: "2026-04-15",
        pickupTime: "11:00",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
        _ft: issueFormToken(Date.now() - 3500),
        "cf-turnstile-response": "cf-tok-2",
      });
    expect(passOrderRes.status).toBe(201);
  });

  it("enforces POST /orders 5/min sensitive rate limit for guests while exempting authenticated POS staff", async () => {
    const ownerToken = createSessionToken(1);
    await request(app)
      .put("/staff/guest-order-limits")
      .set("x-staff-session", ownerToken)
      .send({ maxOrdersPerHourPerIp: 10 });

    const guestIp = "198.51.100.145";
    for (let i = 0; i < 5; i++) {
      const okRes = await request(app)
        .post("/orders")
        .set("x-test-enforce-ratelimit", "1")
        .set("x-forwarded-for", guestIp)
        .send({
          customerName: "عميل سريع",
          phoneNumber: "01012345678",
          pickupDate: "2026-04-15",
          pickupTime: "11:00",
          items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
        });
      expect(okRes.status).toBe(201);
    }

    const blockedGuest = await request(app)
      .post("/orders")
      .set("x-test-enforce-ratelimit", "1")
      .set("x-forwarded-for", guestIp)
      .send({
        customerName: "عميل سادس",
        phoneNumber: "01012345678",
        pickupDate: "2026-04-15",
        pickupTime: "11:00",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(blockedGuest.status).toBe(429);

    // Authenticated staff from the exact same IP is exempt from guest order limits
    const staffPosRes = await request(app)
      .post("/orders")
      .set("x-test-enforce-ratelimit", "1")
      .set("x-forwarded-for", guestIp)
      .set("x-staff-session", ownerToken)
      .send({
        customerName: "عميل مباشر",
        phoneNumber: "01000000000",
        pickupDate: "2026-04-15",
        pickupTime: "فوري (كاشير)",
        createdBy: "admin",
        orderType: "pos",
        status: "delivered",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(staffPosRes.status).toBe(201);
  });

  it("rejects untrusted *.vercel.app origins in CORS", async () => {
    const evilRes = await request(app)
      .get("/categories")
      .set("Origin", "https://attacker-phish.vercel.app");
    expect(evilRes.headers["access-control-allow-origin"]).toBeUndefined();

    const legitRes = await request(app)
      .get("/categories")
      .set("Origin", "https://fetohcookies.vercel.app");
    expect(legitRes.headers["access-control-allow-origin"]).toBe("https://fetohcookies.vercel.app");
    expect(ADMIN_INITIAL_PASSWORD.length).toBeGreaterThan(0);
  });

  it("immediately revokes disabled/rejected staff sessions and blocks change-password & permission bypass", async () => {
    const ownerToken = createSessionToken(1);
    const staffId = 710;
    const idx = fallbackUsers.findIndex((u) => u.id === staffId);
    if (idx >= 0) fallbackUsers.splice(idx, 1);

    fallbackUsers.push({
      id: staffId,
      username: "revoke_test_staff",
      fullName: "موظف موقوف",
      email: "revoke@test.local",
      passwordHash: hashPassword("StaffSecret123"),
      role: "staff",
      status: "approved",
      staffAccess: true,
      permissions: ["orders"],
      tokenVersion: 1,
    });

    const activeToken = createSessionToken(staffId, undefined, 1);

    // Confirm staff initially has access
    const beforeAccess = await request(app)
      .get("/staff/access")
      .set("Cookie", `staff_session=${activeToken}`);
    expect(beforeAccess.status).toBe(200);
    expect(beforeAccess.body.staffAccess).toBe(true);

    // Even if an owner PATCH tries { status: "rejected", staffAccess: true }, access is revoked & tokenVersion bumps
    const revokeRes = await request(app)
      .patch(`/staff/users/${staffId}`)
      .set("x-staff-session", ownerToken)
      .send({ status: "rejected", staffAccess: true });
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.body.staffAccess).toBe(false);
    expect(revokeRes.body.status).toBe("rejected");

    const afterAccess = await request(app)
      .get("/staff/access")
      .set("Cookie", `staff_session=${activeToken}`);
    expect(afterAccess.status).toBe(200);
    expect(afterAccess.body.staffAccess).toBe(false);

    const changePwdRes = await request(app)
      .post("/staff/change-password")
      .set("Cookie", `staff_session=${activeToken}`)
      .send({ currentPassword: "StaffSecret123", newPassword: "NewSecret456" });
    expect(changePwdRes.status).toBe(401);

    const cleanupIdx = fallbackUsers.findIndex((u) => u.id === staffId);
    if (cleanupIdx >= 0) fallbackUsers.splice(cleanupIdx, 1);
  });

  it("enforces order payment invariants and preserves override audit trail when notes are cleared", async () => {
    const ownerToken = createSessionToken(1);
    const staffId = 711;
    const idx = fallbackUsers.findIndex((u) => u.id === staffId);
    if (idx >= 0) fallbackUsers.splice(idx, 1);
    fallbackUsers.push({
      id: staffId,
      username: "audit_cashier",
      fullName: "كاشير التدقيق",
      email: "audit@test.local",
      passwordHash: hashPassword("StaffSecret123"),
      role: "staff",
      status: "approved",
      staffAccess: true,
      permissions: ["orders"],
      tokenVersion: 1,
    });
    const staffToken = createSessionToken(staffId, undefined, 1);
    expect((await request(app).post("/shifts/start").set("x-staff-session", staffToken)).status).toBe(201);

    await request(app)
      .put("/staff/override-password")
      .set("x-staff-session", ownerToken)
      .send({ newPassword: "778899" });

    const created = await request(app)
      .post("/orders")
      .set("x-staff-session", ownerToken)
      .send({
        customerName: "عميل الحسابات",
        phoneNumber: "01012345678",
        pickupDate: "2026-04-15",
        pickupTime: "12:00",
        createdBy: "admin",
        status: "delivered",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(created.status).toBe(201);
    expect(created.body.status).toBe("delivered");
    const orderId = created.body.id;
    const total = created.body.totalPrice;

    // Staff tries to spoof remainingBalance: 0 with depositAmount: 100 and clear notes on delivered order
    const spoofRes = await request(app)
      .patch(`/orders/${orderId}`)
      .set("x-staff-session", staffToken)
      .send({
        depositAmount: 100,
        remainingBalance: 0,
        paymentStatus: "paid",
        notes: "",
        overridePassword: "778899",
        overrideReason: "مراجعة دفعة",
      });
    expect(spoofRes.status).toBe(200);
    expect(spoofRes.body.depositAmount).toBe(100);
    expect(spoofRes.body.remainingBalance).toBe(Number((total - 100).toFixed(2)));
    expect(spoofRes.body.paymentStatus).toBe("partially_paid");
    expect(spoofRes.body.notes).toContain("[تعديل بعد الاستلام بواسطة @audit_cashier");

    // A follow-up edit trying to wipe notes: "" must preserve existing audit tag
    const wipeRes = await request(app)
      .patch(`/orders/${orderId}`)
      .set("x-staff-session", staffToken)
      .send({
        notes: "",
        overridePassword: "778899",
        overrideReason: "محاولة مسح",
      });
    expect(wipeRes.status).toBe(200);
    expect(wipeRes.body.notes).toContain("مراجعة دفعة");
    expect(wipeRes.body.notes).toContain("محاولة مسح");

    const cleanupIdx = fallbackUsers.findIndex((u) => u.id === staffId);
    if (cleanupIdx >= 0) fallbackUsers.splice(cleanupIdx, 1);
  });

  it("validates category bounds, rejects unsafe imageUrl/empty PATCH, supports stockDelta, and sets logout cookie flags", async () => {
    const ownerToken = createSessionToken(1);

    const negHalfRes = await request(app)
      .post("/categories")
      .set("x-staff-session", ownerToken)
      .send({
        name: "صنف مرفوض",
        unit: "kilo",
        pricePerUnit: 200,
        stockQuantity: 10,
        halfKiloPrice: -50,
      });
    expect(negHalfRes.status).toBe(400);

    const svgRes = await request(app)
      .post("/categories")
      .set("x-staff-session", ownerToken)
      .send({
        name: "صنف SVG",
        unit: "kilo",
        pricePerUnit: 200,
        stockQuantity: 10,
        imageUrl: "data:image/svg+xml,<svg></svg>",
      });
    expect(svgRes.status).toBe(400);

    const emptyPatch = await request(app)
      .patch("/categories/1")
      .set("x-staff-session", ownerToken)
      .send({});
    expect(emptyPatch.status).toBe(400);

    const listBefore = await request(app)
      .get("/categories")
      .set("x-staff-session", ownerToken);
    const prevStock = listBefore.body[0].stockQuantity;

    const deltaPatch = await request(app)
      .patch(`/categories/${listBefore.body[0].id}`)
      .set("x-staff-session", ownerToken)
      .send({ stockDelta: 4 });
    expect(deltaPatch.status).toBe(200);
    expect(deltaPatch.body.stockQuantity).toBe(prevStock + 4);

    // Revert delta
    await request(app)
      .patch(`/categories/${listBefore.body[0].id}`)
      .set("x-staff-session", ownerToken)
      .send({ stockDelta: -4 });

    const logoutRes = await request(app).post("/staff/logout");
    expect(logoutRes.status).toBe(200);
    const setCookies = logoutRes.headers["set-cookie"] || [];
    const cookieHeader = Array.isArray(setCookies) ? setCookies.join("; ") : String(setCookies);
    expect(cookieHeader).toContain("staff_session=");
    expect(cookieHeader).toContain("HttpOnly");
    expect(cookieHeader).toContain("SameSite=Strict");
  });

  it("filters GET /orders?source=cashier to return only POS/cashier orders", async () => {
    const ownerToken = createSessionToken(1);

    const guestOrder = await request(app)
      .post("/orders")
      .set("x-staff-session", ownerToken)
      .send({
        customerName: "عميل موقع عادي",
        phoneNumber: "01022334455",
        pickupDate: "2026-04-16",
        pickupTime: "09:00 م",
        deliveryMethod: "pickup",
        createdBy: "guest",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(guestOrder.status).toBe(201);
    expect(guestOrder.body.createdBy).toBe("guest");

    const cashierOrder = await request(app)
      .post("/orders")
      .set("x-staff-session", ownerToken)
      .send({
        customerName: "عميل مباشر",
        phoneNumber: "01099887766",
        pickupDate: "2026-04-16",
        pickupTime: "استلام فوري (كاشير)",
        deliveryMethod: "pickup",
        createdBy: "admin",
        orderType: "pos",
        status: "delivered",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(cashierOrder.status).toBe(201);
    expect(cashierOrder.body.createdBy).toBe("admin");

    const filtered = await request(app)
      .get("/orders?source=cashier")
      .set("x-staff-session", ownerToken);
    expect(filtered.status).toBe(200);
    const ids = filtered.body.map((o: { id: number }) => o.id);
    expect(ids).toContain(cashierOrder.body.id);
    expect(ids).not.toContain(guestOrder.body.id);
  });

  it("enforces staff RBAC PII redaction, 401/403 matrix, multiline overrideReason flattening, and query/patch 400 validation", async () => {
    const ownerToken = createSessionToken(1);
    const invId = 9921;
    const anaId = 9922;
    const ordId = 9923;
    fallbackUsers.push(
      {
        id: invId,
        username: "rbac_inv",
        fullName: "موظف مخزون",
        email: "rbac_inv@test.local",
        passwordHash: hashPassword("StaffSecret123"),
        role: "staff",
        status: "approved",
        staffAccess: true,
        permissions: ["inventory"],
        tokenVersion: 1,
      },
      {
        id: anaId,
        username: "rbac_ana",
        fullName: "محلل بيانات",
        email: "rbac_ana@test.local",
        passwordHash: hashPassword("StaffSecret123"),
        role: "staff",
        status: "approved",
        staffAccess: true,
        permissions: ["analytics"],
        tokenVersion: 1,
      },
      {
        id: ordId,
        username: "rbac_ord",
        fullName: "موظف طلبات",
        email: "rbac_ord@test.local",
        passwordHash: hashPassword("StaffSecret123"),
        role: "staff",
        status: "approved",
        staffAccess: true,
        permissions: ["orders"],
        tokenVersion: 1,
      },
    );

    const invToken = createSessionToken(invId, undefined, 1);
    const anaToken = createSessionToken(anaId, undefined, 1);
    const ordToken = createSessionToken(ordId, undefined, 1);

    // Unauthenticated 401 matrix
    expect((await request(app).get("/shifts/me")).status).toBe(401);
    expect((await request(app).post("/orders/bulk-status").send({ orderIds: [1], status: "accepted" })).status).toBe(401);

    // RBAC 403 matrix (check permission checks as well as active shift gating)
    expect((await request(app).post("/shifts/start").set("x-staff-session", invToken)).status).toBe(201);
    expect((await request(app).post("/shifts/start").set("x-staff-session", anaToken)).status).toBe(201);
    expect((await request(app).post("/shifts/start").set("x-staff-session", ordToken)).status).toBe(201);

    expect((await request(app).get("/customers").set("x-staff-session", anaToken)).status).toBe(403);
    expect((await request(app).get("/orders").set("x-staff-session", anaToken)).status).toBe(403);
    expect((await request(app).post("/categories").set("x-staff-session", ordToken).send({
      name: "مرفوض",
      unit: "kilo",
      pricePerUnit: 100,
      stockQuantity: 10,
    })).status).toBe(403);
    expect((await request(app).get("/staff/users").set("x-staff-session", ordToken)).status).toBe(403);

    // Inventory-only staff gets PII-redacted orders (items preserved for StockDemandPage)
    const invOrders = await request(app).get("/orders").set("x-staff-session", invToken);
    expect(invOrders.status).toBe(200);
    expect(Array.isArray(invOrders.body)).toBe(true);
    if (invOrders.body.length > 0) {
      expect(invOrders.body[0].customerName).toBe("عميل");
      expect(invOrders.body[0].phoneNumber).toBe("");
      expect(invOrders.body[0].totalPrice).toBe(0);
      expect(Array.isArray(invOrders.body[0].items)).toBe(true);
    }

    // Invalid date query & empty PATCH return 400
    expect((await request(app).get("/orders?date=not-a-date").set("x-staff-session", ownerToken)).status).toBe(400);
    expect((await request(app).get("/dashboard/analytics?date=bad").set("x-staff-session", ownerToken)).status).toBe(400);

    // Set override password and test multiline overrideReason audit survival
    await request(app).put("/staff/override-password").set("x-staff-session", ownerToken).send({ newPassword: "889900" });
    const createdDeliv = await request(app)
      .post("/orders")
      .set("x-staff-session", ownerToken)
      .send({
        customerName: "عميل التدقيق",
        phoneNumber: "01055566677",
        pickupDate: "2026-04-17",
        pickupTime: "10:00 م",
        createdBy: "admin",
        status: "delivered",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(createdDeliv.status).toBe(201);
    const delivId = createdDeliv.body.id;

    expect((await request(app).patch(`/orders/${delivId}`).set("x-staff-session", ownerToken).send({})).status).toBe(400);

    const multilinePatch = await request(app)
      .patch(`/orders/${delivId}`)
      .set("x-staff-session", ordToken)
      .send({
        notes: "تم التسليم",
        overridePassword: "889900",
        overrideReason: "سطر أول\nسطر ثاني",
      });
    expect(multilinePatch.status).toBe(200);
    expect(multilinePatch.body.notes).toContain("[تعديل بعد الاستلام بواسطة @rbac_ord");
    expect(multilinePatch.body.notes).toContain("سطر أول سطر ثاني]");

    const wipeAfter = await request(app)
      .patch(`/orders/${delivId}`)
      .set("x-staff-session", ordToken)
      .send({
        notes: "",
        overridePassword: "889900",
        overrideReason: "تأكيد",
      });
    expect(wipeAfter.status).toBe(200);
    expect(wipeAfter.body.notes).toContain("سطر أول سطر ثاني");
    expect(wipeAfter.body.notes).toContain("تأكيد");

    // Payment reconciliation on POST & PATCH
    const payCheckPost = await request(app)
      .post("/orders")
      .set("x-staff-session", ordToken)
      .send({
        customerName: "عميل السداد",
        phoneNumber: "01055566688",
        pickupDate: "2026-04-18",
        pickupTime: "09:00 م",
        createdBy: "admin",
        depositAmount: 0,
        paymentStatus: "paid",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(payCheckPost.status).toBe(201);
    expect(payCheckPost.body.depositAmount).toBe(0);
    expect(payCheckPost.body.paymentStatus).toBe("unpaid");

    const settlePatch = await request(app)
      .patch(`/orders/${payCheckPost.body.id}`)
      .set("x-staff-session", ordToken)
      .send({ status: "delivered", remainingBalance: 0 });
    expect(settlePatch.status).toBe(200);
    expect(settlePatch.body.paymentStatus).toBe("paid");
    expect(settlePatch.body.remainingBalance).toBe(0);

    // half_kilo category creation and ordering succeeds
    const halfCatRes = await request(app)
      .post("/categories")
      .set("x-staff-session", ownerToken)
      .send({
        name: "صنف نصف كيلو خاص",
        unit: "half_kilo",
        pricePerUnit: 140,
        stockQuantity: 25,
      });
    expect(halfCatRes.status).toBe(201);
    const halfOrderRes = await request(app)
      .post("/orders")
      .set("x-staff-session", ordToken)
      .send({
        customerName: "عميل نصف كيلو",
        phoneNumber: "01077788899",
        pickupDate: "2026-04-18",
        pickupTime: "08:00 م",
        createdBy: "admin",
        items: [{ categoryId: halfCatRes.body.id, quantity: 2, unit: "half_kilo" }],
      });
    expect(halfOrderRes.status).toBe(201);
    expect(halfOrderRes.body.totalPrice).toBe(280);

    // Override password rate-limiting check (OVERRIDE_RATE_LIMITED)
    let hitRateLimit = false;
    for (let i = 0; i < 8; i++) {
      const rlRes = await request(app)
        .patch(`/orders/${delivId}`)
        .set("x-staff-session", ordToken)
        .set("x-test-enforce-ratelimit", "1")
        .send({ notes: "attempt", overridePassword: "wrong-pin-attempt" });
      if (rlRes.status === 429) {
        expect(rlRes.body.code).toBe("OVERRIDE_RATE_LIMITED");
        hitRateLimit = true;
        break;
      }
    }
    expect(hitRateLimit).toBe(true);

    for (const id of [invId, anaId, ordId]) {
      const idx = fallbackUsers.findIndex((u) => u.id === id);
      if (idx >= 0) fallbackUsers.splice(idx, 1);
    }
  });

  it("rejects duplicate registration emails and enforces change-password validation & old-session revocation", async () => {
    const ownerToken = createSessionToken(1);
    const staffId = 9924;
    fallbackUsers.push({
      id: staffId,
      username: "pw_staff",
      fullName: "موظف كلمة المرور",
      email: "dup_email@test.local",
      passwordHash: hashPassword("OldPass123"),
      role: "staff",
      status: "approved",
      staffAccess: true,
      permissions: ["orders"],
      tokenVersion: 1,
    });
    const oldToken = createSessionToken(staffId, undefined, 1);

    // Duplicate email rejected even with different username
    const dupReg = await request(app).post("/staff/register").send({
      fullName: "شخص آخر",
      username: "other_user_name",
      email: "DUP_EMAIL@test.local",
      password: "Password123",
    });
    expect(dupReg.status).toBe(409);

    // Wrong current password rejected
    const wrongCurrent = await request(app)
      .post("/staff/change-password")
      .set("x-staff-session", oldToken)
      .send({ currentPassword: "WrongPassword", newPassword: "NewPassword123" });
    expect(wrongCurrent.status).toBe(400);

    // Valid password change rotates session and invalidates old token
    const okChange = await request(app)
      .post("/staff/change-password")
      .set("x-staff-session", oldToken)
      .send({ currentPassword: "OldPass123", newPassword: "NewPassword123" });
    expect(okChange.status).toBe(200);

    const oldAccess = await request(app)
      .get("/staff/access")
      .set("x-staff-session", oldToken);
    expect(oldAccess.status).toBe(200);
    expect(oldAccess.body.staffAccess).toBe(false);
    expect((await request(app).get("/orders").set("x-staff-session", oldToken)).status).toBe(401);

    // Verify new password can log in
    const relogin = await request(app).post("/staff/login").send({
      username: "pw_staff",
      password: "NewPassword123",
      role: "staff",
    });
    expect(relogin.status).toBe(200);
    expect(ownerToken).toBeTruthy();

    const idx = fallbackUsers.findIndex((u) => u.id === staffId);
    if (idx >= 0) fallbackUsers.splice(idx, 1);
  });

  it("allows owner to configure hourly guest order IP limit, enforces ORDER_HOURLY_LIMIT_EXCEEDED, and validates Egyptian mobile numbers", async () => {
    const ownerToken = createSessionToken(1);
    const staffId = 9931;
    fallbackUsers.push({
      id: staffId,
      username: "limit_check_staff",
      fullName: "موظف التحقق",
      email: "limit_staff@test.local",
      passwordHash: hashPassword("StaffSecret123"),
      role: "staff",
      status: "approved",
      staffAccess: true,
      permissions: ["orders"],
      tokenVersion: 1,
    });
    const staffToken = createSessionToken(staffId, undefined, 1);
    expect((await request(app).post("/shifts/start").set("x-staff-session", staffToken)).status).toBe(201);

    // Non-owner staff cannot read or modify guest-order limits
    expect((await request(app).get("/staff/guest-order-limits").set("x-staff-session", staffToken)).status).toBe(403);
    expect(
      (
        await request(app)
          .put("/staff/guest-order-limits")
          .set("x-staff-session", staffToken)
          .send({ maxOrdersPerHourPerIp: 2 })
      ).status,
    ).toBe(403);

    // Bounds validation
    expect(
      (
        await request(app)
          .put("/staff/guest-order-limits")
          .set("x-staff-session", ownerToken)
          .send({ maxOrdersPerHourPerIp: 0 })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .put("/staff/guest-order-limits")
          .set("x-staff-session", ownerToken)
          .send({ maxOrdersPerHourPerIp: 51 })
      ).status,
    ).toBe(400);

    // Owner sets max 2 guest orders/hour/IP
    const setRes = await request(app)
      .put("/staff/guest-order-limits")
      .set("x-staff-session", ownerToken)
      .send({ maxOrdersPerHourPerIp: 2 });
    expect(setRes.status).toBe(200);
    expect(setRes.body.maxOrdersPerHourPerIp).toBe(2);
    expect(setRes.body.maxOrdersPerDayPerIp).toBe(8);

    const getRes = await request(app).get("/staff/guest-order-limits").set("x-staff-session", ownerToken);
    expect(getRes.status).toBe(200);
    expect(getRes.body.maxOrdersPerHourPerIp).toBe(2);

    const floodIp = "198.51.100.210";

    // Strict Egyptian mobile & dummy number validation for public guest orders
    for (const badPhone of ["01912345678", "9876543210", "01000000000", "01111111111"]) {
      const badRes = await request(app)
        .post("/orders")
        .set("x-forwarded-for", floodIp)
        .send({
          customerName: "رقم غير صالح",
          phoneNumber: badPhone,
          pickupDate: "2026-04-20",
          pickupTime: "09:00 م",
          items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
        });
      expect(badRes.status).toBe(400);
    }

    // Valid normalized +20 / Arabic numerals accepted (1st & 2nd pass hourly limit)
    const firstOk = await request(app)
      .post("/orders")
      .set("x-test-enforce-ratelimit", "1")
      .set("x-forwarded-for", floodIp)
      .send({
        customerName: "عميل مصري أول",
        phoneNumber: "+20 11 2345 6789",
        pickupDate: "2026-04-20",
        pickupTime: "09:00 م",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(firstOk.status).toBe(201);
    expect(firstOk.body.phoneNumber).toBe("01123456789");

    const secondOk = await request(app)
      .post("/orders")
      .set("x-test-enforce-ratelimit", "1")
      .set("x-forwarded-for", floodIp)
      .send({
        customerName: "عميل مصري ثاني",
        phoneNumber: "٠٠٢٠١٢٣٤٥٦٧٨٩٠",
        pickupDate: "2026-04-20",
        pickupTime: "09:30 م",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(secondOk.status).toBe(201);
    expect(secondOk.body.phoneNumber).toBe("01234567890");

    // 3rd guest order from same IP within hour blocked with ORDER_HOURLY_LIMIT_EXCEEDED
    const thirdBlocked = await request(app)
      .post("/orders")
      .set("x-test-enforce-ratelimit", "1")
      .set("x-forwarded-for", floodIp)
      .send({
        customerName: "عميل ثالث محظور",
        phoneNumber: "01598765432",
        pickupDate: "2026-04-20",
        pickupTime: "10:00 م",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(thirdBlocked.status).toBe(429);
    expect(thirdBlocked.body.code).toBe("ORDER_HOURLY_LIMIT_EXCEEDED");

    // POS/staff order from same IP remains exempt even with cashier placeholder phone (requires active shift)
    const staffBypass = await request(app)
      .post("/orders")
      .set("x-test-enforce-ratelimit", "1")
      .set("x-forwarded-for", floodIp)
      .set("x-staff-session", staffToken)
      .send({
        customerName: "عميل مباشر",
        phoneNumber: "01000000000",
        pickupDate: "2026-04-20",
        pickupTime: "استلام فوري (كاشير)",
        createdBy: "admin",
        orderType: "pos",
        status: "delivered",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(staffBypass.status).toBe(201);

    const idx = fallbackUsers.findIndex((u) => u.id === staffId);
    if (idx >= 0) fallbackUsers.splice(idx, 1);
  });

  it("enforces mandatory active shift for all non-owner staff actions, allows any approved staff to clock in/out, and locks immediately on owner force-end", async () => {
    const ownerToken = createSessionToken(1);
    const ordStaffId = 9941;
    const invStaffId = 9942;
    fallbackUsers.push(
      {
        id: ordStaffId,
        username: "gated_cashier",
        fullName: "موظف مقفل",
        email: "gated_ord@test.local",
        passwordHash: hashPassword("StaffSecret123"),
        role: "staff",
        status: "approved",
        staffAccess: true,
        permissions: ["orders"],
        tokenVersion: 1,
      },
      {
        id: invStaffId,
        username: "gated_inv",
        fullName: "موظف مخزون مقفل",
        email: "gated_inv@test.local",
        passwordHash: hashPassword("StaffSecret123"),
        role: "staff",
        status: "approved",
        staffAccess: true,
        permissions: ["inventory"],
        tokenVersion: 1,
      },
    );

    const ordToken = createSessionToken(ordStaffId, undefined, 1);
    const invToken = createSessionToken(invStaffId, undefined, 1);

    // 1. Auth/shift lifecycle routes succeed without an active shift
    expect((await request(app).get("/staff/access").set("x-staff-session", ordToken)).status).toBe(200);
    const meBefore = await request(app).get("/shifts/me").set("x-staff-session", ordToken);
    expect(meBefore.status).toBe(200);
    expect(meBefore.body.activeShift).toBeNull();

    // 2. All operational routes block non-owner staff without active shift (403 SHIFT_REQUIRED)
    const getOrdersLocked = await request(app).get("/orders").set("x-staff-session", ordToken);
    expect(getOrdersLocked.status).toBe(403);
    expect(getOrdersLocked.body.code).toBe("SHIFT_REQUIRED");

    const posLocked = await request(app)
      .post("/orders")
      .set("x-staff-session", ordToken)
      .send({
        customerName: "عميل مباشر",
        phoneNumber: "01000000000",
        pickupDate: "2026-04-20",
        pickupTime: "استلام فوري (كاشير)",
        createdBy: "admin",
        orderType: "pos",
        status: "delivered",
        items: [{ categoryId: 1, quantity: 1, unit: "kilo" }],
      });
    expect(posLocked.status).toBe(403);
    expect(posLocked.body.code).toBe("SHIFT_REQUIRED");

    const bulkLocked = await request(app)
      .post("/orders/bulk-status")
      .set("x-staff-session", ordToken)
      .send({ orderIds: [1], status: "accepted" });
    expect(bulkLocked.status).toBe(403);
    expect(bulkLocked.body.code).toBe("SHIFT_REQUIRED");

    const invCatLocked = await request(app)
      .post("/categories")
      .set("x-staff-session", invToken)
      .send({ name: "مرفوض", unit: "kilo", pricePerUnit: 150, stockQuantity: 10 });
    expect(invCatLocked.status).toBe(403);
    expect(invCatLocked.body.code).toBe("SHIFT_REQUIRED");

    // 3. Public GET /categories returns public projection (no internal stockQuantity) for off-shift staff
    const offShiftCats = await request(app).get("/categories").set("x-staff-session", invToken);
    expect(offShiftCats.status).toBe(200);
    expect(offShiftCats.body[0].stockQuantity).toBeUndefined();

    // 4. Owner bypasses SHIFT_REQUIRED cleanly without opening a shift
    expect((await request(app).get("/orders").set("x-staff-session", ownerToken)).status).toBe(200);
    expect((await request(app).get("/dashboard/summary").set("x-staff-session", ownerToken)).status).toBe(200);

    // 5. Inventory-only staff CAN clock in, access categories/orders, and clock out
    const invStart = await request(app).post("/shifts/start").set("x-staff-session", invToken);
    expect(invStart.status).toBe(201);
    const onShiftCats = await request(app).get("/categories").set("x-staff-session", invToken);
    expect(onShiftCats.status).toBe(200);
    expect(onShiftCats.body[0].stockQuantity).toBeTypeOf("number");
    expect((await request(app).post("/shifts/end").set("x-staff-session", invToken).send({})).status).toBe(200);

    // 6. Staff starts shift -> operational access granted; Owner force-ends shift -> immediately locked again
    const ordStart = await request(app).post("/shifts/start").set("x-staff-session", ordToken);
    expect(ordStart.status).toBe(201);
    expect((await request(app).get("/orders").set("x-staff-session", ordToken)).status).toBe(200);

    const forceEnd = await request(app)
      .post(`/shifts/${ordStart.body.shift.id}/force-end`)
      .set("x-staff-session", ownerToken)
      .send({ notes: "إنهاء إداري للاختبار" });
    expect(forceEnd.status).toBe(200);

    const lockedAfterForceEnd = await request(app).get("/orders").set("x-staff-session", ordToken);
    expect(lockedAfterForceEnd.status).toBe(403);
    expect(lockedAfterForceEnd.body.code).toBe("SHIFT_REQUIRED");

    for (const id of [ordStaffId, invStaffId]) {
      const i = fallbackUsers.findIndex((u) => u.id === id);
      if (i >= 0) fallbackUsers.splice(i, 1);
    }
  });
});
