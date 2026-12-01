import express, { type Express } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import pinoHttp from "pino-http";
import { ZodError } from "zod";
import { clerkMiddleware } from "@clerk/express";
import { publishableKeyFromHost } from "@clerk/shared/keys";
import router from "./routes";
import { logger } from "./lib/logger";
import {
  CLERK_PROXY_PATH,
  clerkProxyMiddleware,
  getClerkProxyHost,
} from "./middlewares/clerkProxyMiddleware";
import {
  apiDefaultHeadersMiddleware,
  apiBotUserAgentMiddleware,
  methodNotAllowedMiddleware,
} from "./middlewares/security";
import { generalRateLimitMiddleware } from "./lib/ratelimit";

const app: Express = express();
app.set("trust proxy", 1);

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use(CLERK_PROXY_PATH, clerkProxyMiddleware());
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(",").map((s) => s.trim().replace(/\/+$/, ""))
  : [];

const vercelProductionHost = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
const vercelHost = process.env.VERCEL_URL?.trim();

app.use(
  cors({
    credentials: true,
    origin: (origin, callback) => {
      // Allow requests with no origin (e.g. mobile apps, curl, same-origin serverless rewrites)
      if (!origin) return callback(null, true);
      const normalizedOrigin = origin.replace(/\/+$/, "");

      if (allowedOrigins.length > 0 && allowedOrigins.includes(normalizedOrigin)) {
        return callback(null, true);
      }

      try {
        const url = new URL(normalizedOrigin);

        // Local development environments (dev/test only — never in production)
        if (
          process.env.NODE_ENV !== "production" &&
          (url.hostname === "localhost" || url.hostname === "127.0.0.1")
        ) {
          return callback(null, true);
        }

        // Exact production / Vercel deployment origins for this project only
        if (
          url.protocol === "https:" &&
          ((vercelProductionHost && url.host === vercelProductionHost) ||
            (vercelHost && url.host === vercelHost) ||
            url.hostname === "fetohcookies.vercel.app")
        ) {
          return callback(null, true);
        }
      } catch {
        // invalid URL
      }

      return callback(null, false);
    },
  }),
);
app.use(express.json({ limit: "100kb" }));
app.use(express.urlencoded({ extended: true, limit: "100kb" }));
app.use(cookieParser());
if (process.env.CLERK_SECRET_KEY) {
  app.use(
    clerkMiddleware((req) => ({
      publishableKey: publishableKeyFromHost(
        getClerkProxyHost(req) ?? "",
        process.env.CLERK_PUBLISHABLE_KEY,
      ),
    })),
  );
} else {
  logger.warn("CLERK_SECRET_KEY not set. Clerk authentication disabled for development.");
}

// Security headers, bot User-Agent blocking, and distributed rate limiting on API routes
app.use(apiDefaultHeadersMiddleware);
app.use(apiBotUserAgentMiddleware);
app.use(generalRateLimitMiddleware);

// Mount router under /api AND at root / to handle both direct and stripped Vercel serverless rewrites
app.use("/api", router);
app.use(router);

// Reject unsupported HTTP methods on known API endpoints with 405, else 404
app.use(methodNotAllowedMiddleware);

// Centralized error-handling middleware
app.use(
  (
    err: unknown,
    req: express.Request,
    res: express.Response,
    _next: express.NextFunction,
  ) => {
    logger.error(
      { err, url: req.url, method: req.method },
      "Unhandled server error",
    );
    if (res.headersSent) {
      return _next(err);
    }
    if (err instanceof ZodError) {
      res.status(400).json({
        error: "بيانات الإدخال غير صالحة",
        details: process.env.NODE_ENV !== "production" ? err.issues : undefined,
      });
      return;
    }
    const errObj = err && typeof err === "object" ? (err as { type?: unknown; status?: unknown; statusCode?: unknown }) : null;
    if (errObj?.type === "entity.too.large" || errObj?.status === 413 || errObj?.statusCode === 413) {
      res.status(413).json({ error: "حجم البيانات المرسلة أكبر من الحد المسموح به." });
      return;
    }
    const hasStatusCode =
      errObj !== null &&
      "statusCode" in errObj &&
      typeof errObj.statusCode === "number";
    const statusCode = hasStatusCode
      ? (errObj.statusCode as number)
      : 500;

    const isDev = process.env.NODE_ENV !== "production";
    const message =
      statusCode < 500
        ? (err as Error).message || "Bad Request"
        : isDev && err instanceof Error
        ? err.message
        : "Internal Server Error";

    res.status(statusCode).json({ error: message });
  },
);

export default app;
