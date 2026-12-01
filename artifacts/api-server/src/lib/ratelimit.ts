import net from "node:net";
import type { Request, Response, NextFunction, RequestHandler } from "express";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

export type RateLimitKind = "general" | "sensitive" | "order_hourly" | "order_daily";

export interface RateLimitResult {
  success: boolean;
  limit: number;
  remaining: number;
  reset: number;
  retryAfterSeconds: number;
}

const LIMITS: Record<
  RateLimitKind,
  { maxRequests: number; windowMs: number; windowStr: "10 s" | "60 s" | "1 h" | "24 h"; prefix: string }
> = {
  general: { maxRequests: 30, windowMs: 10_000, windowStr: "10 s", prefix: "rl:general" },
  sensitive: { maxRequests: 5, windowMs: 60_000, windowStr: "60 s", prefix: "rl:sensitive" },
  order_hourly: { maxRequests: 4, windowMs: 60 * 60 * 1000, windowStr: "1 h", prefix: "rl:order-hourly" },
  order_daily: { maxRequests: 8, windowMs: 24 * 60 * 60 * 1000, windowStr: "24 h", prefix: "rl:order-daily" },
};

const MAX_FALLBACK_ENTRIES = 10_000;
const UPSTASH_RETRY_BACKOFF_MS = 60_000;
const memoryFallbackStore = new Map<string, number[]>();

let missingEnvWarned = false;
let upstashErrorWarned = false;
let upstashInitRetryAfter = 0;
let cachedUpstashRedis: Redis | null | undefined;
const cachedUpstashLimiters = new Map<string, Ratelimit>();

function isTestEnv(): boolean {
  return process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
}

function normalizeCandidateIp(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^::ffff:/i, "");
  if (!trimmed || trimmed.length > 64) return null;
  return net.isIP(trimmed) ? trimmed : null;
}

/**
 * Extracts the client IP safely: trusts `x-real-ip` ONLY when explicitly behind
 * Vercel or TRUST_X_REAL_IP=true; otherwise prefers Express's trust-proxy `req.ip`,
 * falling back to validated rightmost XFF / socket IP.
 */
export function extractClientIp(req: Request): string {
  if (process.env.VERCEL || process.env.TRUST_X_REAL_IP === "true") {
    const realIp = normalizeCandidateIp(
      Array.isArray(req.headers["x-real-ip"]) ? req.headers["x-real-ip"][0] : req.headers["x-real-ip"],
    );
    if (realIp) return realIp;
  }

  const expressIp = normalizeCandidateIp(req.ip);
  if (expressIp) return expressIp;

  const xff = req.headers["x-forwarded-for"];
  const rawXff = Array.isArray(xff) ? xff[xff.length - 1] : typeof xff === "string" ? xff.split(",").pop() : undefined;
  const xffIp = normalizeCandidateIp(rawXff);
  if (xffIp) return xffIp;

  return normalizeCandidateIp(req.socket?.remoteAddress) || "unknown";
}

function getUpstashLimiter(kind: RateLimitKind, maxRequestsOverride?: number): Ratelimit | null {
  const cfg = LIMITS[kind];
  const effectiveMax =
    maxRequestsOverride !== undefined && Number.isInteger(maxRequestsOverride) && maxRequestsOverride > 0
      ? maxRequestsOverride
      : cfg.maxRequests;
  const cacheKey = `${kind}:${effectiveMax}`;

  const existing = cachedUpstashLimiters.get(cacheKey);
  if (existing) {
    return existing;
  }

  if (cachedUpstashRedis === null && Date.now() < upstashInitRetryAfter) {
    return null;
  }

  if (!cachedUpstashRedis) {
    const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
    const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();

    if (!url || !token) {
      if (!missingEnvWarned && !isTestEnv()) {
        missingEnvWarned = true;
        console.warn(
          "⚠️ [RATE LIMIT NOTICE]: UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN not set. Falling back to per-instance in-memory rate limiting.",
        );
      }
      cachedUpstashRedis = null;
      upstashInitRetryAfter = Number.MAX_SAFE_INTEGER;
      return null;
    }

    try {
      cachedUpstashRedis = new Redis({ url, token });
      upstashInitRetryAfter = 0;
    } catch (err) {
      if (!upstashErrorWarned) {
        upstashErrorWarned = true;
        console.warn("⚠️ [RATE LIMIT NOTICE]: Failed to initialize Upstash Redis client, using memory fallback:", (err as Error).message);
      }
      cachedUpstashRedis = null;
      upstashInitRetryAfter = Date.now() + UPSTASH_RETRY_BACKOFF_MS;
      return null;
    }
  }

  const limiter = new Ratelimit({
    redis: cachedUpstashRedis,
    limiter: Ratelimit.slidingWindow(effectiveMax, cfg.windowStr),
    prefix: cfg.prefix,
    analytics: false,
  });
  cachedUpstashLimiters.set(cacheKey, limiter);
  return limiter;
}

function getBucketWindowMs(fullKey: string): number {
  const prefix = fullKey.split(":")[0] as RateLimitKind;
  return LIMITS[prefix]?.windowMs ?? 120_000;
}

function pruneMemoryFallback(now: number) {
  if (memoryFallbackStore.size <= MAX_FALLBACK_ENTRIES) return;
  for (const [k, timestamps] of memoryFallbackStore.entries()) {
    const latest = timestamps[timestamps.length - 1] ?? 0;
    if (now - latest > getBucketWindowMs(k)) {
      memoryFallbackStore.delete(k);
    }
  }
  if (memoryFallbackStore.size > MAX_FALLBACK_ENTRIES) {
    const iter = memoryFallbackStore.keys();
    while (memoryFallbackStore.size > MAX_FALLBACK_ENTRIES / 2) {
      const next = iter.next();
      if (next.done) break;
      memoryFallbackStore.delete(next.value);
    }
  }
}

function checkMemoryFallback(
  kind: RateLimitKind,
  key: string,
  maxRequestsOverride?: number,
): RateLimitResult {
  const cfg = LIMITS[kind];
  const effectiveMax =
    maxRequestsOverride !== undefined && Number.isInteger(maxRequestsOverride) && maxRequestsOverride > 0
      ? maxRequestsOverride
      : cfg.maxRequests;
  const now = Date.now();
  pruneMemoryFallback(now);

  const fullKey = `${kind}:${key}`;
  const cutoff = now - cfg.windowMs;
  const recent = (memoryFallbackStore.get(fullKey) || []).filter((ts) => ts > cutoff);

  if (recent.length >= effectiveMax) {
    const oldest = recent[0] ?? now;
    const reset = oldest + cfg.windowMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((reset - now) / 1000));
    memoryFallbackStore.set(fullKey, recent);
    return {
      success: false,
      limit: effectiveMax,
      remaining: 0,
      reset,
      retryAfterSeconds,
    };
  }

  recent.push(now);
  memoryFallbackStore.set(fullKey, recent);
  return {
    success: true,
    limit: effectiveMax,
    remaining: Math.max(0, effectiveMax - recent.length),
    reset: now + cfg.windowMs,
    retryAfterSeconds: 0,
  };
}

/**
 * Checks distributed Upstash sliding-window rate limit when configured,
 * gracefully falling back to a bounded in-memory sliding window otherwise.
 */
export async function checkDistributedRateLimit(
  kind: RateLimitKind,
  identifier: string,
  maxRequestsOverride?: number,
): Promise<RateLimitResult> {
  const limiter = getUpstashLimiter(kind, maxRequestsOverride);
  if (!limiter) {
    return checkMemoryFallback(kind, identifier, maxRequestsOverride);
  }

  try {
    const res = await limiter.limit(identifier);
    const now = Date.now();
    const retryAfterSeconds = res.success
      ? 0
      : Math.max(1, Math.ceil((res.reset - now) / 1000));
    return {
      success: res.success,
      limit: res.limit,
      remaining: res.remaining,
      reset: res.reset,
      retryAfterSeconds,
    };
  } catch (err) {
    if (!upstashErrorWarned && !isTestEnv()) {
      upstashErrorWarned = true;
      console.warn("⚠️ [RATE LIMIT NOTICE]: Upstash check failed, falling back to memory:", (err as Error).message);
    }
    return checkMemoryFallback(kind, identifier, maxRequestsOverride);
  }
}

export function resetMemoryRateLimitStore(): void {
  memoryFallbackStore.clear();
  cachedUpstashLimiters.clear();
  cachedUpstashRedis = undefined;
  upstashInitRetryAfter = 0;
}

export function applyRateLimitHeaders(res: Response, result: RateLimitResult): void {
  res.setHeader("X-RateLimit-Limit", String(result.limit));
  res.setHeader("X-RateLimit-Remaining", String(Math.max(0, result.remaining)));
  res.setHeader("X-RateLimit-Reset", String(Math.ceil(result.reset / 1000)));
  if (!result.success) {
    res.setHeader("Retry-After", String(result.retryAfterSeconds));
  }
}

export function shouldEnforceInCurrentRequest(req: Request): boolean {
  if (!isTestEnv()) return true;
  return req.headers["x-test-enforce-ratelimit"] === "1";
}

/** General API limiter: 30 requests / 10 seconds per IP */
export const generalRateLimitMiddleware: RequestHandler = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  if (!shouldEnforceInCurrentRequest(req)) {
    next();
    return;
  }
  const ip = extractClientIp(req);
  const result = await checkDistributedRateLimit("general", `ip:${ip}`);
  applyRateLimitHeaders(res, result);
  if (!result.success) {
    res.status(429).json({
      error: "تم إرسال طلبات كثيرة جداً في وقت قصير. يرجى الانتظار بضع ثوانٍ والمحاولة مجدداً.",
    });
    return;
  }
  next();
};

/** Sensitive endpoint limiter: 5 requests / minute per IP + route scope */
export function sensitiveRateLimitMiddleware(scope: string): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (!shouldEnforceInCurrentRequest(req)) {
      next();
      return;
    }
    const ip = extractClientIp(req);
    const result = await checkDistributedRateLimit("sensitive", `${scope}:${ip}`);
    applyRateLimitHeaders(res, result);
    if (!result.success) {
      res.status(429).json({
        error: "تجاوزت الحد المسموح من المحاولات. يرجى الانتظار دقيقة واحدة قبل إعادة المحاولة.",
      });
      return;
    }
    next();
  };
}
