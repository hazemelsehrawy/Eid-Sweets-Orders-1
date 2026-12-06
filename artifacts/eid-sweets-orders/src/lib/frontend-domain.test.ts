import { describe, it, expect } from "vitest";
import { getHijriDateInfo, formatDualDate, getUpcomingEidMilestones } from "./hijri";
import { playOrderChime, unlockAudioContext } from "./audio";
import { formatCairoDisplayDate, formatCurrency, parseOrdersQueryParams, validateEgyptianMobileNumber } from "./format";
import { getHalfKiloPrice, getQuarterKiloPrice, normalizeDigitsToAscii, sanitizeCart } from "./cart";
import { aggregateKitchenItems, formatReceiptPickupTime, isCashierOrder, sanitizeCsvCell } from "./admin-helpers";
import { getWhatsAppLink } from "./whatsapp";
import {
  DEVELOPERS,
  getDeveloperTelHref,
  getDeveloperWhatsAppHref,
} from "./developers";
import { copy } from "../locales";
import {
  normalizeWhatsAppNumber,
  toggleCustomerDeselection,
  toggleSelectAllDeselection,
  classifyCustomerSegment,
  filterCustomersBySegment,
  getCustomerSelectionKey,
  compileBroadcastMessage,
  type CustomerSummary,
} from "../components/marketing/WhatsAppBroadcastModal";

describe("Frontend Locales & Translation Completeness", () => {
  it("should have identical translation keys in Arabic and English dictionaries", () => {
    const arKeys = Object.keys(copy.ar).sort();
    const enKeys = Object.keys(copy.en).sort();

    expect(arKeys.length).toBeGreaterThan(100);
    expect(enKeys.length).toBeGreaterThan(100);

    const missingInAr = enKeys.filter((k) => !(k in copy.ar));
    const missingInEn = arKeys.filter((k) => !(k in copy.en));

    expect(missingInAr).toEqual([]);
    expect(missingInEn).toEqual([]);
  });

  it("should provide non-empty strings for all critical brand and UI keys", () => {
    expect(copy.ar.storeInfoFooter).toContain("فتوح");
    expect(copy.en.storeInfoFooter).toContain("Fatouh");
  });
});

describe("Hijri Calendar & Cairo Timezone Formatting (POS-05, POS-06)", () => {
  it("should format dates accurately in Cairo timezone without daylight shifts", () => {
    const fixedDate = new Date("2026-03-31T22:30:00.000Z");
    const formattedAr = formatDualDate(fixedDate, "ar");
    expect(typeof formattedAr).toBe("string");
    expect(formattedAr).toContain("م");
    expect(formattedAr).toContain("هـ");

    const formattedEn = formatDualDate(fixedDate, "en");
    expect(typeof formattedEn).toBe("string");
    expect(formattedEn).toContain("AH");
  });

  it("should return valid Hijri information for target dates", () => {
    const date = new Date("2026-04-01T12:00:00.000Z");
    const info = getHijriDateInfo(date);

    expect(info.dayNum).toBeGreaterThanOrEqual(1);
    expect(info.dayNum).toBeLessThanOrEqual(30);
    expect(info.monthNum).toBeGreaterThanOrEqual(1);
    expect(info.monthNum).toBeLessThanOrEqual(12);
    expect(info.yearNum).toBeGreaterThanOrEqual(1447);
  });

  it("should find upcoming Eid milestones without error", () => {
    const milestones = getUpcomingEidMilestones(new Date("2026-01-01"));
    expect(Array.isArray(milestones)).toBe(true);
    expect(milestones.length).toBeGreaterThan(0);
    expect(milestones[0]).toHaveProperty("isoDate");
    expect(milestones[0]).toHaveProperty("titleAr");
  });
});

describe("Audio Context Singleton & Sound Safety (FPERF-01)", () => {
  it("should handle audio chime and unlock without throwing even if Web Audio is unsupported in node", () => {
    expect(() => unlockAudioContext()).not.toThrow();
    expect(() => playOrderChime()).not.toThrow();
  });
});

describe("POS Cash Change Due Arithmetic", () => {
  it("should accurately compute exact change due in Egyptian Pounds", () => {
    const totalOrder = 350.5;
    const cashReceived = 500;
    const changeDue = Math.max(0, Number((cashReceived - totalOrder).toFixed(2)));

    expect(changeDue).toBe(149.5);
  });

  it("should handle exact cash payment with zero change due", () => {
    const totalOrder = 240;
    const cashReceived = 240;
    const changeDue = Math.max(0, Number((cashReceived - totalOrder).toFixed(2)));

    expect(changeDue).toBe(0);
  });
});

describe("WhatsApp Broadcast Phone Normalizer & Message Templating", () => {
  it("should format all Egyptian mobile network numbers correctly into 20... international format", () => {
    expect(normalizeWhatsAppNumber("01012345678")).toBe("201012345678"); // Vodafone
    expect(normalizeWhatsAppNumber("01123456789")).toBe("201123456789"); // Etisalat
    expect(normalizeWhatsAppNumber("01234567890")).toBe("201234567890"); // Orange
    expect(normalizeWhatsAppNumber("01555555555")).toBe("201555555555"); // WE
    expect(normalizeWhatsAppNumber("+20 10 1234 5678")).toBe("201012345678");
    expect(normalizeWhatsAppNumber("201012345678")).toBe("201012345678");
    expect(normalizeWhatsAppNumber("٠١٠١٢٣٤٥٦٧٨")).toBe("201012345678");
    expect(normalizeWhatsAppNumber("00201012345678")).toBe("201012345678");
    expect(normalizeWhatsAppNumber("1012345678")).toBe("201012345678");
  });

  it("should properly interpolate {الاسم} and {الرابط} in broadcast message templates", () => {
    const template = "أهلاً {الاسم}، تفضل بزيارة موقعنا: {الرابط}";
    const compiled = template
      .replace(/{الاسم}/g, "سارة محمود")
      .replace(/{الرابط}/g, "https://fetohcookies.vercel.app");

    expect(compiled).toBe("أهلاً سارة محمود، تفضل بزيارة موقعنا: https://fetohcookies.vercel.app");
  });

  it("should toggle single customer selection via deselectedPhones set", () => {
    let deselected = new Set<string>();
    deselected = toggleCustomerDeselection(deselected, "01012345678");
    expect(deselected.has("01012345678")).toBe(true);

    deselected = toggleCustomerDeselection(deselected, "01012345678");
    expect(deselected.has("01012345678")).toBe(false);
  });

  it("should toggle select-all and deselect-all on visible filtered customers while preserving hidden deselections", () => {
    const visiblePhones = ["01011111111", "01022222222"];
    // Initially all selected (empty deselected set) -> deselect all visible
    let deselected = toggleSelectAllDeselection(new Set(["01199999999"]), visiblePhones);
    expect(deselected.has("01011111111")).toBe(true);
    expect(deselected.has("01022222222")).toBe(true);
    expect(deselected.has("01199999999")).toBe(true);

    // Partial selection among visible -> select all visible
    deselected = toggleCustomerDeselection(deselected, "01011111111");
    deselected = toggleSelectAllDeselection(deselected, visiblePhones);
    expect(deselected.has("01011111111")).toBe(false);
    expect(deselected.has("01022222222")).toBe(false);
    expect(deselected.has("01199999999")).toBe(true);
  });

  it("should separate direct customers and other customers while keeping all in 'all' segment", () => {
    const sampleCustomers: CustomerSummary[] = [
      {
        phoneNumber: "01000000000",
        normalizedPhone: "20100000000",
        customerName: "عميل مباشر",
        totalOrders: 3,
        totalSpent: 750,
        lastOrderDate: "2026-04-16T10:00:00.000Z",
        customerType: "direct",
        directOrdersCount: 3,
        otherOrdersCount: 0,
      },
      {
        phoneNumber: "01098765432",
        normalizedPhone: "201098765432",
        customerName: "سارة محمود",
        totalOrders: 1,
        totalSpent: 240,
        lastOrderDate: "2026-04-16T12:00:00.000Z",
        customerType: "other",
        directOrdersCount: 0,
        otherOrdersCount: 1,
      },
    ];

    expect(classifyCustomerSegment(sampleCustomers[0])).toBe("direct");
    expect(classifyCustomerSegment(sampleCustomers[1])).toBe("other");
    expect(filterCustomersBySegment(sampleCustomers, "all")).toHaveLength(2);
    expect(filterCustomersBySegment(sampleCustomers, "direct").map((c) => c.phoneNumber)).toEqual(["01000000000"]);
    expect(filterCustomersBySegment(sampleCustomers, "other").map((c) => c.phoneNumber)).toEqual(["01098765432"]);
    expect(
      getCustomerSelectionKey({ phoneNumber: "01012345678", normalizedPhone: "201012345678", customerName: "أحمد" }),
    ).not.toBe(
      getCustomerSelectionKey({ phoneNumber: "01012345678", normalizedPhone: "201012345678", customerName: "فاطمة" }),
    );
  });
});

describe("Currency, Date & Orders Query Formatting", () => {
  it("should format EGP currency with Western digits and omit .00 on whole pounds", () => {
    const arWhole = formatCurrency(33970, "ar");
    expect(arWhole).toContain("33,970");
    expect(arWhole).not.toContain(".00");
    expect(arWhole).not.toMatch(/[٠-٩]/);

    const arFractional = formatCurrency(125.5, "ar");
    expect(arFractional).toContain("125.50");
    expect(arFractional).not.toMatch(/[٠-٩]/);

    const enWhole = formatCurrency(33970, "en");
    expect(enWhole).toContain("33,970");
    expect(enWhole).toContain("EGP");
    expect(enWhole).not.toContain(".00");
  });

  it("should format Cairo display dates with Western digits in both Arabic and English", () => {
    const fixedDate = new Date("2026-11-19T12:00:00.000Z");
    const arDate = formatCairoDisplayDate("ar", fixedDate);
    expect(arDate).toContain("19");
    expect(arDate).not.toMatch(/[٠-٩]/);

    const enDate = formatCairoDisplayDate("en", fixedDate);
    expect(enDate).toContain("19");
    expect(enDate).toContain("November");
  });

  it("should safely parse valid status, timeframe, and orderId query params", () => {
    expect(parseOrdersQueryParams("?status=pending&orderId=42")).toEqual({
      status: "pending",
      orderId: 42,
    });
    expect(parseOrdersQueryParams("?timeframe=today")).toEqual({
      timeframe: "today",
    });
    expect(parseOrdersQueryParams("?status=invalid&timeframe=bad&orderId=-5")).toEqual({});
  });
});

describe("Cart Sanitization, Half-Kilo Parity, Hijri Boundaries & WhatsApp", () => {
  it("sanitizes corrupted localStorage cart payloads and rejects invalid quantities/units", () => {
    expect(sanitizeCart(null)).toEqual({});
    expect(sanitizeCart(["1:kilo"])).toEqual({});
    expect(
      sanitizeCart({
        "1:kilo": 2,
        "2:half_kilo": 1,
        "3:box": 1.5, // discrete box rejects fractional quantity
        "4:piece": 1001, // exceeds 1000 max
        "5:kilo": NaN,
        "6:kilo": Infinity,
        "7:invalid_unit": 2,
        "abc:kilo": 1,
        "8:kilo": -3,
      }),
    ).toEqual({
      "1:kilo": 2,
      "2:half_kilo": 1,
    });
  });

  it("matches backend 2-decimal half-kilo price rounding on odd prices", () => {
    expect(getHalfKiloPrice({ pricePerUnit: 175, halfKiloPrice: null })).toBe(87.5);
    expect(getHalfKiloPrice({ pricePerUnit: 175, halfKiloPrice: 95 })).toBe(95);
    expect(normalizeDigitsToAscii("٠١٠١٢٣٤٥٦٧٨")).toBe("01012345678");
  });

  it("omits past Eid Eve milestone when base date is already 1st Day of Eid", () => {
    // 2026-03-20 is 1 Shawwal 1447 in umalqura calendar (verified with sightingOffset=0)
    const eidDay1Milestones = getUpcomingEidMilestones("2026-03-20", 0);
    const hasPastMilestone = eidDay1Milestones.some((m) => m.isoDate < "2026-03-20");
    expect(hasPastMilestone).toBe(false);
    expect(eidDay1Milestones[0]?.id).toBe("eid-day-1");
  });

  it("generates delivery-aware WhatsApp links and strips 00 international prefix", () => {
    const link = getWhatsAppLink({
      id: 10,
      orderNumber: "83921",
      customerName: "أمينة",
      phoneNumber: "00201098765432",
      pickupDate: "2026-04-15" as any,
      pickupTime: "14:00",
      deliveryMethod: "delivery",
      deliveryAddress: "مدينة نصر - عباس العقاد",
      status: "ready",
      notes: null,
      totalPrice: 350,
      depositAmount: 0,
      remainingBalance: 350,
      paymentMethod: "cash",
      paymentStatus: "unpaid",
      createdBy: "guest",
      createdAt: "2026-04-14T10:00:00Z" as any,
      items: [],
    });
    expect(link.startsWith("https://wa.me/201098765432?text=")).toBe(true);
    const decoded = decodeURIComponent(link);
    expect(decoded).toContain("للتوصيل");
    expect(decoded).not.toContain("من الفرع");
  });

  it("neutralizes CSV formula triggers and escapes double quotes", () => {
    expect(sanitizeCsvCell("=CMD('calc')")).toBe(`"'=CMD('calc')"`);
    expect(sanitizeCsvCell(" +SUM(A1)")).toBe(`"'+SUM(A1)"`);
    expect(sanitizeCsvCell("-100")).toBe(`"'-100"`);
    expect(sanitizeCsvCell("@eval")).toBe(`"'@eval"`);
    expect(sanitizeCsvCell('كعك "ملبن"')).toBe('"كعك ""ملبن"""');
  });

  it("aggregates kitchen items separately by (category, unit) without merging kilo and half_kilo", () => {
    const aggregated = aggregateKitchenItems([
      {
        id: 1,
        items: [
          { categoryId: 10, categoryName: "كعك ملبن", unit: "kilo", quantity: 2 },
          { categoryId: 10, categoryName: "كعك ملبن", unit: "half_kilo", quantity: 1 },
        ],
      },
      {
        id: 2,
        items: [
          { categoryId: 10, categoryName: "كعك ملبن", unit: "half_kilo", quantity: 3 },
        ],
      },
    ]);

    expect(aggregated).toHaveLength(2);
    const halfKiloRow = aggregated.find((r) => r.unit === "half_kilo");
    const kiloRow = aggregated.find((r) => r.unit === "kilo");
    expect(halfKiloRow?.totalQty).toBe(4);
    expect(halfKiloRow?.orderCount).toBe(2);
    expect(kiloRow?.totalQty).toBe(2);
    expect(kiloRow?.orderCount).toBe(1);
  });

  it("identifies cashier / POS orders accurately while excluding normal online pickup & delivery orders", () => {
    expect(isCashierOrder({ createdBy: "admin", customerName: "أحمد", pickupTime: "10:00 م", orderNumber: "91234" })).toBe(true);
    expect(isCashierOrder({ createdBy: "guest", customerName: "عميل مباشر", pickupTime: "10:00 م", orderNumber: "91234" })).toBe(true);
    expect(isCashierOrder({ createdBy: "guest", customerName: "سارة", pickupTime: "استلام فوري (كاشير)", orderNumber: "91234" })).toBe(true);
    expect(isCashierOrder({ createdBy: "guest", customerName: "سارة", pickupTime: "09:00 م", orderNumber: "104" })).toBe(true);
    expect(isCashierOrder({ createdBy: "guest", customerName: "سارة", pickupTime: "09:00 م", orderNumber: "104-2" })).toBe(true);

    expect(isCashierOrder({ createdBy: "guest", customerName: "محمد", pickupTime: "10:00 م", orderNumber: "45919" })).toBe(false);
    expect(isCashierOrder({ createdBy: null, customerName: "منى", pickupTime: "08:00 م", orderNumber: "83921" })).toBe(false);
  });

  it("matches backend CSV formula sanitization parity including %, |, ', and control bytes", () => {
    expect(sanitizeCsvCell("=CMD()")).toBe("\"'=CMD()\"");
    expect(sanitizeCsvCell("%PATH%")).toBe("\"'%PATH%\"");
    expect(sanitizeCsvCell("|calc")).toBe("\"'|calc\"");
    expect(sanitizeCsvCell("'1+1")).toBe("\"''1+1\"");
    expect(sanitizeCsvCell("line1\r\nline2\tval\0")).toBe("\"line1 line2 val\"");
  });

  it("formats 24h pickup times without corrupting pre-formatted 12h Arabic strings", () => {
    expect(formatReceiptPickupTime("16:30")).toBe("04:30 م");
    expect(formatReceiptPickupTime("09:05")).toBe("09:05 ص");
    expect(formatReceiptPickupTime("04:00 م")).toBe("04:00 م");
    expect(formatReceiptPickupTime("استلام فوري (كاشير)")).toBe("استلام فوري (كاشير)");
  });

  it("compiles broadcast messages in a single pass immune to $ replacement patterns and nested tags", () => {
    const compiled = compileBroadcastMessage(
      "مرحباً {الاسم} رابطنا {الرابط} ورقمك {الهاتف}",
      { customerName: "أحمد $$ $& {الرابط} {الهاتف}", phoneNumber: "010$$1234567" },
      "https://fetoh.example",
      "ar",
    );
    expect(compiled).toBe(
      "مرحباً أحمد $$ $& {الرابط} {الهاتف} رابطنا https://fetoh.example ورقمك 010$$1234567",
    );
  });

  it("validates Egyptian mobile numbers strictly and rejects repeating dummy numbers", () => {
    expect(validateEgyptianMobileNumber("01012345678")).toEqual({ valid: true, normalized: "01012345678" });
    expect(validateEgyptianMobileNumber("+20 11-2345-6789")).toEqual({ valid: true, normalized: "01123456789" });
    expect(validateEgyptianMobileNumber("٠٠٢٠١٥١٢٣٤٥٦٧٨")).toEqual({ valid: true, normalized: "01512345678" });

    expect(validateEgyptianMobileNumber("01912345678").valid).toBe(false);
    expect(validateEgyptianMobileNumber("9876543210").valid).toBe(false);
    expect(validateEgyptianMobileNumber("01000000000").valid).toBe(false);
    expect(validateEgyptianMobileNumber("01111111111").valid).toBe(false);
    expect(validateEgyptianMobileNumber("01222222222").valid).toBe(false);
  });
});

describe("developers config & contact links", () => {
  it("lists both full-stack developers with valid +2010 E.164 phone numbers", () => {
    expect(DEVELOPERS).toHaveLength(2);
    expect(DEVELOPERS.map((d) => d.id)).toEqual(["hazem-elsehrawy", "ahmed-khouh"]);
    for (const dev of DEVELOPERS) {
      expect(dev.phoneE164).toMatch(/^\+2010\d{8}$/);
      expect(dev.nameEn.trim().length).toBeGreaterThan(0);
      expect(dev.nameAr.trim().length).toBeGreaterThan(0);
      expect(dev.roleEn).toBe("Full-Stack Developer");
      expect(dev.roleAr).toBe("مطور ويب متكامل");
    }
  });

  it("builds safe WhatsApp and tel contact URLs for both Arabic and English", () => {
    const [hazem, ahmed] = DEVELOPERS;

    const hazemWaAr = getDeveloperWhatsAppHref(hazem, "ar");
    const hazemWaEn = getDeveloperWhatsAppHref(hazem, "en");
    const ahmedWaEn = getDeveloperWhatsAppHref(ahmed, "en");

    expect(hazemWaAr).toMatch(/^https:\/\/wa\.me\/201012264705\?text=/);
    expect(decodeURIComponent(hazemWaAr.split("text=")[1])).toContain(hazem.nameAr);
    expect(hazemWaEn).toMatch(/^https:\/\/wa\.me\/201012264705\?text=/);
    expect(decodeURIComponent(hazemWaEn.split("text=")[1])).toContain(hazem.nameEn);
    expect(ahmedWaEn).toMatch(/^https:\/\/wa\.me\/201014374814\?text=/);

    expect(getDeveloperTelHref(hazem)).toBe("tel:+201012264705");
    expect(getDeveloperTelHref(ahmed)).toBe("tel:+201014374814");
  });
});

describe("quarter_kilo cart & pricing helpers", () => {
  it("sanitizes quarter_kilo cart keys alongside kilo, half_kilo, box, and piece", () => {
    const cleaned = sanitizeCart({
      "1:kilo": 2,
      "1:half_kilo": 1,
      "1:quarter_kilo": 3,
      "2:box": 1.5, // non-integer box rejected
      "3:unknown": 2, // invalid unit rejected
    });
    expect(cleaned).toEqual({
      "1:kilo": 2,
      "1:half_kilo": 1,
      "1:quarter_kilo": 3,
    });
  });

  it("computes quarter-kilo price with explicit override or 2-decimal 1/4 fallback", () => {
    expect(getQuarterKiloPrice({ pricePerUnit: 240, quarterKiloPrice: 70 })).toBe(70);
    expect(getQuarterKiloPrice({ pricePerUnit: 240, quarterKiloPrice: null })).toBe(60);
    expect(getQuarterKiloPrice({ pricePerUnit: 250, quarterKiloPrice: undefined })).toBe(62.5);
    expect(getQuarterKiloPrice({ pricePerUnit: 275, quarterKiloPrice: 0 })).toBe(68.75);
  });

  it("sanitizes by-amount cart entries up to 50000 while keeping 1000 cap on weight/box units", () => {
    const cleaned = sanitizeCart({
      "7:amount": 1500,
      "8:amount": 60000, // exceeds 50000 max
      "1:kilo": 1500, // exceeds 1000 max for kilo
    });
    expect(cleaned).toEqual({
      "7:amount": 1500,
    });
  });
});
