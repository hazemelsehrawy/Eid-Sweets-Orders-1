import { db, shopSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { ensureDatabaseSchema } from "./db-init.service";
import {
  hashPassword,
  verifyPassword,
} from "./staff-auth.service";

export const DELIVERED_OVERRIDE_KEY = "delivered_order_override_password_hash";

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
