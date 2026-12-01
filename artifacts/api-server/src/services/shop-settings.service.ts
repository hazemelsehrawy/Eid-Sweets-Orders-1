import { db, shopSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { ensureDatabaseSchema } from "./db-init.service";
import {
  hashPassword,
  verifyPassword,
} from "./staff-auth.service";

export const DELIVERED_OVERRIDE_KEY = "delivered_order_override_password_hash";
export const GUEST_ORDER_HOURLY_LIMIT_KEY = "guest_max_orders_per_hour_per_ip";
export const DEFAULT_GUEST_ORDERS_PER_HOUR = 4;
export const MIN_GUEST_ORDERS_PER_HOUR = 1;
export const MAX_GUEST_ORDERS_PER_HOUR = 50;

export const fallbackShopSettings = new Map<
  string,
  { value: string; updatedAt: string }
>();

export class OverrideValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OverrideValidationError";
  }
}

export class ShopSettingValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShopSettingValidationError";
  }
}

const GUEST_LIMIT_CACHE_TTL_MS = 30_000;
let cachedGuestOrderLimits: {
  value: { maxOrdersPerHourPerIp: number; maxOrdersPerDayPerIp: number; updatedAt: string | null };
  expiresAt: number;
} | null = null;

export function resetGuestOrderLimitsCache(): void {
  cachedGuestOrderLimits = null;
}

function buildGuestLimitsResponse(hourly: number, updatedAt: string | null) {
  const clamped = Math.min(MAX_GUEST_ORDERS_PER_HOUR, Math.max(MIN_GUEST_ORDERS_PER_HOUR, Math.trunc(hourly)));
  return {
    maxOrdersPerHourPerIp: clamped,
    maxOrdersPerDayPerIp: Math.max(8, clamped * 2),
    updatedAt,
  };
}

export async function getGuestOrderLimits(): Promise<{
  maxOrdersPerHourPerIp: number;
  maxOrdersPerDayPerIp: number;
  updatedAt: string | null;
}> {
  if (cachedGuestOrderLimits && Date.now() < cachedGuestOrderLimits.expiresAt) {
    return cachedGuestOrderLimits.value;
  }

  let result = buildGuestLimitsResponse(DEFAULT_GUEST_ORDERS_PER_HOUR, null);

  if (process.env.DATABASE_URL) {
    try {
      await ensureDatabaseSchema();
      const [row] = await db
        .select({
          value: shopSettingsTable.value,
          updatedAt: shopSettingsTable.updatedAt,
        })
        .from(shopSettingsTable)
        .where(eq(shopSettingsTable.key, GUEST_ORDER_HOURLY_LIMIT_KEY))
        .limit(1);

      if (row) {
        const parsed = Number(row.value);
        if (Number.isInteger(parsed) && parsed >= MIN_GUEST_ORDERS_PER_HOUR && parsed <= MAX_GUEST_ORDERS_PER_HOUR) {
          result = buildGuestLimitsResponse(
            parsed,
            row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
          );
        }
      }
      cachedGuestOrderLimits = { value: result, expiresAt: Date.now() + GUEST_LIMIT_CACHE_TTL_MS };
      return result;
    } catch (err) {
      if (!(process.env.NODE_ENV === "test" || process.env.VITEST)) {
        throw err;
      }
    }
  }

  const mem = fallbackShopSettings.get(GUEST_ORDER_HOURLY_LIMIT_KEY);
  if (mem) {
    const parsed = Number(mem.value);
    if (Number.isInteger(parsed) && parsed >= MIN_GUEST_ORDERS_PER_HOUR && parsed <= MAX_GUEST_ORDERS_PER_HOUR) {
      result = buildGuestLimitsResponse(parsed, mem.updatedAt);
    }
  }
  cachedGuestOrderLimits = { value: result, expiresAt: Date.now() + GUEST_LIMIT_CACHE_TTL_MS };
  return result;
}

export async function setGuestOrderHourlyLimit(rawLimit: unknown): Promise<{
  maxOrdersPerHourPerIp: number;
  maxOrdersPerDayPerIp: number;
  updatedAt: string;
}> {
  const numeric = typeof rawLimit === "number" ? rawLimit : Number(rawLimit);
  if (!Number.isInteger(numeric) || numeric < MIN_GUEST_ORDERS_PER_HOUR || numeric > MAX_GUEST_ORDERS_PER_HOUR) {
    throw new ShopSettingValidationError(
      `الحد الأقصى للطلبات في الساعة يجب أن يكون رقماً صحيحاً بين ${MIN_GUEST_ORDERS_PER_HOUR} و ${MAX_GUEST_ORDERS_PER_HOUR}.`,
    );
  }

  const nowDate = new Date();
  const nowIso = nowDate.toISOString();
  const response = {
    maxOrdersPerHourPerIp: numeric,
    maxOrdersPerDayPerIp: Math.max(8, numeric * 2),
    updatedAt: nowIso,
  };

  if (process.env.DATABASE_URL) {
    try {
      await ensureDatabaseSchema();
      await db
        .insert(shopSettingsTable)
        .values({
          key: GUEST_ORDER_HOURLY_LIMIT_KEY,
          value: String(numeric),
          updatedAt: nowDate,
        })
        .onConflictDoUpdate({
          target: shopSettingsTable.key,
          set: {
            value: String(numeric),
            updatedAt: nowDate,
          },
        });
      cachedGuestOrderLimits = { value: response, expiresAt: Date.now() + GUEST_LIMIT_CACHE_TTL_MS };
      return response;
    } catch (err) {
      if (!(process.env.NODE_ENV === "test" || process.env.VITEST)) {
        throw err;
      }
    }
  }

  fallbackShopSettings.set(GUEST_ORDER_HOURLY_LIMIT_KEY, {
    value: String(numeric),
    updatedAt: nowIso,
  });
  cachedGuestOrderLimits = { value: response, expiresAt: Date.now() + GUEST_LIMIT_CACHE_TTL_MS };
  return response;
}

export async function getOverridePasswordStatus(): Promise<{
  isConfigured: boolean;
  updatedAt: string | null;
}> {
  if (process.env.DATABASE_URL) {
    try {
      await ensureDatabaseSchema();
      const [row] = await db
        .select({
          updatedAt: shopSettingsTable.updatedAt,
        })
        .from(shopSettingsTable)
        .where(eq(shopSettingsTable.key, DELIVERED_OVERRIDE_KEY))
        .limit(1);

      if (!row) {
        return { isConfigured: false, updatedAt: null };
      }
      return {
        isConfigured: true,
        updatedAt:
          row.updatedAt instanceof Date
            ? row.updatedAt.toISOString()
            : String(row.updatedAt),
      };
    } catch (err) {
      if (!(process.env.NODE_ENV === "test" || process.env.VITEST)) {
        throw err;
      }
    }
  }

  const mem = fallbackShopSettings.get(DELIVERED_OVERRIDE_KEY);
  return {
    isConfigured: Boolean(mem?.value),
    updatedAt: mem?.updatedAt ?? null,
  };
}

export async function setOverridePassword(rawPassword: string): Promise<{
  isConfigured: true;
  updatedAt: string;
}> {
  const cleaned = String(rawPassword ?? "").trim();
  if (cleaned.length < 6 || cleaned.length > 64) {
    throw new OverrideValidationError(
      "كلمة مرور التعديل يجب أن تكون بين 6 و 64 حرفاً أو رقماً",
    );
  }

  const hashed = hashPassword(cleaned);
  const nowDate = new Date();
  const nowIso = nowDate.toISOString();

  if (process.env.DATABASE_URL) {
    try {
      await ensureDatabaseSchema();
      await db
        .insert(shopSettingsTable)
        .values({
          key: DELIVERED_OVERRIDE_KEY,
          value: hashed,
          updatedAt: nowDate,
        })
        .onConflictDoUpdate({
          target: shopSettingsTable.key,
          set: {
            value: hashed,
            updatedAt: nowDate,
          },
        });
      return { isConfigured: true, updatedAt: nowIso };
    } catch (err) {
      if (!(process.env.NODE_ENV === "test" || process.env.VITEST)) {
        throw err;
      }
    }
  }

  fallbackShopSettings.set(DELIVERED_OVERRIDE_KEY, {
    value: hashed,
    updatedAt: nowIso,
  });
  return { isConfigured: true, updatedAt: nowIso };
}

export async function clearOverridePassword(): Promise<{
  isConfigured: false;
  updatedAt: null;
}> {
  if (process.env.DATABASE_URL) {
    try {
      await ensureDatabaseSchema();
      await db
        .delete(shopSettingsTable)
        .where(eq(shopSettingsTable.key, DELIVERED_OVERRIDE_KEY));
      return { isConfigured: false, updatedAt: null };
    } catch (err) {
      if (!(process.env.NODE_ENV === "test" || process.env.VITEST)) {
        throw err;
      }
    }
  }

  fallbackShopSettings.delete(DELIVERED_OVERRIDE_KEY);
  return { isConfigured: false, updatedAt: null };
}

export type OverrideVerificationResult =
  | { ok: true }
  | {
      ok: false;
      code:
        | "OVERRIDE_NOT_CONFIGURED"
        | "OVERRIDE_PASSWORD_REQUIRED"
        | "OVERRIDE_PASSWORD_INVALID";
      error: string;
    };

export async function verifyCollectedOrderOverride(
  rawPassword: string | undefined,
  txExecutor?: Pick<typeof db, "select">,
): Promise<OverrideVerificationResult> {
  let storedHash: string | null = null;

  if (process.env.DATABASE_URL) {
    try {
      if (txExecutor) {
        const [row] = await txExecutor
          .select({ value: shopSettingsTable.value })
          .from(shopSettingsTable)
          .where(eq(shopSettingsTable.key, DELIVERED_OVERRIDE_KEY))
          .limit(1);
        storedHash = row?.value ?? null;
      } else {
        await ensureDatabaseSchema();
        const [row] = await db
          .select({ value: shopSettingsTable.value })
          .from(shopSettingsTable)
          .where(eq(shopSettingsTable.key, DELIVERED_OVERRIDE_KEY))
          .limit(1);
        storedHash = row?.value ?? null;
      }
    } catch (err) {
      if (!(process.env.NODE_ENV === "test" || process.env.VITEST)) {
        throw err;
      }
      storedHash = fallbackShopSettings.get(DELIVERED_OVERRIDE_KEY)?.value ?? null;
    }
  } else {
    storedHash = fallbackShopSettings.get(DELIVERED_OVERRIDE_KEY)?.value ?? null;
  }

  if (!storedHash) {
    return {
      ok: false,
      code: "OVERRIDE_NOT_CONFIGURED",
      error:
        "لم يقم مالك المحل بتعيين كلمة مرور تعديل الطلبات المستلمة بعد. تواصل مع الإدارة.",
    };
  }

  const candidate = typeof rawPassword === "string" ? rawPassword.trim() : "";
  if (!candidate) {
    return {
      ok: false,
      code: "OVERRIDE_PASSWORD_REQUIRED",
      error: "يرجى إدخال كلمة مرور المشرف لتعديل طلب تم استلامه.",
    };
  }

  if (!verifyPassword(candidate, storedHash)) {
    return {
      ok: false,
      code: "OVERRIDE_PASSWORD_INVALID",
      error: "كلمة مرور التعديل غير صحيحة.",
    };
  }

  return { ok: true };
}

export function preserveOverrideAuditLines(
  existingNotes: string | null | undefined,
  nextNotes: string | null | undefined,
): string {
  const existingLines = String(existingNotes || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("[تعديل بعد الاستلام ") && line.endsWith("]"));

  const cleanNext = String(nextNotes || "").trim();
  if (existingLines.length === 0) {
    return cleanNext;
  }

  const nextLineSet = new Set(
    cleanNext
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  );
  const missingTags = existingLines.filter((tag) => !nextLineSet.has(tag));
  if (missingTags.length === 0) {
    return cleanNext;
  }
  return cleanNext ? `${cleanNext}\n${missingTags.join("\n")}` : missingTags.join("\n");
}

export function appendOverrideAuditNote(
  existingNotes: string | null | undefined,
  actorLabel: string,
  reason?: string,
): string {
  const sanitizeAuditFragment = (val: string, maxLen: number) =>
    val
      .replace(/[\x00-\x1F\x7F\r\n\t]+/g, " ")
      .replace(/[\[\]]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, maxLen);

  const cleanActor = sanitizeAuditFragment((actorLabel || "staff").replace(/^@+/, ""), 64) || "staff";
  const cleanReason = sanitizeAuditFragment(reason || "", 200);
  const stamp = new Date().toISOString();
  const tag = cleanReason
    ? `[تعديل بعد الاستلام بواسطة @${cleanActor} — ${stamp} — السبب: ${cleanReason}]`
    : `[تعديل بعد الاستلام بواسطة @${cleanActor} — ${stamp}]`;
  const existing = (existingNotes || "").trim();
  return existing ? `${existing}\n${tag}` : tag;
}
