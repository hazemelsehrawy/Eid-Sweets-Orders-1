import { Router, type IRouter, type Request, type Response, type RequestHandler } from "express";
import crypto from "crypto";
import { z } from "zod";
import {
  db,
  categoriesTable,
  ordersTable,
  orderItemsTable,
  usersTable,
  type Category,
  type Order,
  type OrderItem,
} from "@workspace/db";
import {
  CreateCategoryBody,
  UpdateCategoryBody,
  CreateOrderBody,
  UpdateOrderBody,
  BulkUpdateOrderStatusBody,
  TrackOrderQueryParams,
  ExportOrdersQueryParams,
  ListOrdersQueryParams,
} from "@workspace/api-zod";
import { eq, desc, asc, and, or, inArray, sql, ilike, ne } from "drizzle-orm";
import {
  applyRateLimitHeaders,
  checkDistributedRateLimit,
  extractClientIp,
  sensitiveRateLimitMiddleware,
  shouldEnforceInCurrentRequest,
} from "../lib/ratelimit";
import {
  issueFormToken,
  sanitizeTextInput,
  verifyPublicFormSubmission,
} from "../lib/bot-protection";

// Import from our modular service layer
import {
  SESSION_SECRET,
  ADMIN_INITIAL_PASSWORD,
  hashPassword,
  verifyPassword,
  createSessionToken,
  verifySessionToken,
  loginRateLimits,
  orderRateLimits,
  trackRateLimits,
  checkRateLimit,
  getClientIp,
  fallbackUsers,
  type FallbackUser,
  type StaffPermission,
  STAFF_PERMISSIONS,
  allStaffPermissions,
  getAuthenticatedUser,
  requirePermission,
  requireOwner,
  isOwner,
  hasStaffAccess,
  hasPermissionForUser,
  hasOwnerAccount,
  ensureDefaultOwner,
} from "../services/staff-auth.service";
import {
  getOverridePasswordStatus,
  setOverridePassword,
  clearOverridePassword,
  verifyCollectedOrderOverride,
  preserveOverrideAuditLines,
  appendOverrideAuditNote,
  OverrideValidationError,
  getGuestOrderLimits,
  setGuestOrderHourlyLimit,
  ShopSettingValidationError,
} from "../services/shop-settings.service";

import {
  numberValue,
  getDefaultSweetImage,
  toCategory,
  fallbackCategories,
  type FallbackCategory,
  ensureSeedCategories,
} from "../services/category.service";

import {
  ACTIVE_ORDER_STATUSES,
  InsufficientStockError,
  OrderValidationError,
  escapeLikePattern,
  toAsciiDigits,
  validateEgyptianMobileNumber,
  maskCustomerName,
  maskPhoneNumber,
  maskDeliveryAddress,
  parseDepositAmount,
  toDateString,
  fallbackOrders,
  type FallbackOrder,
  type FallbackOrderItem,
  getActiveReservations,
  generateUniqueOrderNumber,
  generateNextPosOrderNumber,
} from "../services/order.service";

import { sanitizeCsvCell } from "../services/csv-export.service";
import { getAggregatedDashboardSummary, getLocalTodayString } from "../services/dashboard.service";
import { ensureDatabaseSchema } from "../services/db-init.service";
import {
  getActiveShiftRecord,
  getActiveShiftForUser,
  startShiftForUser,
  endShiftForUser,
  getTodayShiftsOverview,
  getEmployeeRevenueProfile,
  recalculateClosedShiftSnapshot,
  forceEndShiftById,
  forceCloseActiveShiftIfAny,
  ShiftConflictError,
  ShiftNotFoundError,
  EmployeeNotFoundError,
  fallbackShifts,
} from "../services/shift.service";

// Re-export symbols for backward compatibility and test runner imports
export {
  SESSION_SECRET,
  ADMIN_INITIAL_PASSWORD,
  hashPassword,
  verifyPassword,
  createSessionToken,
  verifySessionToken,
  fallbackUsers,
  type FallbackUser,
  parseDepositAmount,
  toDateString,
  numberValue,
  getDefaultSweetImage,
  toCategory,
  fallbackCategories,
  type FallbackCategory,
  fallbackOrders,
  ACTIVE_ORDER_STATUSES,
  getActiveReservations,
  generateUniqueOrderNumber,
  generateNextPosOrderNumber,
  sanitizeCsvCell,
};

const router: IRouter = Router();

class OverrideForbiddenError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

class OverrideRateLimitError extends Error {
  code = "OVERRIDE_RATE_LIMITED";
  constructor(message: string) {
    super(message);
  }
}

function requireApprovedStaff(): RequestHandler {
  return async (req, res, next) => {
    try {
      const user = await getAuthenticatedUser(req);
      if (!user) {
        res.status(401).json({ error: "تسجيل الدخول مطلوب" });
        return;
      }
      if (!hasStaffAccess(user)) {
        res.status(403).json({ error: "هذا الحساب غير مفعّل للوصول إلى لوحة الموظفين" });
        return;
      }
      (req as any).staffUser = user;
      next();
    } catch (err) {
      next(err);
    }
  };
}

function requireActiveShiftForStaff(): RequestHandler {
  return async (req, res, next) => {
    try {
      const user = (req as any).staffUser ?? (await getAuthenticatedUser(req));
      if (!user) {
        res.status(401).json({ error: "تسجيل الدخول مطلوب" });
        return;
      }
      if (isOwner(user)) {
        next();
        return;
      }
      const activeShift = await getActiveShiftRecord(String(user.id));
      if (!activeShift) {
        res.status(403).json({
          code: "SHIFT_REQUIRED",
          error: "يجب فتح وردية نشطة أولاً قبل تنفيذ أي إجراء.",
        });
        return;
      }
      (req as any).staffActiveShift = activeShift;
      next();
    } catch (err) {
      next(err);
    }
  };
}

function requireOperationalPermission(permission: StaffPermission | StaffPermission[]): RequestHandler[] {
  return [requirePermission(permission), requireActiveShiftForStaff()];
}

function resolveOrderPaymentFields(params: {
  totalPrice: number;
  isStaff: boolean;
  isDirectDelivered: boolean;
  rawDepositAmount?: unknown;
  rawPaymentStatus?: unknown;
}): {
  depositAmount: number;
  remainingBalance: number;
  paymentStatus: "unpaid" | "partially_paid" | "paid";
} {
  const { totalPrice, isStaff, isDirectDelivered, rawDepositAmount, rawPaymentStatus } = params;
  if (!isStaff) {
    return { depositAmount: 0, remainingBalance: totalPrice, paymentStatus: "unpaid" };
  }
  if (isDirectDelivered) {
    return { depositAmount: totalPrice, remainingBalance: 0, paymentStatus: "paid" };
  }
  const hasExplicitDeposit = rawDepositAmount !== undefined && rawDepositAmount !== null && String(rawDepositAmount).trim() !== "";
  let depositAmount = hasExplicitDeposit
    ? Math.min(totalPrice, parseDepositAmount(rawDepositAmount))
    : rawPaymentStatus === "paid"
    ? totalPrice
    : 0;
  depositAmount = Number(depositAmount.toFixed(2));
  const remainingBalance = Number(Math.max(0, totalPrice - depositAmount).toFixed(2));
  const paymentStatus: "unpaid" | "partially_paid" | "paid" =
    remainingBalance <= 0 && totalPrice > 0
      ? "paid"
      : depositAmount > 0
      ? "partially_paid"
      : "unpaid";
  return { depositAmount, remainingBalance, paymentStatus };
}

function extractOverrideInputs(req: Request): {
  overridePassword: string | undefined;
  overrideReason: string;
} {
  const rawHeader = req.headers["x-override-password"];
  const headerStr = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const bodyPwd =
    typeof req.body?.overridePassword === "string" ? req.body.overridePassword : undefined;
  const overridePassword =
    bodyPwd !== undefined ? bodyPwd : typeof headerStr === "string" ? headerStr : undefined;
  const overrideReason =
    typeof req.body?.overrideReason === "string"
      ? sanitizeTextInput(req.body.overrideReason.replace(/[\r\n\t]+/g, " "), 200)
      : "";
  return { overridePassword, overrideReason };
}

async function enforceOverrideRateLimit(
  req: Request,
  authUser: Awaited<ReturnType<typeof getAuthenticatedUser>>,
): Promise<void> {
  if ((authUser && isOwner(authUser)) || !shouldEnforceInCurrentRequest(req)) {
    return;
  }
  const userLimit = await checkDistributedRateLimit(
    "sensitive",
    `override:user:${authUser?.id || "anon"}`,
  );
  const ipLimit = await checkDistributedRateLimit(
    "sensitive",
    `override:ip:${extractClientIp(req)}`,
  );
  if (!userLimit.success || !ipLimit.success) {
    throw new OverrideRateLimitError(
      "محاولات كثيرة لكلمة مرور التعديل. يرجى الانتظار بضع دقائق.",
    );
  }
}

async function assertCollectedOrderOverride(
  req: Request,
  authUser: Awaited<ReturnType<typeof getAuthenticatedUser>>,
  overridePassword: string | undefined,
  txExecutor?: Pick<typeof db, "select">,
  rateLimitPrechecked = false,
): Promise<void> {
  if (authUser && isOwner(authUser)) {
    return;
  }
  if (!rateLimitPrechecked) {
    await enforceOverrideRateLimit(req, authUser);
  }
  const check = await verifyCollectedOrderOverride(overridePassword, txExecutor);
  if (!check.ok) {
    throw new OverrideForbiddenError(check.error, check.code);
  }
}

const toOrderItem = (
  row: typeof orderItemsTable.$inferSelect,
  category?: (typeof categoriesTable.$inferSelect) | null,
) => {
  const fallbackCat = fallbackCategories.find((c) => c.id === row.categoryId);
  return {
    id: row.id,
    categoryId: row.categoryId,
    categoryName: row.categoryNameSnapshot || category?.name || fallbackCat?.name || "حلويات العيد",
    unit: (row.unit || category?.unit || fallbackCat?.unit || "kilo") as
      | "kilo"
      | "half_kilo"
      | "quarter_kilo"
      | "box"
      | "piece"
      | "amount",
    quantity: numberValue(row.quantity),
    subtotal: numberValue(row.subtotal),
  };
};

let nextFallbackOrderId = fallbackOrders.length;

const USERNAME_ALLOWLIST_REGEX = /^[a-zA-Z0-9._\u0600-\u06FF-]+$/;
const DUMMY_PASSWORD_HASH = hashPassword("eid-sweets-constant-time-dummy-password-2026");

const StaffLoginBodySchema = z.object({
  username: z.string().trim().min(1, "اسم المستخدم مطلوب").max(160),
  password: z.string().min(1, "كلمة المرور مطلوبة").max(128),
  role: z.enum(["owner", "staff"]).optional(),
});

const StaffRegisterBodySchema = z.object({
  fullName: z.string().trim().min(2, "الاسم الكامل مطلوب").max(120),
  username: z
    .string()
    .trim()
    .min(3, "اسم المستخدم يجب أن يكون 3 أحرف على الأقل")
    .max(64)
    .refine((v) => !/\s/.test(v), "اسم المستخدم يجب ألا يحتوي على مسافات")
    .refine(
      (v) => USERNAME_ALLOWLIST_REGEX.test(v),
      "اسم المستخدم يمكن أن يحتوي على حروف وأرقام و . _ - فقط",
    ),
  email: z
    .string()
    .trim()
    .max(160)
    .refine((v) => !v || z.string().email().safeParse(v).success, "البريد الإلكتروني غير صالح")
    .optional(),
  password: z.string().min(6, "كلمة المرور يجب أن تكون 6 أحرف على الأقل").max(128),
});

const ChangePasswordBodySchema = z.object({
  currentPassword: z.string().min(1, "كلمة المرور الحالية مطلوبة").max(128),
  newPassword: z.string().min(6, "كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل").max(128),
});

const UpdateStaffCredentialsBodySchema = z
  .object({
    username: z
      .string()
      .trim()
      .min(3, "اسم المستخدم يجب أن يكون 3 أحرف على الأقل")
      .max(64)
      .refine((v) => !/\s/.test(v), "اسم المستخدم يجب ألا يحتوي على مسافات")
      .refine(
        (v) => USERNAME_ALLOWLIST_REGEX.test(v),
        "اسم المستخدم يمكن أن يحتوي على حروف وأرقام و . _ - فقط",
      )
      .optional(),
    newPassword: z
      .string()
      .min(6, "كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل")
      .max(128)
      .optional(),
  })
  .refine((d) => d.username !== undefined || d.newPassword !== undefined, {
    message: "يرجى إدخال اسم مستخدم جديد أو كلمة مرور جديدة",
  });

const SAFE_DATA_IMAGE_REGEX = /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i;
export function isSafeCategoryImageUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("data:")) {
    return trimmed.length <= 90_000 && SAFE_DATA_IMAGE_REGEX.test(trimmed);
  }
  if (trimmed.length > 2048) return false;
  if (trimmed.startsWith("/")) return !trimmed.startsWith("//");
  return /^https?:\/\//i.test(trimmed);
}

const HardenedImageUrlSchema = z
  .string()
  .trim()
  .refine(isSafeCategoryImageUrl, "رابط أو صيغة الصورة غير صالحة أو حجم الصورة أكبر من الحد المسموح (90 كيلوبايت)");

const HardenedCreateCategoryBody = CreateCategoryBody.extend({
  name: z.string().trim().min(1, "اسم الصنف مطلوب").max(120),
  unit: z.enum(["kilo", "half_kilo", "quarter_kilo", "box", "piece", "amount"]),
  pricePerUnit: z.number().finite().min(0).max(999999),
  stockQuantity: z.number().finite().min(0).max(999999),
  lowStockThreshold: z.number().finite().min(0).max(999999).optional(),
  halfKiloPrice: z.number().finite().min(0).max(999999).nullish(),
  halfKiloStock: z.number().finite().min(0).max(999999).optional(),
  halfKiloThreshold: z.number().finite().min(0).max(999999).optional(),
  quarterKiloEnabled: z.boolean().optional(),
  quarterKiloPrice: z.number().finite().min(0).max(999999).nullish(),
  quarterKiloStock: z.number().finite().min(0).max(999999).optional(),
  quarterKiloThreshold: z.number().finite().min(0).max(999999).optional(),
  imageUrl: HardenedImageUrlSchema.nullish(),
});

const HardenedUpdateCategoryBody = UpdateCategoryBody.extend({
  name: z.string().trim().min(1, "اسم الصنف مطلوب").max(120).optional(),
  unit: z.enum(["kilo", "half_kilo", "quarter_kilo", "box", "piece", "amount"]).optional(),
  pricePerUnit: z.number().finite().min(0).max(999999).optional(),
  stockQuantity: z.number().finite().min(0).max(999999).optional(),
  lowStockThreshold: z.number().finite().min(0).max(999999).optional(),
  halfKiloPrice: z.number().finite().min(0).max(999999).nullish(),
  halfKiloStock: z.number().finite().min(0).max(999999).optional(),
  halfKiloThreshold: z.number().finite().min(0).max(999999).optional(),
  quarterKiloEnabled: z.boolean().optional(),
  quarterKiloPrice: z.number().finite().min(0).max(999999).nullish(),
  quarterKiloStock: z.number().finite().min(0).max(999999).optional(),
  quarterKiloThreshold: z.number().finite().min(0).max(999999).optional(),
  imageUrl: HardenedImageUrlSchema.nullish(),
  stockDelta: z.number().finite().min(-100000).max(100000).optional(),
  halfKiloStockDelta: z.number().finite().min(-100000).max(100000).optional(),
  quarterKiloStockDelta: z.number().finite().min(-100000).max(100000).optional(),
});

const DB_UNAVAILABLE_ERROR = "الخدمة غير متاحة مؤقتاً. يرجى المحاولة مرة أخرى بعد قليل.";

function isMemoryFallbackAllowed(): boolean {
  return !process.env.DATABASE_URL || process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
}

function sendDbUnavailable(res: Response): void {
  res.setHeader("Cache-Control", "no-store");
  res.status(503).json({ error: DB_UNAVAILABLE_ERROR });
}

function toPublicCategory(cat: {
  id: number;
  name: string;
  unit: string;
  pricePerUnit: number;
  halfKiloPrice: number | null;
  quarterKiloEnabled: boolean;
  quarterKiloPrice: number | null;
  imageUrl: string | null;
  isActive: boolean;
  availableStock: number;
  availableHalfKiloStock: number;
  availableQuarterKiloStock: number;
}) {
  return {
    id: cat.id,
    name: cat.name,
    unit: cat.unit,
    pricePerUnit: cat.pricePerUnit,
    halfKiloPrice: cat.halfKiloPrice,
    quarterKiloEnabled: Boolean(cat.quarterKiloEnabled),
    quarterKiloPrice: cat.quarterKiloPrice,
    imageUrl: cat.imageUrl,
    isActive: cat.isActive,
    availableStock: cat.availableStock,
    availableHalfKiloStock: cat.availableHalfKiloStock,
    availableQuarterKiloStock: cat.availableQuarterKiloStock,
  };
}

const HardenedCreateOrderBody = CreateOrderBody.extend({
  customerName: z.string().trim().min(2).max(160),
  phoneNumber: z.string().trim().min(7).max(32),
  pickupTime: z.string().trim().min(1).max(32),
  deliveryMethod: z.enum(["pickup", "delivery"]).default("pickup"),
  deliveryAddress: z.string().max(300).nullish(),
  notes: z.string().max(500).optional(),
  paymentMethod: z.enum(["cash", "instapay", "vodafone_cash", "card"]).optional(),
  paymentStatus: z.enum(["unpaid", "partially_paid", "paid"]).optional(),
  items: z
    .array(
      z
        .object({
          categoryId: z.number().int().positive(),
          quantity: z.number().finite().min(0.25).max(50000),
          unit: z.enum(["kilo", "half_kilo", "quarter_kilo", "box", "piece", "amount"]).optional(),
        })
        .refine((item) => item.unit === "amount" || item.quantity <= 1000, {
          message: "الكمية المطلوبة تتجاوز الحد الأقصى المسموح (1000)",
        }),
    )
    .min(1)
    .max(50),
});

const HardenedUpdateOrderBody = UpdateOrderBody.extend({
  deliveryMethod: z.enum(["pickup", "delivery"]).optional(),
  deliveryAddress: z.string().max(300).nullish(),
  paymentMethod: z.enum(["cash", "instapay", "vodafone_cash", "card"]).optional(),
  paymentStatus: z.enum(["unpaid", "partially_paid", "paid"]).optional(),
});

/* ========================================================================== */
/* SECURITY & FORM TOKEN ENDPOINT                                             */
/* ========================================================================== */

router.get("/security/form-token", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({
    token: issueFormToken(),
    minDelayMs: 2000,
    turnstileEnabled: Boolean(process.env.TURNSTILE_SECRET_KEY?.trim()),
  });
});

/* ========================================================================== */
/* STAFF AUTHENTICATION & MANAGEMENT ENDPOINTS                                */
/* ========================================================================== */

router.get("/staff/access", async (req, res, next) => {
  try {
    const user = await getAuthenticatedUser(req);
    if (!user) {
      res.json({
        staffAccess: false,
        role: "none",
        permissions: [],
        canManageTeam: false,
        setupAvailable: !(await hasOwnerAccount()),
      });
      return;
    }

    const metadata = (user.publicMetadata || {}) as any;
    const isOwnerUser = metadata.role === "owner";
    const staffAccess = isOwnerUser || metadata.staffAccess === true;
    const permissions: StaffPermission[] = isOwnerUser
      ? allStaffPermissions
      : Array.isArray(metadata.permissions)
      ? metadata.permissions.filter((p: any) => STAFF_PERMISSIONS.includes(p))
      : [];

    res.json({
      staffAccess,
      role: isOwnerUser ? "owner" : staffAccess ? "staff" : "none",
      permissions,
      canManageTeam: isOwnerUser,
      setupAvailable: false,
      userId: user.id,
      name: user.firstName || user.username || "",
      username: user.username || "",
    });
  } catch (error) {
    next(error);
  }
});

// SEC-03: Block claim-owner if an owner already exists
router.post("/staff/claim-owner", sensitiveRateLimitMiddleware("claim-owner"), async (req, res, next) => {
  try {
    const user = await getAuthenticatedUser(req);
    if (!user) {
      res.status(401).json({ error: "يجب تسجيل الدخول أولاً لإنشاء حساب المالك" });
      return;
    }

    if (await hasOwnerAccount()) {
      res.status(403).json({ error: "تم تعيين مالك المتجر مسبقاً ولا يمكن إنشاء مالك جديد" });
      return;
    }

    await ensureDefaultOwner();
    const userPerms = hasStaffAccess(user) ? (isOwner(user) ? allStaffPermissions : []) : [];
    res.json({
      bootstrapped: true,
      staffAccess: hasStaffAccess(user),
      role: isOwner(user) ? "owner" : "staff",
      permissions: isOwner(user) ? allStaffPermissions : userPerms,
      canManageTeam: isOwner(user),
      setupAvailable: false,
      userId: user.id,
    });
  } catch (error) {
    next(error);
  }
});

// SEC-04 & SEC-06: Hardened Staff Login
router.post("/staff/login", sensitiveRateLimitMiddleware("login"), async (req, res) => {
  try {
    const botCheck = await verifyPublicFormSubmission(req, { expectedAction: "login" });
    if (!botCheck.ok) {
      res.status(botCheck.status).json({ error: botCheck.error, code: botCheck.code });
      return;
    }

    const ip = getClientIp(req);
    if (!checkRateLimit(loginRateLimits, ip, 15, 5 * 60 * 1000)) {
      res.status(429).json({ error: "محاولات تسجيل دخول كثيرة جداً. يرجى الانتظار بضع دقائق." });
      return;
    }

    const rawBody = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    if (!rawBody.password) {
      res.status(400).json({ error: "كلمة المرور مطلوبة" });
      return;
    }
    if (!rawBody.username || !String(rawBody.username).trim()) {
      res.status(400).json({ error: "اسم المستخدم مطلوب" });
      return;
    }

    const parsedLogin = StaffLoginBodySchema.safeParse({
      username: sanitizeTextInput(rawBody.username, 160),
      password: typeof rawBody.password === "string" ? rawBody.password : "",
      role: rawBody.role,
    });
    if (!parsedLogin.success) {
      res.status(400).json({ error: parsedLogin.error.issues[0]?.message || "بيانات الدخول غير صالحة" });
      return;
    }

    const { username: trimmedUsername, password, role } = parsedLogin.data;
    await ensureDefaultOwner();

    const selectedRole = role === "staff" ? "staff" : "owner";
    const normalizedLogin = trimmedUsername.toLowerCase();

    if (shouldEnforceInCurrentRequest(req)) {
      const userRate = await checkDistributedRateLimit("sensitive", `login-user:${normalizedLogin}`);
      if (!userRate.success) {
        applyRateLimitHeaders(res, userRate);
        res.status(429).json({ error: "محاولات تسجيل دخول كثيرة جداً لهذا الحساب. يرجى الانتظار بضع دقائق." });
        return;
      }
    }

    let targetUser: any = null;
    if (process.env.DATABASE_URL) {
      try {
        const rows = await db
          .select()
          .from(usersTable)
          .where(
            and(
              eq(usersTable.role, selectedRole),
              or(
                sql`LOWER(${usersTable.username}) = LOWER(${trimmedUsername})`,
                sql`LOWER(${usersTable.email}) = LOWER(${trimmedUsername})`,
              ),
            ),
          )
          .orderBy(sql`CASE WHEN ${usersTable.status} = 'approved' THEN 0 ELSE 1 END`, asc(usersTable.id))
          .limit(1);
        if (rows.length > 0) targetUser = rows[0];
      } catch (err) {
        console.error("Login DB error:", err);
        if (!isMemoryFallbackAllowed()) {
          sendDbUnavailable(res);
          return;
        }
        const memMatches = fallbackUsers.filter(
          (u) =>
            u.role === selectedRole &&
            (u.username.toLowerCase() === normalizedLogin ||
              (u.email && u.email.toLowerCase() === normalizedLogin)),
        );
        targetUser = memMatches.find((u) => u.status === "approved") ?? memMatches[0] ?? null;
      }
    } else {
      const memMatches = fallbackUsers.filter(
        (u) =>
          u.role === selectedRole &&
          (u.username.toLowerCase() === normalizedLogin ||
            (u.email && u.email.toLowerCase() === normalizedLogin)),
      );
      targetUser = memMatches.find((u) => u.status === "approved") ?? memMatches[0] ?? null;
    }

    if (targetUser && shouldEnforceInCurrentRequest(req)) {
      const uidRate = await checkDistributedRateLimit("sensitive", `login-uid:${targetUser.id}`);
      if (!uidRate.success) {
        applyRateLimitHeaders(res, uidRate);
        res.status(429).json({ error: "محاولات تسجيل دخول كثيرة جداً لهذا الحساب. يرجى الانتظار بضع دقائق." });
        return;
      }
    }

    if (!targetUser) {
      verifyPassword(password, DUMMY_PASSWORD_HASH);
      res.status(401).json({ error: "اسم المستخدم أو كلمة المرور غير صحيحة" });
      return;
    }

    if (!verifyPassword(password, targetUser.passwordHash)) {
      res.status(401).json({ error: "اسم المستخدم أو كلمة المرور غير صحيحة" });
      return;
    }

    if (targetUser.role !== "owner" && (!targetUser.staffAccess || targetUser.status !== "approved")) {
      const isPending = targetUser.status === "pending";
      res.status(403).json({
        error: isPending
          ? "حسابك قيد انتظار موافقة مالك المحل"
          : "تم إيقاف أو تعطيل هذا الحساب من قبل إدارة المحل",
        pendingApproval: isPending,
        accountDisabled: !isPending,
      });
      return;
    }

    const token = createSessionToken(targetUser.id, SESSION_SECRET, targetUser.tokenVersion ?? 1);
    // SEC-06: Strict SameSite cookie flags (cookie-only web auth — omit raw token from JSON)
    res.cookie("staff_session", token, {
      httpOnly: true,
      sameSite: "strict",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    const userPermissions = targetUser.role === "owner"
      ? allStaffPermissions
      : (targetUser.permissions as StaffPermission[]) || [];

    res.json({
      success: true,
      role: targetUser.role,
      user: {
        userId: String(targetUser.id),
        name: targetUser.fullName,
        email: targetUser.email || `${targetUser.username}@local`,
        username: targetUser.username,
        role: targetUser.role,
        status: targetUser.status,
        staffAccess: targetUser.staffAccess,
        permissions: userPermissions,
      },
    });
  } catch (error) {
    res.status(500).json({ error: "حدث خطأ أثناء تسجيل الدخول" });
  }
});

router.post("/staff/register", sensitiveRateLimitMiddleware("register"), async (req, res) => {
  try {
    const botCheck = await verifyPublicFormSubmission(req, { expectedAction: "register" });
    if (!botCheck.ok) {
      res.status(botCheck.status).json({ error: botCheck.error, code: botCheck.code });
      return;
    }

    const rawBody = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    if (!rawBody.username || !rawBody.password || !rawBody.fullName) {
      res.status(400).json({ error: "جميع الحقول الأساسية مطلوبة (الاسم، اسم المستخدم، كلمة المرور)" });
      return;
    }

    const parsedReg = StaffRegisterBodySchema.safeParse({
      fullName: sanitizeTextInput(rawBody.fullName, 120),
      username: sanitizeTextInput(rawBody.username, 64).toLowerCase(),
      email: rawBody.email ? sanitizeTextInput(rawBody.email, 160) : undefined,
      password: typeof rawBody.password === "string" ? rawBody.password : "",
    });
    if (!parsedReg.success) {
      res.status(400).json({ error: parsedReg.error.issues[0]?.message || "بيانات التسجيل غير صالحة" });
      return;
    }

    const cleanUsername = parsedReg.data.username.toLowerCase();
    const fullName = parsedReg.data.fullName;
    const email = parsedReg.data.email;
    const password = parsedReg.data.password;

    await ensureDefaultOwner();

    if (process.env.DATABASE_URL) {
      try {
        const [{ count: pendingCount }] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(usersTable)
          .where(eq(usersTable.status, "pending"));
        if ((pendingCount ?? 0) >= 50) {
          res.status(429).json({
            error: "تم الوصول للحد الأقصى لطلبات الانضمام المعلقة حالياً. يرجى التواصل مع مالك المحل.",
          });
          return;
        }

        const cleanEmail = email ? String(email).trim() : null;
        const existing = await db
          .select({ id: usersTable.id, username: usersTable.username })
          .from(usersTable)
          .where(
            cleanEmail
              ? or(
                  sql`LOWER(${usersTable.username}) = LOWER(${cleanUsername})`,
                  sql`LOWER(${usersTable.email}) = LOWER(${cleanEmail})`,
                )
              : sql`LOWER(${usersTable.username}) = LOWER(${cleanUsername})`,
          )
          .limit(1);
        if (existing.length > 0) {
          const isUsernameDup = existing[0].username?.toLowerCase() === cleanUsername.toLowerCase();
          res.status(409).json({
            error: isUsernameDup ? "اسم المستخدم مسجل مسبقاً" : "البريد الإلكتروني مسجل مسبقاً",
          });
          return;
        }

        const passwordHash = hashPassword(String(password));
        await db.insert(usersTable).values({
          username: cleanUsername,
          fullName: String(fullName).trim(),
          email: cleanEmail,
          passwordHash,
          role: "staff",
          status: "pending",
          staffAccess: false,
          permissions: [],
        });

        res.status(201).json({
          success: true,
          message: "تم إرسال طلب الانضمام بنجاح وهو بانتظار موافقة مدير المحل",
        });
        return;
      } catch (err: any) {
        if (err?.code === "23505" || err?.cause?.code === "23505") {
          res.status(409).json({ error: "اسم المستخدم مسجل مسبقاً" });
          return;
        }
        console.error("Register DB error:", err);
        if (!isMemoryFallbackAllowed()) {
          sendDbUnavailable(res);
          return;
        }
      }
    }

    if (fallbackUsers.filter((u) => u.status === "pending").length >= 50) {
      res.status(429).json({
        error: "تم الوصول للحد الأقصى لطلبات الانضمام المعلقة حالياً. يرجى التواصل مع مالك المحل.",
      });
      return;
    }

    const cleanEmailMem = email ? String(email).trim() : null;
    const existingMem = fallbackUsers.find(
      (u) =>
        u.username.toLowerCase() === cleanUsername.toLowerCase() ||
        Boolean(cleanEmailMem && u.email && u.email.toLowerCase() === cleanEmailMem.toLowerCase()),
    );
    if (existingMem) {
      const isUsernameDup = existingMem.username.toLowerCase() === cleanUsername.toLowerCase();
      res.status(409).json({
        error: isUsernameDup ? "اسم المستخدم مسجل مسبقاً" : "البريد الإلكتروني مسجل مسبقاً",
      });
      return;
    }

    const newId = fallbackUsers.length > 0 ? Math.max(...fallbackUsers.map((u) => u.id)) + 1 : 1;
    fallbackUsers.push({
      id: newId,
      username: cleanUsername,
      fullName: String(fullName).trim(),
      email: cleanEmailMem,
      passwordHash: hashPassword(String(password)),
      role: "staff",
      status: "pending",
      staffAccess: false,
      permissions: [],
    });

    res.status(201).json({
      success: true,
      message: "تم إرسال طلب الانضمام بنجاح وهو بانتظار موافقة مدير المحل",
    });
  } catch (error) {
    res.status(500).json({ error: "حدث خطأ أثناء تسجيل الموظف" });
  }
});

router.post("/staff/change-password", sensitiveRateLimitMiddleware("change-password"), async (req, res) => {
  try {
    const user = await getAuthenticatedUser(req);
    if (!user) {
      res.status(401).json({ error: "تسجيل الدخول مطلوب" });
      return;
    }

    const parsedChange = ChangePasswordBodySchema.safeParse(req.body || {});
    if (!parsedChange.success) {
      res.status(400).json({
        error: parsedChange.error.issues[0]?.message || "كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل",
      });
      return;
    }
    const { currentPassword, newPassword } = parsedChange.data;

    const userIdNum = parseInt(user.id, 10);
    if (!Number.isInteger(userIdNum) || userIdNum <= 0) {
      res.status(400).json({ error: "تغيير كلمة المرور متاح لحسابات النظام المحلية فقط" });
      return;
    }
    let targetUser: any = null;

    if (process.env.DATABASE_URL) {
      try {
        const rows = await db.select().from(usersTable).where(eq(usersTable.id, userIdNum)).limit(1);
        if (rows.length > 0) targetUser = rows[0];
      } catch (err) {
        console.error("Change password DB error:", err);
        if (!isMemoryFallbackAllowed()) {
          sendDbUnavailable(res);
          return;
        }
        targetUser = fallbackUsers.find((u) => u.id === userIdNum);
      }
    } else {
      targetUser = fallbackUsers.find((u) => u.id === userIdNum);
    }

    if (!targetUser) {
      res.status(404).json({ error: "المستخدم غير موجود" });
      return;
    }

    if (!verifyPassword(String(currentPassword), targetUser.passwordHash)) {
      res.status(400).json({ error: "كلمة المرور الحالية غير صحيحة" });
      return;
    }

    const newHash = hashPassword(String(newPassword));
    let nextTokenVersion = (targetUser.tokenVersion ?? 1) + 1;
    if (process.env.DATABASE_URL) {
      const [updated] = await db
        .update(usersTable)
        .set({
          passwordHash: newHash,
          tokenVersion: sql`COALESCE(${usersTable.tokenVersion}, 1) + 1`,
          updatedAt: new Date(),
        })
        .where(eq(usersTable.id, userIdNum))
        .returning({ tokenVersion: usersTable.tokenVersion });
      if (updated?.tokenVersion) {
        nextTokenVersion = updated.tokenVersion;
      }
    } else {
      targetUser.passwordHash = newHash;
      targetUser.tokenVersion = nextTokenVersion;
    }

    const rotatedToken = createSessionToken(userIdNum, SESSION_SECRET, nextTokenVersion);
    res.cookie("staff_session", rotatedToken, {
      httpOnly: true,
      sameSite: "strict",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    res.json({ success: true, message: "تم تغيير كلمة المرور بنجاح" });
  } catch (error) {
    res.status(500).json({ error: "حدث خطأ أثناء تغيير كلمة المرور" });
  }
});

router.post("/staff/logout", async (req, res) => {
  try {
    const user = await getAuthenticatedUser(req);
    const userIdNum = user ? parseInt(user.id, 10) : NaN;
    if (Number.isInteger(userIdNum) && userIdNum > 0) {
      if (process.env.DATABASE_URL) {
        await db
          .update(usersTable)
          .set({ tokenVersion: sql`COALESCE(${usersTable.tokenVersion}, 1) + 1`, updatedAt: new Date() })
          .where(eq(usersTable.id, userIdNum))
          .catch((err) => {
            console.error("Failed to bump tokenVersion on logout:", err);
          });
      } else {
        const found = fallbackUsers.find((u) => u.id === userIdNum);
        if (found) found.tokenVersion = (found.tokenVersion ?? 1) + 1;
      }
    }
  } catch (err) {
    console.error("Staff logout lookup error:", err);
  }
  res.clearCookie("staff_session", {
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production",
    path: "/",
  });
  res.json({ success: true });
});

router.get("/staff/users", requireOwner(), async (_req, res, next) => {
  try {
    await ensureDefaultOwner();
    if (process.env.DATABASE_URL) {
      try {
        const dbUsers = await db.select().from(usersTable).orderBy(asc(usersTable.id));
        const members = dbUsers.map((u) => ({
          userId: String(u.id),
          name: u.fullName,
          email: u.email || `${u.username}@local`,
          username: u.username,
          role: u.role,
          status: u.status,
          staffAccess: u.staffAccess,
          permissions: (u.permissions || []) as StaffPermission[],
        }));
        res.json(members);
        return;
      } catch (err) {
        console.error("List users DB error:", err);
        if (!isMemoryFallbackAllowed()) {
          sendDbUnavailable(res);
          return;
        }
      }
    }

    const members = fallbackUsers.map((u) => ({
      userId: String(u.id),
      name: u.fullName,
      email: u.email || `${u.username}@local`,
      username: u.username,
      role: u.role,
      status: u.status,
      staffAccess: u.staffAccess,
      permissions: u.permissions,
    }));
    res.json(members);
  } catch (error) {
    next(error);
  }
});

const PatchStaffUserBodySchema = z.object({
  staffAccess: z.boolean().optional(),
  permissions: z.array(z.string()).optional(),
  status: z.enum(["pending", "approved", "rejected"]).optional(),
});

// INJ-03: Validate staff user update
router.patch("/staff/users/:userId", requireOwner(), async (req, res, next) => {
  try {
    const userIdNum = parseInt(String(req.params.userId), 10);
    if (!Number.isInteger(userIdNum) || userIdNum <= 0) {
      res.status(400).json({ error: "معرف الموظف غير صالح" });
      return;
    }
    const parsedPatch = PatchStaffUserBodySchema.safeParse(req.body || {});
    if (!parsedPatch.success) {
      res.status(400).json({ error: "بيانات تحديث الصلاحيات غير صالحة" });
      return;
    }
    const { staffAccess, permissions, status } = parsedPatch.data;

    let target: any = null;
    if (process.env.DATABASE_URL) {
      const existing = await db.select().from(usersTable).where(eq(usersTable.id, userIdNum)).limit(1);
      if (existing.length > 0) target = existing[0];
    } else {
      target = fallbackUsers.find((u) => u.id === userIdNum) || null;
    }

    if (!target) {
      res.status(404).json({ error: "الموظف غير موجود" });
      return;
    }

    if (target.role === "owner") {
      res.status(400).json({ error: "لا يمكن تعديل صلاحيات حساب المالك" });
      return;
    }

    const nextStatus =
      status || (staffAccess === true ? "approved" : staffAccess === false ? "rejected" : target.status);
    const nextAccess =
      nextStatus === "approved" && (staffAccess !== undefined ? Boolean(staffAccess) : true);
    const previousPermissions = ((target.permissions || []) as StaffPermission[]).filter((p) => p !== "team");
    const nextPermissions = Array.isArray(permissions)
      ? Array.from(
          new Set(
            permissions.filter(
              (p): p is StaffPermission => STAFF_PERMISSIONS.includes(p as StaffPermission) && p !== "team",
            ),
          ),
        )
      : previousPermissions;

    const permissionsRemoved = previousPermissions.some((p) => !nextPermissions.includes(p));
    const shouldRevokeSession = !nextAccess || nextStatus !== "approved" || permissionsRemoved;

    if (!nextAccess) {
      await forceCloseActiveShiftIfAny(String(userIdNum), "تم إغلاق الوردية تلقائياً عند تعطيل الحساب");
    }

    let updated: any = null;
    if (process.env.DATABASE_URL) {
      const [dbUpdated] = await db
        .update(usersTable)
        .set({
          staffAccess: nextAccess,
          status: nextStatus,
          permissions: nextPermissions,
          ...(shouldRevokeSession
            ? { tokenVersion: sql`COALESCE(${usersTable.tokenVersion}, 1) + 1` }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(usersTable.id, userIdNum))
        .returning();
      updated = dbUpdated;
    } else {
      target.staffAccess = nextAccess;
      target.status = nextStatus;
      target.permissions = nextPermissions;
      if (shouldRevokeSession) {
        target.tokenVersion = (target.tokenVersion ?? 1) + 1;
      }
      updated = target;
    }

    res.json({
      userId: String(updated.id),
      name: updated.fullName,
      email: updated.email || `${updated.username}@local`,
      username: updated.username,
      role: updated.role,
      status: updated.status,
      staffAccess: updated.staffAccess,
      permissions: updated.permissions,
    });
  } catch (error) {
    next(error);
  }
});

// Owner: update a staff member's username and/or password
router.patch(
  "/staff/users/:userId/credentials",
  requireOwner(),
  sensitiveRateLimitMiddleware("staff-credentials"),
  async (req, res, next) => {
    try {
      const userIdNum = parseInt(String(req.params.userId), 10);
      if (!Number.isInteger(userIdNum) || userIdNum <= 0) {
        res.status(400).json({ error: "معرف الموظف غير صالح" });
        return;
      }

      const rawBody = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
      const normalizedInput = {
        username:
          typeof rawBody.username === "string" && rawBody.username.trim() !== ""
            ? sanitizeTextInput(rawBody.username, 64).toLowerCase()
            : undefined,
        newPassword:
          typeof rawBody.newPassword === "string" && rawBody.newPassword.length > 0
            ? rawBody.newPassword
            : undefined,
      };

      const parsed = UpdateStaffCredentialsBodySchema.safeParse(normalizedInput);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message || "بيانات التعديل غير صالحة",
        });
        return;
      }

      const nextUsername = parsed.data.username;
      const nextPassword = parsed.data.newPassword;

      if (process.env.DATABASE_URL) {
        await ensureDatabaseSchema();
      }

      let target: any = null;
      if (process.env.DATABASE_URL) {
        const existing = await db
          .select()
          .from(usersTable)
          .where(eq(usersTable.id, userIdNum))
          .limit(1);
        if (existing.length > 0) target = existing[0];
      } else {
        target = fallbackUsers.find((u) => u.id === userIdNum) || null;
      }

      if (!target) {
        res.status(404).json({ error: "الموظف غير موجود" });
        return;
      }

      if (target.role === "owner") {
        res.status(400).json({ error: "لا يمكن تعديل بيانات المالك من هنا" });
        return;
      }

      const usernameChanged =
        nextUsername !== undefined &&
        nextUsername !== String(target.username || "").toLowerCase();

      if (usernameChanged && nextUsername) {
        if (process.env.DATABASE_URL) {
          const conflict = await db
            .select({ id: usersTable.id })
            .from(usersTable)
            .where(
              and(
                sql`LOWER(${usersTable.username}) = LOWER(${nextUsername})`,
                ne(usersTable.id, userIdNum),
              ),
            )
            .limit(1);
          if (conflict.length > 0) {
            res.status(409).json({ error: "اسم المستخدم مستخدم بالفعل لحساب آخر" });
            return;
          }
        } else {
          const conflict = fallbackUsers.find(
            (u) => u.id !== userIdNum && u.username.toLowerCase() === nextUsername,
          );
          if (conflict) {
            res.status(409).json({ error: "اسم المستخدم مستخدم بالفعل لحساب آخر" });
            return;
          }
        }
      }

      const nextPasswordHash = nextPassword ? hashPassword(nextPassword) : undefined;
      let updated: any = null;

      if (process.env.DATABASE_URL) {
        const patchValues: Record<string, any> = { updatedAt: new Date() };
        if (nextUsername !== undefined) patchValues.username = nextUsername;
        if (nextPasswordHash !== undefined) {
          patchValues.passwordHash = nextPasswordHash;
          patchValues.tokenVersion = sql`COALESCE(${usersTable.tokenVersion}, 1) + 1`;
        }

        try {
          const [dbUpdated] = await db
            .update(usersTable)
            .set(patchValues)
            .where(eq(usersTable.id, userIdNum))
            .returning();
          updated = dbUpdated;
        } catch (dbErr: any) {
          if (dbErr?.code === "23505" || dbErr?.cause?.code === "23505") {
            res.status(409).json({ error: "اسم المستخدم مستخدم بالفعل لحساب آخر" });
            return;
          }
          throw dbErr;
        }
      } else {
        if (nextUsername !== undefined) target.username = nextUsername;
        if (nextPasswordHash !== undefined) {
          target.passwordHash = nextPasswordHash;
          target.tokenVersion = (target.tokenVersion ?? 1) + 1;
        }
        updated = target;
      }

      res.json({
        success: true,
        message: "تم تحديث بيانات دخول الموظف بنجاح",
        user: {
          userId: String(updated.id),
          name: updated.fullName,
          email: updated.email || `${updated.username}@local`,
          username: updated.username,
          role: updated.role,
          status: updated.status,
          staffAccess: updated.staffAccess,
          permissions: updated.permissions || [],
        },
      });
    } catch (error) {
      next(error);
    }
  },
);

router.delete("/staff/users/:userId", requireOwner(), async (req, res, next) => {
  try {
    const userIdNum = parseInt(String(req.params.userId), 10);
    if (!Number.isInteger(userIdNum) || userIdNum <= 0) {
      res.status(400).json({ error: "معرف الموظف غير صالح" });
      return;
    }

    let target: any = null;
    if (process.env.DATABASE_URL) {
      const existing = await db.select().from(usersTable).where(eq(usersTable.id, userIdNum)).limit(1);
      if (existing.length > 0) target = existing[0];
    } else {
      target = fallbackUsers.find((u) => u.id === userIdNum) || null;
    }

    if (!target) {
      res.status(404).json({ error: "الموظف غير موجود" });
      return;
    }

    if (target.role === "owner") {
      res.status(400).json({ error: "لا يمكن حذف حساب المالك الرئيسي" });
      return;
    }

    await forceCloseActiveShiftIfAny(String(userIdNum), "تم إغلاق الوردية تلقائياً عند حذف الحساب");

    if (process.env.DATABASE_URL) {
      await db.delete(usersTable).where(eq(usersTable.id, userIdNum));
    } else {
      const idx = fallbackUsers.findIndex((u) => u.id === userIdNum);
      if (idx !== -1) fallbackUsers.splice(idx, 1);
    }
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

router.get("/staff/override-password", requireOwner(), async (_req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const status = await getOverridePasswordStatus();
    res.json(status);
  } catch (error) {
    next(error);
  }
});

router.put(
  "/staff/override-password",
  requireOwner(),
  sensitiveRateLimitMiddleware("override-config"),
  async (req, res, next) => {
    try {
      const newPassword = req.body?.newPassword;
      const status = await setOverridePassword(typeof newPassword === "string" ? newPassword : "");
      res.json({ success: true, ...status });
    } catch (error) {
      if (error instanceof OverrideValidationError) {
        res.status(400).json({ error: error.message });
        return;
      }
      next(error);
    }
  },
);

router.delete(
  "/staff/override-password",
  requireOwner(),
  sensitiveRateLimitMiddleware("override-config"),
  async (_req, res, next) => {
    try {
      const status = await clearOverridePassword();
      res.json({ success: true, ...status });
    } catch (error) {
      next(error);
    }
  },
);

router.get("/staff/guest-order-limits", requireOwner(), async (_req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const limits = await getGuestOrderLimits();
    res.json(limits);
  } catch (error) {
    next(error);
  }
});

router.put(
  "/staff/guest-order-limits",
  requireOwner(),
  sensitiveRateLimitMiddleware("guest-limits-config"),
  async (req, res, next) => {
    try {
      const maxOrdersPerHourPerIp = req.body?.maxOrdersPerHourPerIp;
      const updated = await setGuestOrderHourlyLimit(maxOrdersPerHourPerIp);
      res.json({ success: true, ...updated });
    } catch (error) {
      if (error instanceof ShopSettingValidationError) {
        res.status(400).json({ error: error.message });
        return;
      }
      next(error);
    }
  },
);

/* ========================================================================== */
/* CATEGORIES ENDPOINTS                                                       */
/* ========================================================================== */

router.get("/categories", async (req, res, next) => {
  try {
    const hasStaffCreds = Boolean(
      req.cookies?.staff_session ||
        req.headers["x-staff-session"] ||
        req.headers.authorization ||
        (req as any).auth?.userId,
    );
    const authUser = hasStaffCreds ? await getAuthenticatedUser(req) : null;
    const isAuthenticatedStaffViewer = Boolean(authUser && hasStaffAccess(authUser));
    const hasShiftForViewer =
      isAuthenticatedStaffViewer && authUser
        ? isOwner(authUser) || Boolean(await getActiveShiftRecord(String(authUser.id)))
        : false;
    const isStaffViewer = isAuthenticatedStaffViewer && hasShiftForViewer;

    await ensureSeedCategories();

    if (process.env.DATABASE_URL) {
      try {
        const activeReservations = await getActiveReservations();
        const rows = await db
          .select()
          .from(categoriesTable)
          .where(eq(categoriesTable.isActive, true))
          .orderBy(asc(categoriesTable.id));

        if (!hasStaffCreds) {
          res.setHeader("Cache-Control", "public, s-maxage=10, stale-while-revalidate=30");
        }
        const mapped = rows.map((row) => toCategory(row, activeReservations.get(row.id)));
        res.json(isStaffViewer ? mapped : mapped.map(toPublicCategory));
        return;
      } catch (err) {
        console.error("List categories DB error:", err);
        if (!isMemoryFallbackAllowed()) {
          sendDbUnavailable(res);
          return;
        }
      }
    }

    const activeReservations = await getActiveReservations();
    if (!hasStaffCreds) {
      res.setHeader("Cache-Control", "public, s-maxage=10, stale-while-revalidate=30");
    }
    const fallbackMapped = fallbackCategories
      .filter((c) => c.isActive)
      .map((c) => {
        if (c.unit === "amount") {
          return {
            ...c,
            reservedStock: 0,
            reservedHalfKiloStock: 0,
            reservedQuarterKiloStock: 0,
            availableStock: c.stockQuantity > 0 ? 1 : 0,
            availableHalfKiloStock: 0,
            availableQuarterKiloStock: 0,
          };
        }
        const resMap = activeReservations.get(c.id);
        const reservedStock = resMap?.regular ?? 0;
        const reservedHalfKiloStock = resMap?.halfKilo ?? 0;
        const reservedQuarterKiloStock = resMap?.quarterKilo ?? 0;
        return {
          ...c,
          reservedStock,
          reservedHalfKiloStock,
          reservedQuarterKiloStock,
          availableStock: Math.max(0, Number((c.stockQuantity - reservedStock).toFixed(2))),
          availableHalfKiloStock: Math.max(0, Number((c.halfKiloStock - reservedHalfKiloStock).toFixed(2))),
          availableQuarterKiloStock: Math.max(
            0,
            Number(((c.quarterKiloStock ?? 0) - reservedQuarterKiloStock).toFixed(2)),
          ),
        };
      });
    res.json(isStaffViewer ? fallbackMapped : fallbackMapped.map(toPublicCategory));
  } catch (error) {
    next(error);
  }
});

// SEC-10: Restrict category mutations to inventory permission + active shift
router.post("/categories", ...requireOperationalPermission("inventory"), async (req, res, next) => {
  try {
    const parsedCat = HardenedCreateCategoryBody.safeParse(req.body);
    if (!parsedCat.success) {
      res.status(400).json({ error: parsedCat.error.issues[0]?.message || "بيانات الصنف غير صالحة" });
      return;
    }
    const input = parsedCat.data;
    const imageUrl = input.imageUrl ? input.imageUrl : getDefaultSweetImage(input.name);

    if (process.env.DATABASE_URL) {
      try {
        const [created] = await db
          .insert(categoriesTable)
          .values({
            name: input.name,
            unit: input.unit,
            pricePerUnit: String(input.pricePerUnit),
            stockQuantity: String(input.stockQuantity),
            lowStockThreshold: String(input.lowStockThreshold ?? 5),
            halfKiloPrice: input.halfKiloPrice !== undefined && input.halfKiloPrice !== null ? String(input.halfKiloPrice) : null,
            halfKiloStock: String(input.halfKiloStock ?? 0),
            halfKiloThreshold: String(input.halfKiloThreshold ?? 5),
            quarterKiloEnabled: input.unit === "kilo" ? Boolean(input.quarterKiloEnabled) : false,
            quarterKiloPrice:
              input.quarterKiloPrice !== undefined && input.quarterKiloPrice !== null
                ? String(input.quarterKiloPrice)
                : null,
            quarterKiloStock: String(input.quarterKiloStock ?? 0),
            quarterKiloThreshold: String(input.quarterKiloThreshold ?? 5),
            imageUrl,
            isActive: true,
          })
          .returning();

        res.status(201).json(toCategory(created));
        return;
      } catch (err) {
        console.error("Create category DB error:", err);
        if (!isMemoryFallbackAllowed()) {
          sendDbUnavailable(res);
          return;
        }
      }
    }

    const newId = fallbackCategories.length > 0 ? Math.max(...fallbackCategories.map((c) => c.id)) + 1 : 1;
    const newCat: FallbackCategory = {
      id: newId,
      name: input.name,
      unit: input.unit,
      pricePerUnit: input.pricePerUnit,
      stockQuantity: input.stockQuantity,
      lowStockThreshold: input.lowStockThreshold ?? 5,
      halfKiloPrice: input.halfKiloPrice ?? null,
      halfKiloStock: input.halfKiloStock ?? 0,
      halfKiloThreshold: input.halfKiloThreshold ?? 5,
      quarterKiloEnabled: input.unit === "kilo" ? Boolean(input.quarterKiloEnabled) : false,
      quarterKiloPrice: input.quarterKiloPrice ?? null,
      quarterKiloStock: input.quarterKiloStock ?? 0,
      quarterKiloThreshold: input.quarterKiloThreshold ?? 5,
      imageUrl,
      isActive: true,
      availableStock: input.unit === "amount" ? (input.stockQuantity > 0 ? 1 : 0) : input.stockQuantity,
      reservedStock: 0,
      availableHalfKiloStock: input.halfKiloStock ?? 0,
      reservedHalfKiloStock: 0,
      availableQuarterKiloStock: input.quarterKiloStock ?? 0,
      reservedQuarterKiloStock: 0,
    };
    fallbackCategories.push(newCat);
    res.status(201).json(newCat);
  } catch (error) {
    next(error);
  }
});

router.patch("/categories/:categoryId", ...requireOperationalPermission("inventory"), async (req, res, next) => {
  try {
    const categoryId = parseInt(String(req.params.categoryId), 10);
    if (!Number.isInteger(categoryId) || categoryId <= 0) {
      res.status(400).json({ error: "معرف الصنف غير صالح" });
      return;
    }
    const parsedPatch = HardenedUpdateCategoryBody.safeParse(req.body);
    if (!parsedPatch.success) {
      res.status(400).json({ error: parsedPatch.error.issues[0]?.message || "بيانات تحديث الصنف غير صالحة" });
      return;
    }
    const input = parsedPatch.data;

    const updateData: Record<string, any> = {};
    if (input.name !== undefined) updateData.name = input.name;
    if (input.unit !== undefined) updateData.unit = input.unit;
    if (input.pricePerUnit !== undefined) updateData.pricePerUnit = String(input.pricePerUnit);
    if (input.stockDelta !== undefined) {
      updateData.stockQuantity = sql`GREATEST(0, COALESCE(${categoriesTable.stockQuantity}::numeric, 0) + ${input.stockDelta})::numeric(10,2)`;
    } else if (input.stockQuantity !== undefined) {
      updateData.stockQuantity = String(input.stockQuantity);
    }
    if (input.lowStockThreshold !== undefined) updateData.lowStockThreshold = String(input.lowStockThreshold);
    if (input.halfKiloPrice !== undefined) updateData.halfKiloPrice = input.halfKiloPrice !== null ? String(input.halfKiloPrice) : null;
    if (input.halfKiloStockDelta !== undefined) {
      updateData.halfKiloStock = sql`GREATEST(0, COALESCE(${categoriesTable.halfKiloStock}::numeric, 0) + ${input.halfKiloStockDelta})::numeric(10,2)`;
    } else if (input.halfKiloStock !== undefined) {
      updateData.halfKiloStock = String(input.halfKiloStock);
    }
    if (input.halfKiloThreshold !== undefined) updateData.halfKiloThreshold = String(input.halfKiloThreshold);
    if (input.quarterKiloEnabled !== undefined) {
      updateData.quarterKiloEnabled = input.unit !== undefined && input.unit !== "kilo" ? false : Boolean(input.quarterKiloEnabled);
    } else if (input.unit !== undefined && input.unit !== "kilo") {
      updateData.quarterKiloEnabled = false;
    }
    if (input.quarterKiloPrice !== undefined) {
      updateData.quarterKiloPrice = input.quarterKiloPrice !== null ? String(input.quarterKiloPrice) : null;
    }
    if (input.quarterKiloStockDelta !== undefined) {
      updateData.quarterKiloStock = sql`GREATEST(0, COALESCE(${categoriesTable.quarterKiloStock}::numeric, 0) + ${input.quarterKiloStockDelta})::numeric(10,2)`;
    } else if (input.quarterKiloStock !== undefined) {
      updateData.quarterKiloStock = String(input.quarterKiloStock);
    }
    if (input.quarterKiloThreshold !== undefined) {
      updateData.quarterKiloThreshold = String(input.quarterKiloThreshold);
    }
    if (input.imageUrl !== undefined) updateData.imageUrl = input.imageUrl ? input.imageUrl : null;
    if (input.isActive !== undefined) updateData.isActive = input.isActive;

    if (Object.keys(updateData).length === 0) {
      res.status(400).json({ error: "لا توجد حقول صالحة للتحديث" });
      return;
    }

    if (process.env.DATABASE_URL) {
      try {
        const [updated] = await db
          .update(categoriesTable)
          .set(updateData)
          .where(eq(categoriesTable.id, categoryId))
          .returning();

        if (!updated) {
          res.status(404).json({ error: "الصنف غير موجود" });
          return;
        }
        const activeReservations = await getActiveReservations(undefined, [categoryId]);
        res.json(toCategory(updated, activeReservations.get(updated.id)));
        return;
      } catch (err) {
        console.error("Update category DB error:", err);
        if (!isMemoryFallbackAllowed()) {
          sendDbUnavailable(res);
          return;
        }
      }
    }

    const cat = fallbackCategories.find((c) => c.id === categoryId);
    if (!cat) {
      res.status(404).json({ error: "الصنف غير موجود" });
      return;
    }
    const { stockDelta, halfKiloStockDelta, quarterKiloStockDelta, ...directFields } = input;
    Object.assign(cat, {
      ...directFields,
      ...(directFields.imageUrl !== undefined ? { imageUrl: directFields.imageUrl || null } : {}),
    });
    if (cat.unit !== "kilo") {
      cat.quarterKiloEnabled = false;
    }
    if (stockDelta !== undefined) {
      cat.stockQuantity = Math.max(0, Number((cat.stockQuantity + stockDelta).toFixed(2)));
    }
    if (halfKiloStockDelta !== undefined) {
      cat.halfKiloStock = Math.max(0, Number(((cat.halfKiloStock ?? 0) + halfKiloStockDelta).toFixed(2)));
    }
    if (quarterKiloStockDelta !== undefined) {
      cat.quarterKiloStock = Math.max(0, Number(((cat.quarterKiloStock ?? 0) + quarterKiloStockDelta).toFixed(2)));
    }
    if (cat.unit === "amount") {
      cat.reservedStock = 0;
      cat.availableStock = cat.stockQuantity > 0 ? 1 : 0;
    } else {
      const memRes = (await getActiveReservations(undefined, [categoryId])).get(categoryId);
      cat.reservedStock = memRes?.regular ?? 0;
      cat.availableStock = Math.max(0, Number((cat.stockQuantity - cat.reservedStock).toFixed(2)));
    }
    res.json(cat);
  } catch (error) {
    next(error);
  }
});

router.delete("/categories/:categoryId", ...requireOperationalPermission("inventory"), async (req, res, next) => {
  try {
    const categoryId = parseInt(String(req.params.categoryId), 10);
    if (!Number.isInteger(categoryId) || categoryId <= 0) {
      res.status(400).json({ error: "معرف الصنف غير صالح" });
      return;
    }
    if (process.env.DATABASE_URL) {
      // Soft-delete by marking inactive to preserve order items foreign keys
      await db.update(categoriesTable).set({ isActive: false }).where(eq(categoriesTable.id, categoryId));
    } else {
      const cat = fallbackCategories.find((c) => c.id === categoryId);
      if (cat) cat.isActive = false;
    }
    res.status(204).send();
  } catch (error) {
    next(error);
  }
});

/* ========================================================================== */
/* ORDERS ENDPOINTS                                                           */
/* ========================================================================== */

// PERF-02: Paginated listOrderRecords
async function listOrderRecords(filters: {
  id?: number;
  status?: string;
  deliveryMethod?: "pickup" | "delivery";
  source?: "cashier";
  date?: string;
  search?: string;
  timeframe?: string;
  limit?: number;
  offset?: number;
  maxLimit?: number;
}) {
  const limit = Math.min(Math.max(1, filters.limit ?? 100), filters.maxLimit ?? 200);
  const offset = Math.max(0, filters.offset ?? 0);

  if (process.env.DATABASE_URL) {
    try {
      const conditions = [];
      if (filters.id !== undefined) {
        conditions.push(eq(ordersTable.id, filters.id));
      }
      if (filters.status) {
        conditions.push(eq(ordersTable.status, filters.status as any));
      }
      if (filters.deliveryMethod) {
        conditions.push(eq(ordersTable.deliveryMethod, filters.deliveryMethod));
      }
      if (filters.source === "cashier") {
        conditions.push(
          or(
            eq(ordersTable.createdBy, "admin"),
            eq(sql`btrim(${ordersTable.customerName})`, "عميل مباشر"),
            ilike(ordersTable.pickupTime, "%كاشير%"),
            sql`btrim(${ordersTable.orderNumber}) ~ '^[0-9]{3}(-[0-9]+)?$'`,
          ),
        );
      }
      if (filters.date) {
        conditions.push(eq(ordersTable.pickupDate, filters.date));
      }
      if (filters.search) {
        const clean = escapeLikePattern(filters.search.trim());
        conditions.push(
          or(
            ilike(ordersTable.customerName, `%${clean}%`),
            ilike(ordersTable.phoneNumber, `%${clean}%`),
            ilike(ordersTable.orderNumber, `%${clean}%`),
            ilike(ordersTable.deliveryAddress, `%${clean}%`),
          ),
        );
      }
      if (filters.timeframe) {
        const today = getLocalTodayString();
        if (filters.timeframe === "today") {
          conditions.push(eq(ordersTable.pickupDate, today));
        } else if (filters.timeframe === "upcoming") {
          conditions.push(sql`${ordersTable.pickupDate} > ${today}`);
        } else if (filters.timeframe === "past") {
          conditions.push(sql`${ordersTable.pickupDate} < ${today}`);
        }
      }

      const rows = await db
        .select()
        .from(ordersTable)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(ordersTable.createdAt))
        .limit(limit)
        .offset(offset);

      if (rows.length === 0) return [];

      const orderIds = rows.map((r) => r.id);
      const items = await db
        .select()
        .from(orderItemsTable)
        .leftJoin(categoriesTable, eq(orderItemsTable.categoryId, categoriesTable.id))
        .where(inArray(orderItemsTable.orderId, orderIds))
        .orderBy(asc(orderItemsTable.id));

      const itemsByOrderId = new Map<number, ReturnType<typeof toOrderItem>[]>();
      for (const { order_items: item, categories: category } of items) {
        const list = itemsByOrderId.get(item.orderId) ?? [];
        list.push(toOrderItem(item, category));
        itemsByOrderId.set(item.orderId, list);
      }

      return rows.map((order) => ({
        id: order.id,
        orderNumber: order.orderNumber,
        customerName: order.customerName,
        phoneNumber: order.phoneNumber,
        pickupDate: order.pickupDate,
        pickupTime: order.pickupTime,
        deliveryMethod: (order.deliveryMethod === "delivery" ? "delivery" : "pickup") as "pickup" | "delivery",
        deliveryAddress: order.deliveryAddress ?? null,
        status: order.status,
        notes: order.notes,
        totalPrice: numberValue(order.totalPrice),
        depositAmount: numberValue(order.depositAmount),
        remainingBalance: numberValue(order.remainingBalance),
        paymentMethod: order.paymentMethod,
        paymentStatus: order.paymentStatus,
        createdBy: order.createdBy,
        createdAt: order.createdAt.toISOString(),
        items: itemsByOrderId.get(order.id) ?? [],
      }));
    } catch (err) {
      console.error("listOrderRecords DB error:", err);
      if (!isMemoryFallbackAllowed()) {
        throw err;
      }
    }
  }

  // In-memory fallback
  return fallbackOrders
    .filter((order) => {
      if (filters.id !== undefined && order.id !== filters.id) return false;
      if (filters.status && order.status !== filters.status) return false;
      if (filters.deliveryMethod && (order.deliveryMethod || "pickup") !== filters.deliveryMethod) return false;
      if (filters.source === "cashier" && !isDirectOrderRecord(order)) return false;
      if (filters.date && order.pickupDate !== filters.date) return false;
      if (filters.search) {
        const s = filters.search.toLowerCase();
        if (
          !order.customerName.toLowerCase().includes(s) &&
          !order.phoneNumber.includes(s) &&
          !order.orderNumber.toLowerCase().includes(s) &&
          !(order.deliveryAddress || "").toLowerCase().includes(s)
        ) {
          return false;
        }
      }
      return true;
    })
    .slice(offset, offset + limit);
}

const STRICT_ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const VALID_ORDER_STATUS_SET = new Set([
  "pending",
  "accepted",
  "preparing",
  "ready",
  "delivered",
  "rejected",
]);
const VALID_ORDER_LIST_TIMEFRAMES = new Set(["all", "today", "week", "month", "upcoming", "past"]);
const VALID_ANALYTICS_TIMEFRAMES = new Set(["all", "today", "week", "month", "custom"]);

function redactOrderPiiForInventory<
  T extends {
    customerName: string;
    phoneNumber: string;
    deliveryAddress?: string | null;
    notes?: string | null;
    totalPrice: number;
    depositAmount: number;
    remainingBalance: number;
  },
>(order: T): T {
  return {
    ...order,
    customerName: "عميل",
    phoneNumber: "",
    deliveryAddress: null,
    notes: null,
    totalPrice: 0,
    depositAmount: 0,
    remainingBalance: 0,
  };
}

router.get("/orders", ...requireOperationalPermission(["orders", "inventory"]), async (req, res, next) => {
  try {
    let parsedLimit: number | undefined;
    if (req.query.limit !== undefined) {
      const n = Number(req.query.limit);
      if (!Number.isInteger(n) || n < 1) {
        res.status(400).json({ error: "قيمة limit غير صالحة" });
        return;
      }
      parsedLimit = Math.min(n, 200);
    }
    let parsedOffset: number | undefined;
    if (req.query.offset !== undefined) {
      const n = Number(req.query.offset);
      if (!Number.isInteger(n) || n < 0) {
        res.status(400).json({ error: "قيمة offset غير صالحة" });
        return;
      }
      parsedOffset = n;
    }
    const rawStatus = typeof req.query.status === "string" && req.query.status.trim()
      ? req.query.status.trim()
      : undefined;
    if (rawStatus !== undefined && !VALID_ORDER_STATUS_SET.has(rawStatus)) {
      res.status(400).json({ error: "حالة الطلب غير صالحة" });
      return;
    }
    const rawDate = typeof req.query.date === "string" ? sanitizeTextInput(req.query.date, 32) : undefined;
    if (rawDate && !STRICT_ISO_DATE_REGEX.test(rawDate)) {
      res.status(400).json({ error: "صيغة التاريخ غير صالحة" });
      return;
    }
    const rawTimeframe = typeof req.query.timeframe === "string" && req.query.timeframe.trim()
      ? req.query.timeframe.trim()
      : undefined;
    if (rawTimeframe !== undefined && !VALID_ORDER_LIST_TIMEFRAMES.has(rawTimeframe)) {
      res.status(400).json({ error: "نطاق الموعد غير صالح" });
      return;
    }
    const rawSearch = typeof req.query.search === "string" ? sanitizeTextInput(req.query.search, 100) : undefined;
    const rawDeliveryMethod =
      req.query.deliveryMethod === "delivery" || req.query.deliveryMethod === "pickup"
        ? req.query.deliveryMethod
        : undefined;
    const rawSource = req.query.source === "cashier" ? "cashier" : undefined;

    const authUser = ((req as any).staffUser ?? (await getAuthenticatedUser(req))) as Awaited<
      ReturnType<typeof getAuthenticatedUser>
    >;
    const canViewOrdersPii = Boolean(authUser && hasPermissionForUser(authUser, "orders"));

    try {
      res.setHeader("Cache-Control", "no-store");
      const orders = await listOrderRecords({
        status: rawStatus,
        deliveryMethod: rawDeliveryMethod,
        source: rawSource,
        date: rawDate || undefined,
        search: canViewOrdersPii ? rawSearch || undefined : undefined,
        timeframe: rawTimeframe,
        limit: parsedLimit,
        offset: parsedOffset,
      });
      res.json(canViewOrdersPii ? orders : orders.map(redactOrderPiiForInventory));
    } catch {
      sendDbUnavailable(res);
    }
  } catch (error) {
    next(error);
  }
});

export interface CustomerSummary {
  phoneNumber: string;
  normalizedPhone: string;
  customerName: string;
  totalOrders: number;
  totalSpent: number;
  lastOrderDate: string;
  customerType: "direct" | "other";
  directOrdersCount: number;
  otherOrdersCount: number;
}

export function normalizeWhatsAppNumber(rawPhone: string): string {
  if (!rawPhone) return "";
  let cleaned = toAsciiDigits(rawPhone).replace(/\D/g, "");
  // Strip international 00 prefix (e.g. 002010... -> 2010...)
  if (cleaned.startsWith("00")) {
    cleaned = cleaned.slice(2);
  }
  // Standard Egyptian mobile numbers (010, 011, 012, 015)
  if (/^01[0125]\d{8}$/.test(cleaned)) {
    return `20${cleaned.slice(1)}`;
  }
  // 10-digit Egyptian mobile numbers missing leading zero (10..., 11..., 12..., 15...)
  if (/^1[0125]\d{8}$/.test(cleaned)) {
    return `20${cleaned}`;
  }
  // Egyptian numbers already prefixed with 201...
  if (/^201[0125]\d{8}$/.test(cleaned)) {
    return cleaned;
  }
  return cleaned;
}

export function isDirectOrderRecord(order: {
  createdBy?: string | null;
  customerName?: string | null;
  pickupTime?: string | null;
  orderNumber?: string | null;
}): boolean {
  const name = (order.customerName || "").trim();
  const pickup = order.pickupTime || "";
  const orderNum = (order.orderNumber || "").trim();
  return (
    order.createdBy === "admin" ||
    name === "عميل مباشر" ||
    pickup.includes("كاشير") ||
    /^\d{3}(?:-\d+)?$/.test(orderNum)
  );
}

function normalizeCustomerKeyName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ") || "عميل";
}

function aggregateCustomerOrders(
  orders: Array<{
    phoneNumber: string | null | undefined;
    customerName: string | null | undefined;
    createdBy?: string | null;
    pickupTime?: string | null;
    orderNumber?: string | null;
    totalPrice?: string | number | null;
    createdAt?: string | Date | null;
  }>,
): CustomerSummary[] {
  const map = new Map<string, CustomerSummary>();

  for (const order of orders) {
    const rawPhone = String(order.phoneNumber || "").trim();
    if (!rawPhone) continue;

    const rawName = String(order.customerName || "").trim() || "عميل";
    const normalized = normalizeWhatsAppNumber(rawPhone);
    const key = `${normalized || rawPhone}::${normalizeCustomerKeyName(rawName)}`;
    const isDirect = isDirectOrderRecord(order);
    const totalPrice = numberValue(order.totalPrice);
    const createdAtIso =
      order.createdAt instanceof Date
        ? order.createdAt.toISOString()
        : String(order.createdAt || new Date().toISOString());

    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        phoneNumber: rawPhone,
        normalizedPhone: normalized,
        customerName: rawName,
        totalOrders: 1,
        totalSpent: Number(totalPrice.toFixed(2)),
        lastOrderDate: createdAtIso,
        directOrdersCount: isDirect ? 1 : 0,
        otherOrdersCount: isDirect ? 0 : 1,
        customerType: isDirect ? "direct" : "other",
      });
    } else {
      const candidateTime = new Date(createdAtIso).getTime() || 0;
      const existingTime = new Date(existing.lastOrderDate).getTime() || 0;
      const isNewer = candidateTime > existingTime;

      existing.totalOrders += 1;
      existing.totalSpent = Number((existing.totalSpent + totalPrice).toFixed(2));
      existing.directOrdersCount += isDirect ? 1 : 0;
      existing.otherOrdersCount += isDirect ? 0 : 1;
      existing.customerType = existing.otherOrdersCount > 0 ? "other" : "direct";
      if (isNewer) {
        existing.lastOrderDate = createdAtIso;
        existing.phoneNumber = rawPhone;
        existing.customerName = rawName;
      }
    }
  }

  return Array.from(map.values()).sort(
    (a, b) => (new Date(b.lastOrderDate).getTime() || 0) - (new Date(a.lastOrderDate).getTime() || 0),
  );
}

// GET /customers - unique customer directory for WhatsApp broadcasts (including direct POS & online customers)
router.get("/customers", ...requireOperationalPermission("orders"), async (req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : 500;
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 1000) : 500;
    const rawOffset = req.query.offset !== undefined ? Number(req.query.offset) : 0;
    const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

    if (process.env.DATABASE_URL) {
      try {
        await ensureDatabaseSchema();
        const rows = await db
          .select({
            phoneNumber: ordersTable.phoneNumber,
            customerName: ordersTable.customerName,
            createdBy: ordersTable.createdBy,
            pickupTime: ordersTable.pickupTime,
            orderNumber: ordersTable.orderNumber,
            totalPrice: ordersTable.totalPrice,
            createdAt: ordersTable.createdAt,
          })
          .from(ordersTable)
          .orderBy(desc(ordersTable.createdAt))
          .limit(5000);

        res.json(aggregateCustomerOrders(rows).slice(offset, offset + limit));
        return;
      } catch (err) {
        console.error("GET /customers DB error:", err);
        if (!isMemoryFallbackAllowed()) {
          sendDbUnavailable(res);
          return;
        }
      }
    }

    // In-memory fallback
    res.json(aggregateCustomerOrders(fallbackOrders).slice(offset, offset + limit));
  } catch (error) {
    next(error);
  }
});

// POST /orders with FIN-01, INV-01, DB-05, FIN-02, FIN-03, and Bot/RateLimit hardening
router.post("/orders", async (req, res, next) => {
  try {
    const ip = extractClientIp(req);
    const hasAuthCreds = Boolean(
      req.cookies?.staff_session ||
        req.headers["x-staff-session"] ||
        req.headers.authorization ||
        (req as any).auth?.userId,
    );
    const authUser = hasAuthCreds ? await getAuthenticatedUser(req) : null;
    const isAuthenticatedStaff = Boolean(authUser && hasPermissionForUser(authUser, "orders"));

    if (isAuthenticatedStaff && authUser && !isOwner(authUser)) {
      const staffActiveShift = await getActiveShiftRecord(String(authUser.id));
      if (!staffActiveShift) {
        res.status(403).json({
          code: "SHIFT_REQUIRED",
          error: "يجب فتح وردية نشطة أولاً قبل تسجيل أي طلب.",
        });
        return;
      }
    }

    // For public guest orders, enforce distributed 5/min limit + bot protection BEFORE parsing or DB access
    if (!isAuthenticatedStaff) {
      const shouldEnforceLimit =
        !(process.env.NODE_ENV === "test" || process.env.VITEST) ||
        req.headers["x-test-enforce-ratelimit"] === "1";

      if (shouldEnforceLimit) {
        const rl = await checkDistributedRateLimit("sensitive", `orders:${ip}`);
        applyRateLimitHeaders(res, rl);
        if (!rl.success) {
          res.status(429).json({
            error: "تجاوزت الحد المسموح لإرسال الطلبات. يرجى الانتظار دقيقة واحدة.",
          });
          return;
        }

        const guestLimits = await getGuestOrderLimits();
        const hourlyRl = await checkDistributedRateLimit(
          "order_hourly",
          `orders-h:${ip}`,
          guestLimits.maxOrdersPerHourPerIp,
        );
        applyRateLimitHeaders(res, hourlyRl);
        if (!hourlyRl.success) {
          res.status(429).json({
            code: "ORDER_HOURLY_LIMIT_EXCEEDED",
            error: `تم الوصول للحد الأقصى للطلبات المسموح بها في الساعة (${guestLimits.maxOrdersPerHourPerIp}). يرجى المحاولة لاحقاً أو التواصل معنا عبر واتساب.`,
          });
          return;
        }

        const dailyRl = await checkDistributedRateLimit(
          "order_daily",
          `orders-d:${ip}`,
          guestLimits.maxOrdersPerDayPerIp,
        );
        applyRateLimitHeaders(res, dailyRl);
        if (!dailyRl.success) {
          res.status(429).json({
            code: "ORDER_DAILY_LIMIT_EXCEEDED",
            error: "تم الوصول للحد الأقصى للطلبات اليومية من نفس الشبكة. يرجى التواصل مع المحل مباشرة.",
          });
          return;
        }
      }

      const botCheck = await verifyPublicFormSubmission(req, { expectedAction: "order" });
      if (!botCheck.ok) {
        res.status(botCheck.status).json({ error: botCheck.error, code: botCheck.code });
        return;
      }

      // Fallback sliding limit safeguard for public guest submissions
      if (!checkRateLimit(orderRateLimits, ip, 30, 10 * 60 * 1000)) {
        res.status(429).json({ error: "تم إرسال عدد كبير من الطلبات. يرجى الانتظار بضع دقائق." });
        return;
      }
    }

    const parsedInput = HardenedCreateOrderBody.parse(req.body);
    const deliveryMethod: "pickup" | "delivery" =
      parsedInput.deliveryMethod === "delivery" ? "delivery" : "pickup";
    const deliveryAddress =
      deliveryMethod === "delivery"
        ? sanitizeTextInput(parsedInput.deliveryAddress ?? "", 300, { allowNewlines: true })
        : null;

    if (deliveryMethod === "delivery" && (!deliveryAddress || deliveryAddress.length < 5)) {
      res.status(400).json({
        error: "يرجى إدخال عنوان التوصيل بالتفصيل (5 أحرف على الأقل)",
      });
      return;
    }

    const normalizedPhone = toAsciiDigits(sanitizeTextInput(parsedInput.phoneNumber, 32));
    const effectiveCreatedBy =
      isAuthenticatedStaff && parsedInput.createdBy === "admin" ? "admin" : "guest";
    const isStaff = effectiveCreatedBy === "admin";

    let finalPhoneNumber = normalizedPhone;
    if (!isStaff) {
      const phoneCheck = validateEgyptianMobileNumber(normalizedPhone);
      if (!phoneCheck.valid) {
        res.status(400).json({ error: phoneCheck.error });
        return;
      }
      finalPhoneNumber = phoneCheck.normalized;
    }

    const input = {
      ...parsedInput,
      customerName: sanitizeTextInput(parsedInput.customerName, 160),
      phoneNumber: finalPhoneNumber,
      pickupTime: sanitizeTextInput(parsedInput.pickupTime, 32),
      deliveryMethod,
      deliveryAddress,
      notes:
        parsedInput.notes !== undefined
          ? sanitizeTextInput(parsedInput.notes, 500, { allowNewlines: true })
          : undefined,
    };

    const initialStatus = isStaff && (input as any).status === "delivered" ? "delivered" : "pending";
    const isDirectDelivered = initialStatus === "delivered";

    const isPosOrder =
      isStaff &&
      (isDirectDelivered ||
        (input as any).orderType === "pos" ||
        input.pickupTime?.includes("كاشير") ||
        input.customerName === "عميل مباشر");

    const deliveredByUserId =
      authUser && isStaff && isDirectDelivered ? String(authUser.id) : null;
    const deliveredAtDate = isDirectDelivered ? new Date() : null;

    if (process.env.DATABASE_URL) {
      try {
        await ensureSeedCategories();

        const createdId = await db.transaction(async (tx) => {
          const deliveredAttributionShift =
            authUser && isStaff && isDirectDelivered
              ? await getActiveShiftRecord(String(authUser.id), tx, { lock: "share" })
              : null;
          const deliveredShiftId = deliveredAttributionShift?.id ?? null;

          // Pre-fetch all categories to map IDs cleanly
          const allCategories = await tx.select().from(categoriesTable);

          // Validate catalog items (active status, unit compatibility, discrete integer qty, amount rules)
          const resolvedItems: Array<{
            categoryId: number;
            quantity: number;
            effectiveUnit: "kilo" | "half_kilo" | "quarter_kilo" | "box" | "piece" | "amount";
          }> = [];
          for (const item of input.items) {
            const matched = allCategories.find((c) => c.id === item.categoryId);
            if (!matched || !matched.isActive) {
              throw new InsufficientStockError(`الصنف غير متوفر (رقم: ${item.categoryId})`);
            }

            const effectiveUnit = (item.unit ?? matched.unit) as
              | "kilo"
              | "half_kilo"
              | "quarter_kilo"
              | "box"
              | "piece"
              | "amount";
            if (effectiveUnit !== "amount" && item.quantity > 1000) {
              throw new OrderValidationError(`الكمية المطلوبة للصنف ${matched.name} تتجاوز الحد الأقصى المسموح`);
            }
            if (effectiveUnit === "half_kilo" && matched.unit !== "kilo" && matched.unit !== "half_kilo") {
              throw new OrderValidationError(`الصنف ${matched.name} لا يدعم وحدة نصف كيلو`);
            }
            if (
              effectiveUnit === "quarter_kilo" &&
              !(matched.unit === "kilo" && matched.quarterKiloEnabled) &&
              matched.unit !== "quarter_kilo"
            ) {
              throw new OrderValidationError(`الصنف ${matched.name} لا يدعم وحدة ربع كيلو`);
            }
            if (
              effectiveUnit !== matched.unit &&
              !(effectiveUnit === "half_kilo" && matched.unit === "kilo") &&
              !(effectiveUnit === "quarter_kilo" && matched.unit === "kilo" && matched.quarterKiloEnabled)
            ) {
              throw new OrderValidationError(`وحدة القياس المحددة لا تتوافق مع الصنف ${matched.name}`);
            }
            if ((effectiveUnit === "box" || effectiveUnit === "piece") && !Number.isInteger(item.quantity)) {
              throw new OrderValidationError(`الكمية للصنف ${matched.name} يجب أن تكون عدداً صحيحاً`);
            }
            if (effectiveUnit === "amount") {
              if (numberValue(matched.stockQuantity) <= 0) {
                throw new InsufficientStockError(`عذراً، الصنف "${matched.name}" غير متاح حالياً.`);
              }
              const minAmount = Math.max(1, numberValue(matched.pricePerUnit));
              if (item.quantity < minAmount) {
                throw new OrderValidationError(`الحد الأدنى لطلب "${matched.name}" هو ${minAmount} ج.م.`);
              }
            }
            resolvedItems.push({ categoryId: item.categoryId, quantity: item.quantity, effectiveUnit });
          }

          // INV-01 & DB-05: Sort canonical category IDs ascending to prevent PostgreSQL 40P01 deadlocks
          const canonicalCatIds = Array.from(new Set(resolvedItems.map((i) => i.categoryId))).sort((a, b) => a - b);

          // Acquire row-level locks on categories in ascending order
          const lockedCategories = await tx
            .select()
            .from(categoriesTable)
            .where(inArray(categoriesTable.id, canonicalCatIds))
            .orderBy(asc(categoriesTable.id))
            .for("update");

          const categoryMap = new Map(lockedCategories.map((c) => [c.id, c]));

          // INV-05: Scope reservation check to demanded categories only
          const activeReservations = await getActiveReservations(tx, canonicalCatIds);

          const regularQtyByCat = new Map<number, number>();
          const halfKiloQtyByCat = new Map<number, number>();
          const quarterKiloQtyByCat = new Map<number, number>();

          for (const item of resolvedItems) {
            const category = categoryMap.get(item.categoryId)!;
            if (item.effectiveUnit === "amount" || category.unit === "amount") {
              continue;
            } else if (item.effectiveUnit === "half_kilo" && category.unit === "kilo") {
              halfKiloQtyByCat.set(item.categoryId, (halfKiloQtyByCat.get(item.categoryId) || 0) + item.quantity);
            } else if (item.effectiveUnit === "quarter_kilo" && category.unit === "kilo") {
              quarterKiloQtyByCat.set(
                item.categoryId,
                (quarterKiloQtyByCat.get(item.categoryId) || 0) + item.quantity,
              );
            } else {
              regularQtyByCat.set(item.categoryId, (regularQtyByCat.get(item.categoryId) || 0) + item.quantity);
            }
          }

          // Check stock capacity
          for (const catId of canonicalCatIds) {
            const category = categoryMap.get(catId)!;
            const resData = activeReservations.get(catId) || { regular: 0, halfKilo: 0, quarterKilo: 0 };
            const reqReg = regularQtyByCat.get(catId) || 0;
            const reqHalf = halfKiloQtyByCat.get(catId) || 0;
            const reqQuarter = quarterKiloQtyByCat.get(catId) || 0;

            const totalStock = numberValue(category.stockQuantity);
            const totalHalfStock = numberValue(category.halfKiloStock);
            const totalQuarterStock = numberValue(category.quarterKiloStock);

            if (reqReg > 0 && reqReg + resData.regular > totalStock) {
              const avail = Math.max(0, totalStock - resData.regular);
              throw new InsufficientStockError(
                `عذراً، الكمية المتبقية من "${category.name}" هي ${avail} فقط. يرجى تعديل الكمية.`,
              );
            }

            if (reqHalf > 0 && reqHalf + resData.halfKilo > totalHalfStock) {
              const availHalf = Math.max(0, totalHalfStock - resData.halfKilo);
              throw new InsufficientStockError(
                `عذراً، الكمية المتبقية من نصف كيلو "${category.name}" هي ${availHalf} فقط.`,
              );
            }

            if (reqQuarter > 0 && reqQuarter + resData.quarterKilo > totalQuarterStock) {
              const availQuarter = Math.max(0, totalQuarterStock - resData.quarterKilo);
              throw new InsufficientStockError(
                `عذراً، الكمية المتبقية من ربع كيلو "${category.name}" هي ${availQuarter} فقط.`,
              );
            }
          }

          // Calculate pricing with FIN-03 exact 2-decimal precision
          const preparedItems = resolvedItems.map((item) => {
            const category = categoryMap.get(item.categoryId)!;
            const itemUnit = item.effectiveUnit;
            let unitPrice = numberValue(category.pricePerUnit);
            if (itemUnit === "amount") {
              unitPrice = 1;
            } else if (itemUnit === "half_kilo" && category.unit === "kilo") {
              unitPrice =
                category.halfKiloPrice !== null && category.halfKiloPrice !== undefined && Number(category.halfKiloPrice) > 0
                  ? numberValue(category.halfKiloPrice)
                  : Number((numberValue(category.pricePerUnit) / 2).toFixed(2));
            } else if (itemUnit === "quarter_kilo" && category.unit === "kilo") {
              unitPrice =
                category.quarterKiloPrice !== null &&
                category.quarterKiloPrice !== undefined &&
                Number(category.quarterKiloPrice) > 0
                  ? numberValue(category.quarterKiloPrice)
                  : Number((numberValue(category.pricePerUnit) / 4).toFixed(2));
            }
            const subtotal = Number((item.quantity * unitPrice).toFixed(2));
            return {
              categoryId: item.categoryId,
              quantity: item.quantity,
              unit: itemUnit,
              unitPrice,
              categoryName: category.name,
              subtotal,
            };
          });

          const totalPrice = Number(preparedItems.reduce((sum, item) => sum + item.subtotal, 0).toFixed(2));

          // FIN-01: Neutralize guest payment and deposit tampering
          const { depositAmount, remainingBalance, paymentStatus } = resolveOrderPaymentFields({
            totalPrice,
            isStaff,
            isDirectDelivered,
            rawDepositAmount: (input as any).depositAmount,
            rawPaymentStatus: (input as any).paymentStatus,
          });
          const paymentMethod = isStaff ? ((input as any).paymentMethod || "cash") : "cash";

          let created: { id: number } | undefined;
          for (let attempt = 0; attempt < 3; attempt++) {
            const orderNumber = isPosOrder
              ? await generateNextPosOrderNumber(tx)
              : await generateUniqueOrderNumber(tx);
            try {
              const [inserted] = await tx
                .insert(ordersTable)
                .values({
                  orderNumber,
                  customerName: input.customerName,
                  phoneNumber: input.phoneNumber,
                  pickupDate: toDateString(input.pickupDate),
                  pickupTime: input.pickupTime,
                  deliveryMethod: input.deliveryMethod,
                  deliveryAddress: input.deliveryAddress,
                  status: initialStatus,
                  notes: input.notes || null,
                  totalPrice: totalPrice.toFixed(2),
                  depositAmount: depositAmount.toFixed(2),
                  remainingBalance: remainingBalance.toFixed(2),
                  paymentMethod,
                  paymentStatus,
                  createdBy: effectiveCreatedBy,
                  deliveredByUserId,
                  deliveredAt: deliveredAtDate,
                  shiftId: deliveredShiftId,
                })
                .returning({ id: ordersTable.id });
              created = inserted;
              break;
            } catch (insertErr: any) {
              if (insertErr?.code === "23505" && attempt < 2) {
                continue;
              }
              throw insertErr;
            }
          }
          if (!created) {
            throw new Error("Failed to generate unique order number");
          }

          // DB-02: Save historical snapshots of categoryName and unitPrice
          await tx.insert(orderItemsTable).values(
            preparedItems.map((item) => ({
              orderId: created.id,
              categoryId: item.categoryId,
              categoryNameSnapshot: item.categoryName,
              unitPriceSnapshot: item.unitPrice.toFixed(2),
              unit: item.unit,
              quantity: String(item.quantity),
              subtotal: item.subtotal.toFixed(2),
            })),
          );

          // If direct delivered at creation, decrement physical inventory safely
          if (isDirectDelivered) {
            for (const item of preparedItems) {
              const cat = categoryMap.get(item.categoryId);
              if (item.unit === "amount" || cat?.unit === "amount") {
                continue;
              }
              if (item.unit === "half_kilo" && cat?.unit !== "half_kilo") {
                await tx
                  .update(categoriesTable)
                  .set({
                    halfKiloStock: sql`(${categoriesTable.halfKiloStock}::numeric - ${item.quantity})::numeric(10,2)`,
                  })
                  .where(eq(categoriesTable.id, item.categoryId));
              } else if (item.unit === "quarter_kilo" && cat?.unit !== "quarter_kilo") {
                await tx
                  .update(categoriesTable)
                  .set({
                    quarterKiloStock: sql`(${categoriesTable.quarterKiloStock}::numeric - ${item.quantity})::numeric(10,2)`,
                  })
                  .where(eq(categoriesTable.id, item.categoryId));
              } else {
                await tx
                  .update(categoriesTable)
                  .set({
                    stockQuantity: sql`(${categoriesTable.stockQuantity}::numeric - ${item.quantity})::numeric(10,2)`,
                  })
                  .where(eq(categoriesTable.id, item.categoryId));
              }
            }
          }

          return created.id;
        });

        const createdOrder = (await listOrderRecords({ id: createdId, limit: 1 }))[0];
        if (createdOrder) {
          res.status(201).json(createdOrder);
          return;
        }
      } catch (err: any) {
        if (err instanceof InsufficientStockError || err instanceof OrderValidationError) {
          res.status(409).json({ error: err.message });
          return;
        }
        console.error("Create order DB error:", err);
        if (!isMemoryFallbackAllowed()) {
          sendDbUnavailable(res);
          return;
        }
      }
    }

    // In-Memory Fallback Order Creation (tests / local memory-only dev)
    for (const item of input.items) {
      const cat = fallbackCategories.find((c) => c.id === item.categoryId);
      if (!cat || !cat.isActive) {
        res.status(409).json({ error: `الصنف غير متوفر (رقم: ${item.categoryId})` });
        return;
      }
      const effectiveUnit = item.unit || cat.unit;
      if (effectiveUnit !== "amount" && item.quantity > 1000) {
        res.status(409).json({ error: `الكمية المطلوبة للصنف ${cat.name} تتجاوز الحد الأقصى المسموح` });
        return;
      }
      if (effectiveUnit === "half_kilo" && cat.unit !== "kilo" && cat.unit !== "half_kilo") {
        res.status(409).json({ error: `الصنف ${cat.name} لا يدعم وحدة نصف كيلو` });
        return;
      }
      if (
        effectiveUnit === "quarter_kilo" &&
        !(cat.unit === "kilo" && cat.quarterKiloEnabled) &&
        cat.unit !== "quarter_kilo"
      ) {
        res.status(409).json({ error: `الصنف ${cat.name} لا يدعم وحدة ربع كيلو` });
        return;
      }
      if (
        effectiveUnit !== cat.unit &&
        !(effectiveUnit === "half_kilo" && cat.unit === "kilo") &&
        !(effectiveUnit === "quarter_kilo" && cat.unit === "kilo" && cat.quarterKiloEnabled)
      ) {
        res.status(409).json({ error: `وحدة القياس المحددة لا تتوافق مع الصنف ${cat.name}` });
        return;
      }
      if ((effectiveUnit === "box" || effectiveUnit === "piece") && !Number.isInteger(item.quantity)) {
        res.status(409).json({ error: `الكمية للصنف ${cat.name} يجب أن تكون عدداً صحيحاً` });
        return;
      }
      if (effectiveUnit === "amount") {
        if (cat.stockQuantity <= 0) {
          res.status(409).json({ error: `عذراً، الصنف "${cat.name}" غير متاح حالياً.` });
          return;
        }
        const minAmount = Math.max(1, cat.pricePerUnit);
        if (item.quantity < minAmount) {
          res.status(409).json({ error: `الحد الأدنى لطلب "${cat.name}" هو ${minAmount} ج.م.` });
          return;
        }
      }
    }

    const memReservations = await getActiveReservations();
    const memRegByCat = new Map<number, number>();
    const memHalfByCat = new Map<number, number>();
    const memQuarterByCat = new Map<number, number>();
    for (const item of input.items) {
      const cat = fallbackCategories.find((c) => c.id === item.categoryId)!;
      const effectiveUnit = item.unit || cat.unit;
      if (effectiveUnit === "amount" || cat.unit === "amount") {
        continue;
      } else if (effectiveUnit === "half_kilo" && cat.unit === "kilo") {
        memHalfByCat.set(item.categoryId, (memHalfByCat.get(item.categoryId) || 0) + item.quantity);
      } else if (effectiveUnit === "quarter_kilo" && cat.unit === "kilo") {
        memQuarterByCat.set(item.categoryId, (memQuarterByCat.get(item.categoryId) || 0) + item.quantity);
      } else {
        memRegByCat.set(item.categoryId, (memRegByCat.get(item.categoryId) || 0) + item.quantity);
      }
    }
    for (const catId of new Set(input.items.map((i) => i.categoryId))) {
      const cat = fallbackCategories.find((c) => c.id === catId)!;
      const resData = memReservations.get(catId) || { regular: 0, halfKilo: 0, quarterKilo: 0 };
      const reqReg = memRegByCat.get(catId) || 0;
      const reqHalf = memHalfByCat.get(catId) || 0;
      const reqQuarter = memQuarterByCat.get(catId) || 0;
      if (reqReg > 0 && reqReg + resData.regular > cat.stockQuantity) {
        const avail = Math.max(0, cat.stockQuantity - resData.regular);
        res.status(409).json({
          error: `عذراً، الكمية المتبقية من "${cat.name}" هي ${avail} فقط. يرجى تعديل الكمية.`,
        });
        return;
      }
      if (reqHalf > 0 && reqHalf + resData.halfKilo > cat.halfKiloStock) {
        const availHalf = Math.max(0, cat.halfKiloStock - resData.halfKilo);
        res.status(409).json({
          error: `عذراً، الكمية المتبقية من نصف كيلو "${cat.name}" هي ${availHalf} فقط.`,
        });
        return;
      }
      if (reqQuarter > 0 && reqQuarter + resData.quarterKilo > cat.quarterKiloStock) {
        const availQuarter = Math.max(0, cat.quarterKiloStock - resData.quarterKilo);
        res.status(409).json({
          error: `عذراً، الكمية المتبقية من ربع كيلو "${cat.name}" هي ${availQuarter} فقط.`,
        });
        return;
      }
    }

    const memoryItems: FallbackOrderItem[] = input.items.map((item, idx) => {
      const cat = fallbackCategories.find((c) => c.id === item.categoryId)!;
      const itemUnit = item.unit || cat.unit;
      let price = cat.pricePerUnit;
      if (itemUnit === "amount") {
        price = 1;
      } else if (itemUnit === "half_kilo" && cat.unit === "kilo") {
        price = cat.halfKiloPrice || Number((price / 2).toFixed(2));
      } else if (itemUnit === "quarter_kilo" && cat.unit === "kilo") {
        price =
          cat.quarterKiloPrice && cat.quarterKiloPrice > 0
            ? cat.quarterKiloPrice
            : Number((price / 4).toFixed(2));
      }
      return {
        id: idx + 1,
        categoryId: item.categoryId,
        categoryName: cat.name,
        unit: itemUnit,
        quantity: item.quantity,
        subtotal: Number((item.quantity * price).toFixed(2)),
      };
    });

    const memTotalPrice = Number(memoryItems.reduce((sum, item) => sum + item.subtotal, 0).toFixed(2));
    const memPayment = resolveOrderPaymentFields({
      totalPrice: memTotalPrice,
      isStaff,
      isDirectDelivered,
      rawDepositAmount: (input as any).depositAmount,
      rawPaymentStatus: (input as any).paymentStatus,
    });
    const memDeposit = memPayment.depositAmount;
    const memRemaining = memPayment.remainingBalance;
    const memMethod = isStaff ? ((input as any).paymentMethod || "cash") : "cash";
    const memStatus = memPayment.paymentStatus;
    const deliveredAttributionShift =
      authUser && isStaff && isDirectDelivered
        ? await getActiveShiftRecord(String(authUser.id))
        : null;
    const deliveredShiftId = deliveredAttributionShift?.id ?? null;

    const fallbackOrderNumber = isPosOrder
      ? await generateNextPosOrderNumber(undefined, fallbackOrders)
      : await generateUniqueOrderNumber(undefined, fallbackOrders);

    const newOrder: FallbackOrder = {
      id: ++nextFallbackOrderId,
      orderNumber: fallbackOrderNumber,
      customerName: input.customerName,
      phoneNumber: input.phoneNumber,
      pickupDate: toDateString(input.pickupDate),
      pickupTime: input.pickupTime,
      deliveryMethod: input.deliveryMethod,
      deliveryAddress: input.deliveryAddress,
      status: initialStatus,
      notes: input.notes,
      totalPrice: memTotalPrice,
      depositAmount: memDeposit,
      remainingBalance: memRemaining,
      paymentMethod: memMethod,
      paymentStatus: memStatus,
      createdBy: effectiveCreatedBy,
      deliveredByUserId,
      deliveredAt: deliveredAtDate ? deliveredAtDate.toISOString() : null,
      shiftId: deliveredShiftId,
      createdAt: new Date().toISOString(),
      items: memoryItems,
    };

    fallbackOrders.unshift(newOrder);
    res.status(201).json(newOrder);
  } catch (error) {
    next(error);
  }
});

// IDOR-01, IDOR-02, IDOR-03: Hardened Track Order
router.get("/orders/track", sensitiveRateLimitMiddleware("track"), async (req, res, next) => {
  try {
    const ip = getClientIp(req);
    // IDOR-03: Sliding window rate limit (20 req / 10 min)
    if (!checkRateLimit(trackRateLimits, ip, 20, 10 * 60 * 1000)) {
      res.status(429).json({ error: "تم تجاوز حد محاولات تتبع الطلب. يرجى المحاولة بعد بضع دقائق." });
      return;
    }

    const query = TrackOrderQueryParams.parse(req.query);
    const rawOrderNum = query.orderNumber ? sanitizeTextInput(query.orderNumber, 32).replace(/^#+/, "") : "";
    const orderNum = rawOrderNum ? toAsciiDigits(rawOrderNum).trim() : "";
    const rawPhone = query.phone ? toAsciiDigits(sanitizeTextInput(query.phone, 32)) : "";
    const cleanPhone = rawPhone.replace(/\D/g, "");

    // Allow tracking by orderNumber OR phone (requires at least 10 digits for phone)
    if (!orderNum && !rawPhone) {
      res.status(400).json({
        error: "يجب إدخال رقم الطلب أو رقم الهاتف لتتبع طلبك",
      });
      return;
    }

    if (orderNum && !/^[A-Za-z0-9-]{3,32}$/.test(orderNum)) {
      res.status(400).json({
        error: "رقم الطلب غير صالح (يسمح بالأحرف والأرقام والشرطة فقط)",
      });
      return;
    }

    if (rawPhone && cleanPhone.length < 10) {
      res.status(400).json({
        error: "رقم الهاتف غير صالح للبحث (يجب أن يتكون من 10 أرقام على الأقل)",
      });
      return;
    }

    if (process.env.DATABASE_URL) {
      try {
        const conditions = [];
        if (orderNum) {
          const safeOrderPrefix = escapeLikePattern(orderNum);
          conditions.push(
            or(
              sql`LOWER(${ordersTable.orderNumber}) = LOWER(${orderNum})`,
              ilike(ordersTable.orderNumber, `${safeOrderPrefix}-%`),
            ),
          );
        }
        if (cleanPhone.length >= 10) {
          conditions.push(
            or(
              eq(ordersTable.phoneNumber, rawPhone),
              sql`REGEXP_REPLACE(${ordersTable.phoneNumber}, '[^0-9]', '', 'g') = ${cleanPhone}`,
            ),
          );
        }

        const matchingOrders = await db
          .select()
          .from(ordersTable)
          .where(conditions.length > 1 ? and(...conditions) : conditions[0])
          .orderBy(desc(ordersTable.createdAt))
          .limit(10);

        if (matchingOrders.length > 0) {
          const orderIds = matchingOrders.map((o) => o.id);
          const items = await db
            .select()
            .from(orderItemsTable)
            .leftJoin(categoriesTable, eq(orderItemsTable.categoryId, categoriesTable.id))
            .where(inArray(orderItemsTable.orderId, orderIds))
            .orderBy(asc(orderItemsTable.id));

          const itemsByOrderId = new Map<number, ReturnType<typeof toOrderItem>[]>();
          for (const { order_items: it, categories: cat } of items) {
            const list = itemsByOrderId.get(it.orderId) ?? [];
            list.push(toOrderItem(it, cat));
            itemsByOrderId.set(it.orderId, list);
          }

          // IDOR-02: Mask customer PII and omit raw delivery addresses & internal notes
          res.json(
            matchingOrders.map((order) => ({
              id: order.id,
              orderNumber: order.orderNumber,
              customerName: maskCustomerName(order.customerName),
              phoneNumber: maskPhoneNumber(order.phoneNumber),
              pickupDate: order.pickupDate,
              pickupTime: order.pickupTime,
              deliveryMethod: (order.deliveryMethod === "delivery" ? "delivery" : "pickup") as "pickup" | "delivery",
              deliveryAddress: null,
              status: order.status,
              notes: "",
              totalPrice: numberValue(order.totalPrice),
              depositAmount: numberValue(order.depositAmount),
              remainingBalance: numberValue(order.remainingBalance),
              paymentMethod: order.paymentMethod,
              paymentStatus: order.paymentStatus,
              createdBy: order.createdBy,
              createdAt: order.createdAt.toISOString(),
              items: itemsByOrderId.get(order.id) || [],
            })),
          );
          return;
        }

        res.json([]);
        return;
      } catch (err) {
        console.error("GET /orders/track DB error:", err);
        if (!isMemoryFallbackAllowed()) {
          sendDbUnavailable(res);
          return;
        }
      }
    }

    // In-memory fallback
    const matched = fallbackOrders
      .filter((o) => {
        const orderMatch =
          !orderNum ||
          o.orderNumber.toLowerCase() === orderNum.toLowerCase() ||
          o.orderNumber.toLowerCase().startsWith(`${orderNum.toLowerCase()}-`);
        const storedDigits = toAsciiDigits(o.phoneNumber).replace(/\D/g, "");
        const phoneMatch =
          !rawPhone ||
          (cleanPhone.length >= 10 && (o.phoneNumber === rawPhone || storedDigits === cleanPhone));
        return orderMatch && phoneMatch;
      })
      .slice(0, 10);

    res.json(
      matched.map((order) => ({
        id: order.id,
        orderNumber: order.orderNumber,
        customerName: maskCustomerName(order.customerName),
        phoneNumber: maskPhoneNumber(order.phoneNumber),
        pickupDate: order.pickupDate,
        pickupTime: order.pickupTime,
        deliveryMethod: (order.deliveryMethod === "delivery" ? "delivery" : "pickup") as "pickup" | "delivery",
        deliveryAddress: null,
        status: order.status,
        notes: "",
        totalPrice: order.totalPrice,
        depositAmount: order.depositAmount,
        remainingBalance: order.remainingBalance,
        paymentMethod: order.paymentMethod,
        paymentStatus: order.paymentStatus,
        createdBy: order.createdBy,
        createdAt: order.createdAt,
        items: order.items,
      })),
    );
  } catch (error) {
    next(error);
  }
});

// INJ-02 & PERF: Hardened CSV Export using SQL Cairo day boundaries without joining order_items
router.get("/orders/export", ...requireOperationalPermission("orders"), async (req, res, next) => {
  try {
    const { range } = ExportOrdersQueryParams.parse(req.query);
    const todayCairo = getLocalTodayString();
    const startCairoDate = (() => {
      if (range === "day") return todayCairo;
      const [y, m, d] = todayCairo.split("-").map(Number);
      const dt = new Date(Date.UTC(y, m - 1, d - 6, 12, 0, 0));
      return toDateString(dt);
    })();

    let filtered: Array<{
      orderNumber: string;
      customerName: string;
      phoneNumber: string;
      deliveryMethod: string;
      deliveryAddress?: string | null;
      pickupDate: string;
      pickupTime: string;
      status: string;
      totalPrice: number | string;
      depositAmount: number | string;
      remainingBalance: number | string;
      paymentMethod: string;
      paymentStatus: string;
    }> = [];

    if (process.env.DATABASE_URL) {
      try {
        filtered = await db
          .select({
            orderNumber: ordersTable.orderNumber,
            customerName: ordersTable.customerName,
            phoneNumber: ordersTable.phoneNumber,
            deliveryMethod: ordersTable.deliveryMethod,
            deliveryAddress: ordersTable.deliveryAddress,
            pickupDate: ordersTable.pickupDate,
            pickupTime: ordersTable.pickupTime,
            status: ordersTable.status,
            totalPrice: ordersTable.totalPrice,
            depositAmount: ordersTable.depositAmount,
            remainingBalance: ordersTable.remainingBalance,
            paymentMethod: ordersTable.paymentMethod,
            paymentStatus: ordersTable.paymentStatus,
          })
          .from(ordersTable)
          .where(sql`(${ordersTable.createdAt} AT TIME ZONE 'Africa/Cairo')::date >= ${startCairoDate}::date`)
          .orderBy(desc(ordersTable.createdAt))
          .limit(5000);
      } catch (err) {
        console.error("GET /orders/export DB error:", err);
        if (!isMemoryFallbackAllowed()) {
          sendDbUnavailable(res);
          return;
        }
        filtered = fallbackOrders.filter((order) => toDateString(order.createdAt) >= startCairoDate).slice(0, 5000);
      }
    } else {
      filtered = fallbackOrders.filter((order) => toDateString(order.createdAt) >= startCairoDate).slice(0, 5000);
    }

    const lines = [
      ["رقم الطلب", "الاسم", "الموبايل", "طريقة الاستلام", "عنوان التوصيل", "الموعد", "الحالة", "الإجمالي", "العربون", "المتبقي", "طريقة الدفع", "حالة الدفع"].join(","),
      ...filtered.map((order) =>
        [
          sanitizeCsvCell(order.orderNumber),
          sanitizeCsvCell(order.customerName),
          sanitizeCsvCell(order.phoneNumber),
          sanitizeCsvCell(order.deliveryMethod === "delivery" ? "توصيل للمنزل" : "استلام من المحل"),
          sanitizeCsvCell(order.deliveryMethod === "delivery" ? order.deliveryAddress || "" : ""),
          sanitizeCsvCell(`${order.pickupDate} ${order.pickupTime}`),
          sanitizeCsvCell(order.status),
          sanitizeCsvCell(order.totalPrice),
          sanitizeCsvCell(order.depositAmount),
          sanitizeCsvCell(order.remainingBalance),
          sanitizeCsvCell(order.paymentMethod),
          sanitizeCsvCell(order.paymentStatus),
        ].join(","),
      ),
    ];

    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="orders-export.csv"');
    res.send("\uFEFF" + lines.join("\r\n"));
  } catch (error) {
    next(error);
  }
});

// INV-02, INV-03, POS-03: Atomic Bulk Status Update
router.post("/orders/bulk-status", ...requireOperationalPermission("orders"), async (req, res, next) => {
  try {
    const { orderIds, status } = BulkUpdateOrderStatusBody.parse(req.body);
    const { overridePassword, overrideReason } = extractOverrideInputs(req);
    const authUser = ((req as any).staffUser ?? (await getAuthenticatedUser(req))) as Awaited<
      ReturnType<typeof getAuthenticatedUser>
    >;

    if (!Array.isArray(orderIds) || orderIds.length === 0) {
      res.status(400).json({ error: "orderIds must be a non-empty array" });
      return;
    }

    if (orderIds.length > 100) {
      res.status(400).json({ error: "الحد الأقصى للتحديث الجماعي هو 100 طلب في المرة الواحدة" });
      return;
    }

    const affectedClosedShiftIds = new Set<number>();
    const actorLabel = authUser?.username || authUser?.firstName || "staff";
    const nonOwnerActor = !authUser || !isOwner(authUser);
    const rateLimitPrechecked = nonOwnerActor && overridePassword !== undefined;
    if (rateLimitPrechecked) {
      try {
        await enforceOverrideRateLimit(req, authUser);
      } catch (err: any) {
        if (err instanceof OverrideRateLimitError) {
          res.status(429).json({ error: err.message, code: err.code });
          return;
        }
        throw err;
      }
    }

    if (process.env.DATABASE_URL) {
      try {
        await ensureDatabaseSchema();
        const updatedCount = await db.transaction(async (tx) => {
          const activeShift =
            status === "delivered" && authUser
              ? await getActiveShiftRecord(String(authUser.id), tx, { lock: "share" })
              : null;
          // Lock targeted orders in ascending order to prevent deadlocks
          const sortedIds = [...orderIds].sort((a, b) => a - b);
          const existingOrders = await tx
            .select()
            .from(ordersTable)
            .where(inArray(ordersTable.id, sortedIds))
            .orderBy(asc(ordersTable.id))
            .for("update");

          if (existingOrders.length === 0) return 0;

          if (existingOrders.some((o) => o.status === "delivered") && nonOwnerActor) {
            await assertCollectedOrderOverride(req, authUser, overridePassword, tx, rateLimitPrechecked);
          }

          const matchedIds = existingOrders.map((o) => o.id);
          const allItems = await tx
            .select()
            .from(orderItemsTable)
            .where(inArray(orderItemsTable.orderId, matchedIds));

          const orderMap = new Map(existingOrders.map((o) => [o.id, o]));
          const itemCatIds = Array.from(new Set(allItems.map((i) => i.categoryId))).sort((a, b) => a - b);
          const isTargetActiveStatus = ACTIVE_ORDER_STATUSES.includes(status as any);
          const hasRejectedReactivation = existingOrders.some(
            (o) => o.status === "rejected" && (status === "delivered" || isTargetActiveStatus),
          );

          const regularQtyDeltaByCat = new Map<number, number>();
          const halfKiloQtyDeltaByCat = new Map<number, number>();
          const quarterKiloQtyDeltaByCat = new Map<number, number>();
          const rejectedReactivateRegByCat = new Map<number, number>();
          const rejectedReactivateHalfByCat = new Map<number, number>();
          const rejectedReactivateQuarterByCat = new Map<number, number>();

          // Pre-fetch category base units if any items exist so half_kilo/quarter_kilo categories map cleanly
          const touchedCats =
            itemCatIds.length > 0
              ? await tx
                  .select()
                  .from(categoriesTable)
                  .where(inArray(categoriesTable.id, itemCatIds))
                  .orderBy(asc(categoriesTable.id))
                  .for("update")
              : [];
          const touchedCatMap = new Map(touchedCats.map((c) => [c.id, c]));

          for (const item of allItems) {
            const order = orderMap.get(item.orderId);
            if (!order) continue;
            const cat = touchedCatMap.get(item.categoryId);
            if (item.unit === "amount" || cat?.unit === "amount") continue;
            const isHalfKiloBucket = item.unit === "half_kilo" && cat?.unit !== "half_kilo";
            const isQuarterKiloBucket = item.unit === "quarter_kilo" && cat?.unit !== "quarter_kilo";
            const qty = numberValue(item.quantity);

            if (order.status === "rejected" && (status === "delivered" || isTargetActiveStatus)) {
              if (isHalfKiloBucket) {
                rejectedReactivateHalfByCat.set(
                  item.categoryId,
                  (rejectedReactivateHalfByCat.get(item.categoryId) || 0) + qty,
                );
              } else if (isQuarterKiloBucket) {
                rejectedReactivateQuarterByCat.set(
                  item.categoryId,
                  (rejectedReactivateQuarterByCat.get(item.categoryId) || 0) + qty,
                );
              } else {
                rejectedReactivateRegByCat.set(
                  item.categoryId,
                  (rejectedReactivateRegByCat.get(item.categoryId) || 0) + qty,
                );
              }
            }

            const isToDelivered = status === "delivered" && order.status !== "delivered";
            const isFromDelivered = order.status === "delivered" && status !== "delivered";
            if (!isToDelivered && !isFromDelivered) continue;

            const sign = isToDelivered ? -1 : 1;
            const delta = qty * sign;
            if (isHalfKiloBucket) {
              halfKiloQtyDeltaByCat.set(
                item.categoryId,
                (halfKiloQtyDeltaByCat.get(item.categoryId) || 0) + delta,
              );
            } else if (isQuarterKiloBucket) {
              quarterKiloQtyDeltaByCat.set(
                item.categoryId,
                (quarterKiloQtyDeltaByCat.get(item.categoryId) || 0) + delta,
              );
            } else {
              regularQtyDeltaByCat.set(
                item.categoryId,
                (regularQtyDeltaByCat.get(item.categoryId) || 0) + delta,
              );
            }
          }

          if (hasRejectedReactivation && itemCatIds.length > 0) {
            const activeReservations = await getActiveReservations(tx, itemCatIds);
            for (const catId of itemCatIds) {
              const cat = touchedCatMap.get(catId);
              if (!cat) continue;
              const resData = activeReservations.get(catId) || { regular: 0, halfKilo: 0, quarterKilo: 0 };
              const rejReg = rejectedReactivateRegByCat.get(catId) || 0;
              const rejHalf = rejectedReactivateHalfByCat.get(catId) || 0;
              const rejQuarter = rejectedReactivateQuarterByCat.get(catId) || 0;

              if (rejReg > 0 && rejReg + resData.regular > numberValue(cat.stockQuantity)) {
                throw new InsufficientStockError(
                  `المخزون المتاح (بعد الحجوزات) من "${cat.name}" غير كافٍ لإعادة تفعيل الطلبات المرفوضة.`,
                );
              }
              if (rejHalf > 0 && rejHalf + resData.halfKilo > numberValue(cat.halfKiloStock)) {
                throw new InsufficientStockError(
                  `المخزون المتاح لنصف كيلو "${cat.name}" غير كافٍ لإعادة تفعيل الطلبات المرفوضة.`,
                );
              }
              if (rejQuarter > 0 && rejQuarter + resData.quarterKilo > numberValue(cat.quarterKiloStock)) {
                throw new InsufficientStockError(
                  `المخزون المتاح لربع كيلو "${cat.name}" غير كافٍ لإعادة تفعيل الطلبات المرفوضة.`,
                );
              }
            }
          }

          // Lock affected categories in ascending order
          const affectedCatIds = Array.from(
            new Set([
              ...regularQtyDeltaByCat.keys(),
              ...halfKiloQtyDeltaByCat.keys(),
              ...quarterKiloQtyDeltaByCat.keys(),
            ]),
          ).sort((a, b) => a - b);

          if (affectedCatIds.length > 0) {
            const lockedCatMap = touchedCatMap;

            // INV-03: Check sufficiency before decrementing
            for (const catId of affectedCatIds) {
              const cat = lockedCatMap.get(catId);
              if (!cat) continue;
              const regDelta = regularQtyDeltaByCat.get(catId) || 0;
              const halfDelta = halfKiloQtyDeltaByCat.get(catId) || 0;
              const quarterDelta = quarterKiloQtyDeltaByCat.get(catId) || 0;

              if (regDelta < 0 && numberValue(cat.stockQuantity) + regDelta < 0) {
                throw new InsufficientStockError(
                  `المخزون الفعلي غير كافٍ لتسليم طلبات الصنف "${cat.name}".`,
                );
              }
              if (halfDelta < 0 && numberValue(cat.halfKiloStock) + halfDelta < 0) {
                throw new InsufficientStockError(
                  `المخزون الفعلي لنصف كيلو غير كافٍ لتسليم طلبات الصنف "${cat.name}".`,
                );
              }
              if (quarterDelta < 0 && numberValue(cat.quarterKiloStock) + quarterDelta < 0) {
                throw new InsufficientStockError(
                  `المخزون الفعلي لربع كيلو غير كافٍ لتسليم طلبات الصنف "${cat.name}".`,
                );
              }
            }

            // Apply stock updates
            for (const catId of affectedCatIds) {
              const regDelta = regularQtyDeltaByCat.get(catId) || 0;
              const halfDelta = halfKiloQtyDeltaByCat.get(catId) || 0;
              const quarterDelta = quarterKiloQtyDeltaByCat.get(catId) || 0;

              if (regDelta !== 0) {
                await tx
                  .update(categoriesTable)
                  .set({
                    stockQuantity: sql`(${categoriesTable.stockQuantity}::numeric + ${regDelta})::numeric(10,2)`,
                  })
                  .where(eq(categoriesTable.id, catId));
              }

              if (halfDelta !== 0) {
                await tx
                  .update(categoriesTable)
                  .set({
                    halfKiloStock: sql`(${categoriesTable.halfKiloStock}::numeric + ${halfDelta})::numeric(10,2)`,
                  })
                  .where(eq(categoriesTable.id, catId));
              }

              if (quarterDelta !== 0) {
                await tx
                  .update(categoriesTable)
                  .set({
                    quarterKiloStock: sql`(${categoriesTable.quarterKiloStock}::numeric + ${quarterDelta})::numeric(10,2)`,
                  })
                  .where(eq(categoriesTable.id, catId));
              }
            }
          }

          if (status === "delivered") {
            const newlyDeliveredIds = existingOrders
              .filter((o) => o.status !== "delivered")
              .map((o) => o.id);
            if (newlyDeliveredIds.length > 0) {
              await tx
                .update(ordersTable)
                .set({
                  status,
                  deliveredByUserId: authUser ? String(authUser.id) : null,
                  deliveredAt: new Date(),
                  shiftId: activeShift?.id ?? null,
                  depositAmount: sql`${ordersTable.totalPrice}`,
                  remainingBalance: "0.00",
                  paymentStatus: "paid",
                })
                .where(inArray(ordersTable.id, newlyDeliveredIds));
            }
          } else {
            const previouslyDelivered = existingOrders.filter((o) => o.status === "delivered");
            for (const o of previouslyDelivered) {
              if (o.shiftId) {
                affectedClosedShiftIds.add(o.shiftId);
              }
              await tx
                .update(ordersTable)
                .set({
                  status,
                  deliveredByUserId: null,
                  deliveredAt: null,
                  shiftId: null,
                  ...(nonOwnerActor
                    ? { notes: appendOverrideAuditNote(o.notes, actorLabel, overrideReason) }
                    : {}),
                })
                .where(eq(ordersTable.id, o.id));
            }
            const otherIds = existingOrders
              .filter((o) => o.status !== "delivered")
              .map((o) => o.id);
            if (otherIds.length > 0) {
              await tx
                .update(ordersTable)
                .set({ status })
                .where(inArray(ordersTable.id, otherIds));
            }
          }

          return matchedIds.length;
        });

        for (const sid of affectedClosedShiftIds) {
          try {
            await recalculateClosedShiftSnapshot(sid);
          } catch (recalcErr) {
            console.error("Bulk status closed shift recalc error:", recalcErr);
          }
        }

        res.json({ success: true, updatedCount });
        return;
      } catch (err: any) {
        if (err instanceof InsufficientStockError) {
          res.status(409).json({ error: err.message });
          return;
        }
        if (err instanceof OrderValidationError) {
          res.status(400).json({ error: err.message });
          return;
        }
        if (err instanceof OverrideForbiddenError) {
          res.status(403).json({ error: err.message, code: err.code });
          return;
        }
        if (err instanceof OverrideRateLimitError) {
          res.status(429).json({ error: err.message, code: err.code });
          return;
        }
        console.error("Bulk status DB error:", err);
        if (!(process.env.NODE_ENV === "test" || process.env.VITEST)) {
          res.status(500).json({
            error: "حدث خطأ في قاعدة البيانات أثناء تحديث حالة الطلبات. يرجى المحاولة مرة أخرى.",
          });
          return;
        }
      }
    }

    // In-memory fallback
    const targetedFallback = fallbackOrders.filter((o) => orderIds.includes(o.id));
    if (targetedFallback.some((o) => o.status === "delivered") && nonOwnerActor) {
      try {
        await assertCollectedOrderOverride(req, authUser, overridePassword);
      } catch (err: any) {
        if (err instanceof OverrideForbiddenError) {
          res.status(403).json({ error: err.message, code: err.code });
          return;
        }
        if (err instanceof OverrideRateLimitError) {
          res.status(429).json({ error: err.message, code: err.code });
          return;
        }
        throw err;
      }
    }

    let updatedCount = 0;
    const nowIso = new Date().toISOString();
    const memActiveShift =
      status === "delivered" && authUser ? await getActiveShiftRecord(String(authUser.id)) : null;
    for (const order of targetedFallback) {
      const prevStatus = order.status;
      order.status = status;
      if (status === "delivered" && prevStatus !== "delivered") {
        order.deliveredByUserId = authUser ? String(authUser.id) : null;
        order.deliveredAt = nowIso;
        order.shiftId = memActiveShift?.id ?? null;
        order.depositAmount = order.totalPrice;
        order.remainingBalance = 0;
        order.paymentStatus = "paid";
      } else if (prevStatus === "delivered" && status !== "delivered") {
        if (order.shiftId) {
          affectedClosedShiftIds.add(order.shiftId);
        }
        order.deliveredByUserId = null;
        order.deliveredAt = null;
        order.shiftId = null;
        if (nonOwnerActor) {
          order.notes = appendOverrideAuditNote(order.notes, actorLabel, overrideReason);
        }
      }
      updatedCount++;
    }
    for (const sid of affectedClosedShiftIds) {
      await recalculateClosedShiftSnapshot(sid);
    }
    res.json({ success: true, updatedCount });
  } catch (error) {
    next(error);
  }
});

// Single Order GET & PATCH
router.get("/orders/:orderId", ...requireOperationalPermission("orders"), async (req, res, next) => {
  try {
    const orderId = parseInt(String(req.params.orderId), 10);
    if (!Number.isInteger(orderId) || orderId <= 0) {
      res.status(400).json({ error: "رقم الطلب غير صالح" });
      return;
    }
    try {
      const [order] = await listOrderRecords({ id: orderId, limit: 1 });
      if (!order) {
        res.status(404).json({ error: "الطلب غير موجود" });
        return;
      }
      res.json(order);
    } catch {
      sendDbUnavailable(res);
    }
  } catch (error) {
    next(error);
  }
});

// PATCH /orders/:orderId with INV-02, INV-03 & Collected Order Override Password enforcement
router.patch("/orders/:orderId", ...requireOperationalPermission("orders"), async (req, res, next) => {
  try {
    const orderId = parseInt(String(req.params.orderId), 10);
    if (!Number.isInteger(orderId) || orderId <= 0) {
      res.status(400).json({ error: "رقم الطلب غير صالح" });
      return;
    }
    const input = HardenedUpdateOrderBody.parse(req.body);
    const { overridePassword, overrideReason } = extractOverrideInputs(req);
    const authUser = ((req as any).staffUser ?? (await getAuthenticatedUser(req))) as Awaited<
      ReturnType<typeof getAuthenticatedUser>
    >;
    const actorLabel = authUser?.username || authUser?.firstName || "staff";
    const nonOwnerActor = !authUser || !isOwner(authUser);
    const shiftIdsToRecalc = new Set<number>();
    const rateLimitPrechecked = nonOwnerActor && overridePassword !== undefined;
    if (rateLimitPrechecked) {
      try {
        await enforceOverrideRateLimit(req, authUser);
      } catch (err: any) {
        if (err instanceof OverrideRateLimitError) {
          res.status(429).json({ error: err.message, code: err.code });
          return;
        }
        throw err;
      }
    }

    if (process.env.DATABASE_URL) {
      try {
        await ensureDatabaseSchema();
        const orderPatch: Record<string, any> = {};
        if (input.customerName !== undefined) orderPatch.customerName = sanitizeTextInput(input.customerName, 160);
        if (input.phoneNumber !== undefined) orderPatch.phoneNumber = sanitizeTextInput(input.phoneNumber, 32);
        if (input.pickupDate !== undefined) orderPatch.pickupDate = toDateString(input.pickupDate);
        if (input.pickupTime !== undefined) orderPatch.pickupTime = sanitizeTextInput(input.pickupTime, 32);
        if (input.notes !== undefined) orderPatch.notes = sanitizeTextInput(input.notes, 500, { allowNewlines: true });
        if (input.status !== undefined) orderPatch.status = input.status;

        const updated = await db.transaction(async (tx) => {
          const activeShift =
            input.status === "delivered" && authUser
              ? await getActiveShiftRecord(String(authUser.id), tx, { lock: "share" })
              : null;
          // INV-02: Lock order with FOR UPDATE
          const [existingOrder] = await tx
            .select()
            .from(ordersTable)
            .where(eq(ordersTable.id, orderId))
            .limit(1)
            .for("update");

          if (!existingOrder) return null;

          if (input.deliveryMethod !== undefined || input.deliveryAddress !== undefined) {
            const nextMethod: "pickup" | "delivery" =
              input.deliveryMethod ?? (existingOrder.deliveryMethod === "delivery" ? "delivery" : "pickup");
            if (nextMethod === "pickup") {
              orderPatch.deliveryMethod = "pickup";
              orderPatch.deliveryAddress = null;
            } else {
              const nextAddr =
                input.deliveryAddress !== undefined
                  ? sanitizeTextInput(input.deliveryAddress ?? "", 300, { allowNewlines: true })
                  : sanitizeTextInput(existingOrder.deliveryAddress ?? "", 300, { allowNewlines: true });
              if (!nextAddr || nextAddr.length < 5) {
                throw new OrderValidationError("يرجى إدخال عنوان التوصيل بالتفصيل (5 أحرف على الأقل)");
              }
              orderPatch.deliveryMethod = "delivery";
              orderPatch.deliveryAddress = nextAddr;
            }
          }

          if (nonOwnerActor && orderPatch.notes !== undefined) {
            orderPatch.notes = preserveOverrideAuditLines(existingOrder.notes, orderPatch.notes);
          }

          if (existingOrder.status === "delivered" && nonOwnerActor) {
            await assertCollectedOrderOverride(req, authUser, overridePassword, tx, rateLimitPrechecked);
            orderPatch.notes = appendOverrideAuditNote(
              orderPatch.notes !== undefined ? orderPatch.notes : existingOrder.notes,
              actorLabel,
              overrideReason,
            );
          }

          const total = numberValue(existingOrder.totalPrice);
          if ((input as any).depositAmount !== undefined) {
            const rawDep = parseDepositAmount((input as any).depositAmount);
            const dep = Math.min(total, rawDep);
            const rem = Math.max(0, total - dep);
            orderPatch.depositAmount = dep.toFixed(2);
            orderPatch.remainingBalance = rem.toFixed(2);
            orderPatch.paymentStatus = rem <= 0 && total > 0 ? "paid" : dep > 0 ? "partially_paid" : "unpaid";
          } else if ((input as any).paymentStatus !== undefined) {
            const requestedStatus = String((input as any).paymentStatus);
            if (requestedStatus === "paid") {
              orderPatch.depositAmount = total.toFixed(2);
              orderPatch.remainingBalance = "0.00";
              orderPatch.paymentStatus = "paid";
            } else if (requestedStatus === "unpaid") {
              orderPatch.depositAmount = "0.00";
              orderPatch.remainingBalance = total.toFixed(2);
              orderPatch.paymentStatus = "unpaid";
            } else {
              const currentDep = Math.min(total, numberValue(existingOrder.depositAmount));
              const currentRem = Math.max(0, total - currentDep);
              orderPatch.depositAmount = currentDep.toFixed(2);
              orderPatch.remainingBalance = currentRem.toFixed(2);
              orderPatch.paymentStatus =
                currentRem <= 0 && total > 0 ? "paid" : currentDep > 0 ? "partially_paid" : "unpaid";
            }
          }

          if ((input as any).paymentMethod !== undefined) {
            orderPatch.paymentMethod = String((input as any).paymentMethod);
          }

          // Stock management & employee delivery attribution on status transitions
          if (input.status === "delivered" && existingOrder.status !== "delivered") {
            orderPatch.deliveredByUserId = authUser ? String(authUser.id) : null;
            orderPatch.deliveredAt = new Date();
            orderPatch.shiftId = activeShift?.id ?? null;

            const hasExplicitPaymentPatch =
              (input as any).depositAmount !== undefined ||
              (input as any).paymentStatus !== undefined;
            if (!hasExplicitPaymentPatch) {
              orderPatch.depositAmount = total.toFixed(2);
              orderPatch.remainingBalance = "0.00";
              orderPatch.paymentStatus = "paid";
            }

            const items = await tx
              .select()
              .from(orderItemsTable)
              .where(eq(orderItemsTable.orderId, orderId));

            const catIds = Array.from(new Set(items.map((i) => i.categoryId))).sort((a, b) => a - b);
            const lockedCats =
              catIds.length > 0
                ? await tx
                    .select()
                    .from(categoriesTable)
                    .where(inArray(categoriesTable.id, catIds))
                    .orderBy(asc(categoriesTable.id))
                    .for("update")
                : [];

            const lockedCatMap = new Map(lockedCats.map((c) => [c.id, c]));
            const activeReservations =
              existingOrder.status === "rejected" && catIds.length > 0
                ? await getActiveReservations(tx, catIds)
                : new Map<number, { regular: number; halfKilo: number; quarterKilo: number }>();

            const regularQtyByCat = new Map<number, number>();
            const halfKiloQtyByCat = new Map<number, number>();
            const quarterKiloQtyByCat = new Map<number, number>();
            for (const item of items) {
              const qty = numberValue(item.quantity);
              const cat = lockedCatMap.get(item.categoryId);
              if (item.unit === "amount" || cat?.unit === "amount") continue;
              if (item.unit === "half_kilo" && cat?.unit !== "half_kilo") {
                halfKiloQtyByCat.set(item.categoryId, (halfKiloQtyByCat.get(item.categoryId) || 0) + qty);
              } else if (item.unit === "quarter_kilo" && cat?.unit !== "quarter_kilo") {
                quarterKiloQtyByCat.set(item.categoryId, (quarterKiloQtyByCat.get(item.categoryId) || 0) + qty);
              } else {
                regularQtyByCat.set(item.categoryId, (regularQtyByCat.get(item.categoryId) || 0) + qty);
              }
            }

            // INV-03: Verify aggregated physical stock (and reservations if coming from rejected) before decrementing
            for (const catId of catIds) {
              const cat = lockedCatMap.get(catId);
              if (!cat) continue;
              const reqHalf = halfKiloQtyByCat.get(catId) || 0;
              const reqQuarter = quarterKiloQtyByCat.get(catId) || 0;
              const reqReg = regularQtyByCat.get(catId) || 0;
              const resData =
                existingOrder.status === "rejected"
                  ? activeReservations.get(catId) || { regular: 0, halfKilo: 0, quarterKilo: 0 }
                  : { regular: 0, halfKilo: 0, quarterKilo: 0 };
              if (reqHalf > 0 && numberValue(cat.halfKiloStock) - resData.halfKilo < reqHalf) {
                throw new InsufficientStockError(`المخزون الفعلي لنصف كيلو ${cat.name} غير كافٍ لإتمام التسليم`);
              }
              if (reqQuarter > 0 && numberValue(cat.quarterKiloStock) - resData.quarterKilo < reqQuarter) {
                throw new InsufficientStockError(`المخزون الفعلي لربع كيلو ${cat.name} غير كافٍ لإتمام التسليم`);
              }
              if (reqReg > 0 && numberValue(cat.stockQuantity) - resData.regular < reqReg) {
                throw new InsufficientStockError(`المخزون الفعلي من ${cat.name} غير كافٍ لإتمام التسليم`);
              }
            }

            for (const catId of catIds) {
              const reqHalf = halfKiloQtyByCat.get(catId) || 0;
              const reqQuarter = quarterKiloQtyByCat.get(catId) || 0;
              const reqReg = regularQtyByCat.get(catId) || 0;
              if (reqHalf > 0) {
                await tx
                  .update(categoriesTable)
                  .set({
                    halfKiloStock: sql`(${categoriesTable.halfKiloStock}::numeric - ${reqHalf})::numeric(10,2)`,
                  })
                  .where(eq(categoriesTable.id, catId));
              }
              if (reqQuarter > 0) {
                await tx
                  .update(categoriesTable)
                  .set({
                    quarterKiloStock: sql`(${categoriesTable.quarterKiloStock}::numeric - ${reqQuarter})::numeric(10,2)`,
                  })
                  .where(eq(categoriesTable.id, catId));
              }
              if (reqReg > 0) {
                await tx
                  .update(categoriesTable)
                  .set({
                    stockQuantity: sql`(${categoriesTable.stockQuantity}::numeric - ${reqReg})::numeric(10,2)`,
                  })
                  .where(eq(categoriesTable.id, catId));
              }
            }
          } else if (
            existingOrder.status === "rejected" &&
            input.status !== undefined &&
            ACTIVE_ORDER_STATUSES.includes(input.status as any)
          ) {
            const items = await tx
              .select()
              .from(orderItemsTable)
              .where(eq(orderItemsTable.orderId, orderId));

            const catIds = Array.from(new Set(items.map((i) => i.categoryId))).sort((a, b) => a - b);
            const lockedCats =
              catIds.length > 0
                ? await tx
                    .select()
                    .from(categoriesTable)
                    .where(inArray(categoriesTable.id, catIds))
                    .orderBy(asc(categoriesTable.id))
                    .for("update")
                : [];
            const lockedCatMap = new Map(lockedCats.map((c) => [c.id, c]));
            const activeReservations = catIds.length > 0 ? await getActiveReservations(tx, catIds) : new Map();
            const regularQtyByCat = new Map<number, number>();
            const halfKiloQtyByCat = new Map<number, number>();
            const quarterKiloQtyByCat = new Map<number, number>();
            for (const item of items) {
              const qty = numberValue(item.quantity);
              const cat = lockedCatMap.get(item.categoryId);
              if (item.unit === "amount" || cat?.unit === "amount") continue;
              if (item.unit === "half_kilo" && cat?.unit !== "half_kilo") {
                halfKiloQtyByCat.set(item.categoryId, (halfKiloQtyByCat.get(item.categoryId) || 0) + qty);
              } else if (item.unit === "quarter_kilo" && cat?.unit !== "quarter_kilo") {
                quarterKiloQtyByCat.set(item.categoryId, (quarterKiloQtyByCat.get(item.categoryId) || 0) + qty);
              } else {
                regularQtyByCat.set(item.categoryId, (regularQtyByCat.get(item.categoryId) || 0) + qty);
              }
            }
            for (const catId of catIds) {
              const cat = lockedCatMap.get(catId);
              if (!cat) continue;
              const resData = activeReservations.get(catId) || { regular: 0, halfKilo: 0, quarterKilo: 0 };
              const reqHalf = halfKiloQtyByCat.get(catId) || 0;
              const reqQuarter = quarterKiloQtyByCat.get(catId) || 0;
              const reqReg = regularQtyByCat.get(catId) || 0;
              if (reqHalf > 0 && reqHalf + resData.halfKilo > numberValue(cat.halfKiloStock)) {
                throw new InsufficientStockError(`المخزون المتاح لنصف كيلو ${cat.name} غير كافٍ لإعادة تفعيل الطلب`);
              }
              if (reqQuarter > 0 && reqQuarter + resData.quarterKilo > numberValue(cat.quarterKiloStock)) {
                throw new InsufficientStockError(`المخزون المتاح لربع كيلو ${cat.name} غير كافٍ لإعادة تفعيل الطلب`);
              }
              if (reqReg > 0 && reqReg + resData.regular > numberValue(cat.stockQuantity)) {
                throw new InsufficientStockError(`المخزون المتاح من ${cat.name} غير كافٍ لإعادة تفعيل الطلب`);
              }
            }
          } else if (existingOrder.status === "delivered" && input.status !== undefined && input.status !== "delivered") {
            if (existingOrder.shiftId) {
              shiftIdsToRecalc.add(existingOrder.shiftId);
            }
            orderPatch.deliveredByUserId = null;
            orderPatch.deliveredAt = null;
            orderPatch.shiftId = null;

            const items = await tx
              .select()
              .from(orderItemsTable)
              .where(eq(orderItemsTable.orderId, orderId));

            const revertCatIds = Array.from(new Set(items.map((i) => i.categoryId))).sort((a, b) => a - b);
            const revertLockedCats =
              revertCatIds.length > 0
                ? await tx
                    .select()
                    .from(categoriesTable)
                    .where(inArray(categoriesTable.id, revertCatIds))
                    .orderBy(asc(categoriesTable.id))
                    .for("update")
                : [];
            const revertCatMap = new Map(revertLockedCats.map((c) => [c.id, c]));

            const revertRegByCat = new Map<number, number>();
            const revertHalfByCat = new Map<number, number>();
            const revertQuarterByCat = new Map<number, number>();
            for (const item of items) {
              const qty = numberValue(item.quantity);
              const cat = revertCatMap.get(item.categoryId);
              if (item.unit === "amount" || cat?.unit === "amount") continue;
              if (item.unit === "half_kilo" && cat?.unit !== "half_kilo") {
                revertHalfByCat.set(item.categoryId, (revertHalfByCat.get(item.categoryId) || 0) + qty);
              } else if (item.unit === "quarter_kilo" && cat?.unit !== "quarter_kilo") {
                revertQuarterByCat.set(item.categoryId, (revertQuarterByCat.get(item.categoryId) || 0) + qty);
              } else {
                revertRegByCat.set(item.categoryId, (revertRegByCat.get(item.categoryId) || 0) + qty);
              }
            }

            for (const catId of revertCatIds) {
              const incHalf = revertHalfByCat.get(catId) || 0;
              const incQuarter = revertQuarterByCat.get(catId) || 0;
              const incReg = revertRegByCat.get(catId) || 0;
              if (incHalf > 0) {
                await tx
                  .update(categoriesTable)
                  .set({
                    halfKiloStock: sql`(${categoriesTable.halfKiloStock}::numeric + ${incHalf})::numeric(10,2)`,
                  })
                  .where(eq(categoriesTable.id, catId));
              }
              if (incQuarter > 0) {
                await tx
                  .update(categoriesTable)
                  .set({
                    quarterKiloStock: sql`(${categoriesTable.quarterKiloStock}::numeric + ${incQuarter})::numeric(10,2)`,
                  })
                  .where(eq(categoriesTable.id, catId));
              }
              if (incReg > 0) {
                await tx
                  .update(categoriesTable)
                  .set({
                    stockQuantity: sql`(${categoriesTable.stockQuantity}::numeric + ${incReg})::numeric(10,2)`,
                  })
                  .where(eq(categoriesTable.id, catId));
              }
            }
          } else if (
            existingOrder.status === "delivered" &&
            (!input.status || input.status === "delivered") &&
            (input as any).paymentMethod !== undefined &&
            String((input as any).paymentMethod) !== existingOrder.paymentMethod &&
            existingOrder.shiftId
          ) {
            shiftIdsToRecalc.add(existingOrder.shiftId);
          }

          if (Object.keys(orderPatch).length === 0) {
            throw new OrderValidationError("لا توجد حقول صالحة للتحديث");
          }

          const [upd] = await tx
            .update(ordersTable)
            .set(orderPatch)
            .where(eq(ordersTable.id, orderId))
            .returning();

          return upd;
        });

        if (!updated) {
          res.status(404).json({ error: "الطلب غير موجود" });
          return;
        }

        for (const sid of shiftIdsToRecalc) {
          try {
            await recalculateClosedShiftSnapshot(sid);
          } catch (recalcErr) {
            console.error("Patch order closed shift recalc error:", recalcErr);
          }
        }
        const fetched = (await listOrderRecords({ id: orderId, limit: 1 }))[0];
        res.json(fetched ?? updated);
        return;
      } catch (err: any) {
        if (err instanceof InsufficientStockError) {
          res.status(409).json({ error: err.message });
          return;
        }
        if (err instanceof OrderValidationError) {
          res.status(400).json({ error: err.message });
          return;
        }
        if (err instanceof OverrideForbiddenError) {
          res.status(403).json({ error: err.message, code: err.code });
          return;
        }
        if (err instanceof OverrideRateLimitError) {
          res.status(429).json({ error: err.message, code: err.code });
          return;
        }
        console.error("Patch order DB error:", err);
        if (!(process.env.NODE_ENV === "test" || process.env.VITEST)) {
          res.status(500).json({
            error: "حدث خطأ في قاعدة البيانات أثناء تحديث الطلب. يرجى المحاولة مرة أخرى.",
          });
          return;
        }
      }
    }

    const order = fallbackOrders.find((o) => o.id === orderId);
    if (!order) {
      res.status(404).json({ error: "الطلب غير موجود" });
      return;
    }

    if (
      input.customerName === undefined &&
      input.phoneNumber === undefined &&
      input.pickupDate === undefined &&
      input.pickupTime === undefined &&
      input.notes === undefined &&
      input.status === undefined &&
      input.deliveryMethod === undefined &&
      input.deliveryAddress === undefined &&
      (input as any).depositAmount === undefined &&
      (input as any).paymentStatus === undefined &&
      (input as any).paymentMethod === undefined
    ) {
      res.status(400).json({ error: "لا توجد حقول صالحة للتحديث" });
      return;
    }

    if (order.status === "delivered" && nonOwnerActor) {
      try {
        await assertCollectedOrderOverride(req, authUser, overridePassword, undefined, rateLimitPrechecked);
      } catch (err: any) {
        if (err instanceof OverrideForbiddenError) {
          res.status(403).json({ error: err.message, code: err.code });
          return;
        }
        if (err instanceof OverrideRateLimitError) {
          res.status(429).json({ error: err.message, code: err.code });
          return;
        }
        throw err;
      }
    }

    if (input.deliveryMethod !== undefined || input.deliveryAddress !== undefined) {
      const nextMethod: "pickup" | "delivery" =
        input.deliveryMethod ?? (order.deliveryMethod === "delivery" ? "delivery" : "pickup");
      if (nextMethod === "pickup") {
        (input as any).deliveryMethod = "pickup";
        (input as any).deliveryAddress = null;
      } else {
        const nextAddr =
          input.deliveryAddress !== undefined
            ? sanitizeTextInput(input.deliveryAddress ?? "", 300, { allowNewlines: true })
            : sanitizeTextInput(order.deliveryAddress ?? "", 300, { allowNewlines: true });
        if (!nextAddr || nextAddr.length < 5) {
          res.status(400).json({ error: "يرجى إدخال عنوان التوصيل بالتفصيل (5 أحرف على الأقل)" });
          return;
        }
        (input as any).deliveryMethod = "delivery";
        (input as any).deliveryAddress = nextAddr;
      }
    }

    const prevStatus = order.status;
    const prevPaymentMethod = order.paymentMethod;
    const prevShiftId = order.shiftId;
    const prevNotes = order.notes;
    const {
      depositAmount: rawFallbackDep,
      remainingBalance: _ignoredFallbackRem,
      paymentStatus: rawFallbackPayStatus,
      notes: rawFallbackNotes,
      ...restFallbackInput
    } = input as any;
    Object.assign(order, restFallbackInput);
    if (rawFallbackNotes !== undefined) {
      const sanitizedFallbackNotes = sanitizeTextInput(rawFallbackNotes, 500, { allowNewlines: true });
      order.notes = nonOwnerActor
        ? preserveOverrideAuditLines(prevNotes, sanitizedFallbackNotes)
        : sanitizedFallbackNotes;
    }
    const memTotal = Number(order.totalPrice) || 0;
    if (rawFallbackDep !== undefined) {
      const dep = Math.min(memTotal, parseDepositAmount(rawFallbackDep));
      const rem = Math.max(0, memTotal - dep);
      order.depositAmount = Number(dep.toFixed(2));
      order.remainingBalance = Number(rem.toFixed(2));
      order.paymentStatus = rem <= 0 && memTotal > 0 ? "paid" : dep > 0 ? "partially_paid" : "unpaid";
    } else if (rawFallbackPayStatus !== undefined) {
      if (rawFallbackPayStatus === "paid") {
        order.depositAmount = Number(memTotal.toFixed(2));
        order.remainingBalance = 0;
        order.paymentStatus = "paid";
      } else if (rawFallbackPayStatus === "unpaid") {
        order.depositAmount = 0;
        order.remainingBalance = Number(memTotal.toFixed(2));
        order.paymentStatus = "unpaid";
      } else {
        const dep = Math.min(memTotal, Number(order.depositAmount) || 0);
        const rem = Math.max(0, memTotal - dep);
        order.depositAmount = Number(dep.toFixed(2));
        order.remainingBalance = Number(rem.toFixed(2));
        order.paymentStatus = rem <= 0 && memTotal > 0 ? "paid" : dep > 0 ? "partially_paid" : "unpaid";
      }
    }
    if (prevStatus === "delivered" && nonOwnerActor) {
      order.notes = appendOverrideAuditNote(order.notes, actorLabel, overrideReason);
    }
    if (input.status === "delivered" && prevStatus !== "delivered") {
      const memActiveShift = authUser ? await getActiveShiftRecord(String(authUser.id)) : null;
      order.deliveredByUserId = authUser ? String(authUser.id) : null;
      order.deliveredAt = new Date().toISOString();
      order.shiftId = memActiveShift?.id ?? null;
      const hasExplicitPaymentPatch =
        (input as any).depositAmount !== undefined ||
        (input as any).paymentStatus !== undefined;
      if (!hasExplicitPaymentPatch) {
        order.depositAmount = order.totalPrice;
        order.remainingBalance = 0;
        order.paymentStatus = "paid";
      }
    } else if (prevStatus === "delivered" && input.status !== undefined && input.status !== "delivered") {
      if (prevShiftId) {
        shiftIdsToRecalc.add(prevShiftId);
      }
      order.deliveredByUserId = null;
      order.deliveredAt = null;
      order.shiftId = null;
    } else if (
      prevStatus === "delivered" &&
      (!input.status || input.status === "delivered") &&
      (input as any).paymentMethod !== undefined &&
      String((input as any).paymentMethod) !== prevPaymentMethod &&
      prevShiftId
    ) {
      shiftIdsToRecalc.add(prevShiftId);
    }
    for (const sid of shiftIdsToRecalc) {
      await recalculateClosedShiftSnapshot(sid);
    }
    res.json(order);
  } catch (error) {
    next(error);
  }
});

/* ========================================================================== */
/* DASHBOARD ENDPOINTS (PERF-01 Pushed to PostgreSQL)                         */
/* ========================================================================== */

router.get("/dashboard/summary", ...requireOperationalPermission("analytics"), async (_req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const summary = await getAggregatedDashboardSummary();
    res.json(summary);
  } catch (error) {
    console.error("Dashboard summary error:", error);
    sendDbUnavailable(res);
  }
});

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split("-").map((part) => parseInt(part, 10));
  if (!y || !m || !d) return isoDate;
  const shifted = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return shifted.toISOString().slice(0, 10);
}

router.get("/dashboard/analytics", ...requireOperationalPermission("analytics"), async (req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");

    const timeframe = typeof req.query.timeframe === "string" && req.query.timeframe.trim()
      ? req.query.timeframe.trim()
      : "all";
    if (!VALID_ANALYTICS_TIMEFRAMES.has(timeframe)) {
      res.status(400).json({ error: "نطاق الموعد غير صالح" });
      return;
    }
    const rawDate = typeof req.query.date === "string" ? req.query.date.trim() : "";
    if (rawDate && !STRICT_ISO_DATE_REGEX.test(rawDate)) {
      res.status(400).json({ error: "صيغة التاريخ غير صالحة" });
      return;
    }
    const dateFilter = rawDate || undefined;
    const statusMode = typeof req.query.statusMode === "string" ? req.query.statusMode : "confirmed";
    const orders = await listOrderRecords({
      limit: 5000,
      maxLimit: 5000,
      ...(dateFilter ? { date: dateFilter } : {}),
      ...(statusMode === "delivered" ? { status: "delivered" } : {}),
    });

    const todayStr = getLocalTodayString();
    const weekStart = shiftIsoDate(todayStr, -6);
    const weekEnd = statusMode === "confirmed" ? shiftIsoDate(todayStr, 6) : todayStr;
    const currentMonthPrefix = todayStr.slice(0, 7);

    const filtered = orders.filter((order) => {
      if (statusMode === "delivered" && order.status !== "delivered") return false;
      if (statusMode === "confirmed" && ["rejected", "pending"].includes(order.status)) return false;

      const orderDate = toDateString(order.pickupDate || order.createdAt);
      if (dateFilter) {
        return orderDate === dateFilter;
      }
      if (timeframe === "today") {
        return orderDate === todayStr;
      }
      if (timeframe === "week") {
        return orderDate >= weekStart && orderDate <= weekEnd;
      }
      if (timeframe === "month") {
        return orderDate.slice(0, 7) === currentMonthPrefix;
      }
      return true;
    });

    const categoryImages = new Map<number, string | null>();
    if (process.env.DATABASE_URL) {
      try {
        const catRows = await db
          .select({ id: categoriesTable.id, imageUrl: categoriesTable.imageUrl })
          .from(categoriesTable);
        for (const row of catRows) {
          categoryImages.set(row.id, row.imageUrl ?? null);
        }
      } catch {
        // Fallback images below
      }
    }
    for (const fc of fallbackCategories) {
      if (!categoryImages.has(fc.id)) {
        categoryImages.set(fc.id, fc.imageUrl ?? null);
      }
    }

    const dailyPoints = new Map<string, { orders: number; revenue: number }>();
    const catTotals = new Map<
      number,
      {
        name: string;
        unit: string;
        qty: number;
        rev: number;
        kilosSold: number;
        halfKilosSold: number;
        quarterKilosSold: number;
        boxesSold: number;
        piecesSold: number;
        orderIds: Set<number>;
      }
    >();
    const statusCounts = new Map<string, number>();

    let totalRev = 0;
    let totalKg = 0;
    let totalBoxes = 0;
    let totalPieces = 0;

    for (const order of filtered) {
      const orderDate = toDateString(order.pickupDate || order.createdAt);
      totalRev += order.totalPrice;
      statusCounts.set(order.status, (statusCounts.get(order.status) || 0) + 1);

      const dp = dailyPoints.get(orderDate) || { orders: 0, revenue: 0 };
      dp.orders++;
      dp.revenue += order.totalPrice;
      dailyPoints.set(orderDate, dp);

      for (const item of order.items) {
        const ct = catTotals.get(item.categoryId) || {
          name: item.categoryName,
          unit: item.unit === "half_kilo" || item.unit === "quarter_kilo" ? "kilo" : item.unit,
          qty: 0,
          rev: 0,
          kilosSold: 0,
          halfKilosSold: 0,
          quarterKilosSold: 0,
          boxesSold: 0,
          piecesSold: 0,
          orderIds: new Set<number>(),
        };
        if (item.unit === "kilo" || item.unit === "half_kilo" || item.unit === "quarter_kilo") {
          ct.unit = "kilo";
        }
        ct.qty += item.quantity;
        ct.rev += item.subtotal;
        ct.orderIds.add(order.id);

        if (item.unit === "kilo") {
          ct.kilosSold += item.quantity;
          totalKg += item.quantity;
        } else if (item.unit === "half_kilo") {
          ct.halfKilosSold += item.quantity;
          totalKg += item.quantity * 0.5;
        } else if (item.unit === "quarter_kilo") {
          ct.quarterKilosSold += item.quantity;
          totalKg += item.quantity * 0.25;
        } else if (item.unit === "box") {
          ct.boxesSold += item.quantity;
          totalBoxes += item.quantity;
        } else if (item.unit === "piece") {
          ct.piecesSold += item.quantity;
          totalPieces += item.quantity;
        }

        catTotals.set(item.categoryId, ct);
      }
    }

    const dailyOrders = Array.from(dailyPoints.entries())
      .sort(([dateA], [dateB]) => dateA.localeCompare(dateB))
      .map(([date, d]) => ({
        date,
        orders: d.orders,
        revenue: Number(d.revenue.toFixed(2)),
      }));

    const categoryTotals = Array.from(catTotals.entries())
      .map(([categoryId, c]) => ({
        categoryId,
        categoryName: c.name,
        unit: c.unit,
        imageUrl: categoryImages.get(categoryId) ?? null,
        quantity: c.qty,
        revenue: Number(c.rev.toFixed(2)),
        totalWeightKg: Number((c.kilosSold + c.halfKilosSold * 0.5 + c.quarterKilosSold * 0.25).toFixed(2)),
        kilosSold: c.kilosSold,
        halfKilosSold: c.halfKilosSold,
        quarterKilosSold: c.quarterKilosSold,
        boxesSold: c.boxesSold,
        piecesSold: c.piecesSold,
        ordersCount: c.orderIds.size,
        revenueShare: totalRev > 0 ? Number(((c.rev / totalRev) * 100).toFixed(1)) : 0,
      }))
      .sort((a, b) => b.revenue - a.revenue);

    res.json({
      dailyOrders,
      categoryTotals,
      statusTotals: Array.from(statusCounts.entries()).map(([status, count]) => ({
        status: status as any,
        count,
      })),
      summary: {
        totalRevenue: Number(totalRev.toFixed(2)),
        totalWeightKg: Number(totalKg.toFixed(2)),
        totalBoxes,
        totalPieces,
        totalOrders: filtered.length,
      },
    });
  } catch (error) {
    next(error);
  }
});

/* ========================================================================== */
/* STAFF SHIFTS & PER-EMPLOYEE DELIVERED REVENUE ENDPOINTS                    */
/* ========================================================================== */

function redactShiftRevenueForStaff<
  T extends { deliveredRevenue?: any; paymentBreakdown?: any } | null,
>(shift: T, user: { role?: string } | null | undefined): T {
  if (!shift || isOwner(user as any)) return shift;
  return {
    ...shift,
    deliveredRevenue: null,
    paymentBreakdown: null,
    revenueHidden: true,
  };
}

router.get("/shifts/me", requireApprovedStaff(), async (req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const user = (req as any).staffUser ?? (await getAuthenticatedUser(req));
    if (!user) {
      res.status(401).json({ error: "تسجيل الدخول مطلوب" });
      return;
    }
    const activeShift = await getActiveShiftForUser(String(user.id));
    res.json({ activeShift: redactShiftRevenueForStaff(activeShift, user) });
  } catch (error) {
    next(error);
  }
});

router.post("/shifts/start", requireApprovedStaff(), async (req, res, next) => {
  try {
    const user = (req as any).staffUser ?? (await getAuthenticatedUser(req));
    if (!user) {
      res.status(401).json({ error: "تسجيل الدخول مطلوب" });
      return;
    }
    const shift = await startShiftForUser(String(user.id));
    res.status(201).json({ shift: redactShiftRevenueForStaff(shift, user) });
  } catch (error) {
    if (error instanceof ShiftConflictError) {
      res.status(409).json({ error: error.message });
      return;
    }
    next(error);
  }
});

router.post("/shifts/end", requireApprovedStaff(), async (req, res, next) => {
  try {
    const user = (req as any).staffUser ?? (await getAuthenticatedUser(req));
    if (!user) {
      res.status(401).json({ error: "تسجيل الدخول مطلوب" });
      return;
    }
    const notes =
      typeof req.body?.notes === "string"
        ? sanitizeTextInput(req.body.notes, 500, { allowNewlines: true }) || undefined
        : undefined;
    const shift = await endShiftForUser(String(user.id), notes);
    res.json({ shift: redactShiftRevenueForStaff(shift, user) });
  } catch (error) {
    if (error instanceof ShiftNotFoundError) {
      res.status(404).json({ error: error.message });
      return;
    }
    next(error);
  }
});

router.get("/shifts/overview", requireOwner(), async (_req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const overview = await getTodayShiftsOverview();
    res.json(overview);
  } catch (error) {
    next(error);
  }
});

router.post("/shifts/:shiftId/force-end", requireOwner(), async (req, res, next) => {
  try {
    const shiftId = parseInt(String(req.params.shiftId), 10);
    if (!Number.isInteger(shiftId) || shiftId <= 0) {
      res.status(400).json({ error: "معرف الوردية غير صالح" });
      return;
    }
    const notes =
      typeof req.body?.notes === "string"
        ? sanitizeTextInput(req.body.notes, 500, { allowNewlines: true }) || undefined
        : undefined;
    const shift = await forceEndShiftById(shiftId, notes);
    res.json({ shift });
  } catch (error) {
    if (error instanceof ShiftNotFoundError) {
      res.status(404).json({ error: error.message });
      return;
    }
    if (error instanceof ShiftConflictError) {
      res.status(409).json({ error: error.message });
      return;
    }
    next(error);
  }
});

router.get("/staff/users/:userId/revenue-profile", requireOwner(), async (req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const userId = String(req.params.userId || "").trim();
    if (!userId) {
      res.status(400).json({ error: "معرف الموظف مطلوب" });
      return;
    }
    const timeframe = typeof req.query.timeframe === "string" && req.query.timeframe.trim()
      ? req.query.timeframe.trim()
      : "all";
    if (!VALID_ANALYTICS_TIMEFRAMES.has(timeframe)) {
      res.status(400).json({ error: "نطاق الموعد غير صالح" });
      return;
    }
    const date = typeof req.query.date === "string" && req.query.date.trim() ? req.query.date.trim() : undefined;
    if (date && !STRICT_ISO_DATE_REGEX.test(date)) {
      res.status(400).json({ error: "صيغة التاريخ غير صالحة" });
      return;
    }
    const profile = await getEmployeeRevenueProfile(userId, { timeframe, date });
    res.json(profile);
  } catch (error) {
    if (error instanceof EmployeeNotFoundError) {
      res.status(404).json({ error: error.message });
      return;
    }
    next(error);
  }
});

export default router;
