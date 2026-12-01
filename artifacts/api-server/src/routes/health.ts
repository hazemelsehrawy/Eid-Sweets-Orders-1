import { Router, type IRouter } from "express";
import { HealthCheckResponse } from "@workspace/api-zod";
import { db } from "@workspace/db";
import { categoriesTable, ordersTable } from "@workspace/db/schema";
import { sql } from "drizzle-orm";
import { getAuthenticatedUser, isOwner } from "../services/staff-auth.service";

const router: IRouter = Router();

router.get("/healthz", (_req, res) => {
  const data = HealthCheckResponse.parse({ status: "ok" });
  res.json(data);
});

router.get("/db-status", async (req, res) => {
  const isProd = process.env.NODE_ENV === "production";
  const dbUrl = process.env.DATABASE_URL || "";
  const isConfigured = Boolean(dbUrl);
  const authUser = await getAuthenticatedUser(req).catch(() => null);
  const isOwnerUser = Boolean(authUser && isOwner(authUser));
  const includeDetails = isOwnerUser || !isProd;

  let isConnected = false;
  let errorMsg: string | null = null;
  let categoriesCount = 0;
  let ordersCount = 0;
  let maskedHost = "";

  if (isConfigured) {
    if (includeDetails) {
      try {
        const parsed = new URL(dbUrl.replace(/^postgresql:/, "http:"));
        maskedHost = parsed.host;
      } catch {}
    }

    try {
      await db.execute(sql`SELECT 1`);
      isConnected = true;
      if (includeDetails) {
        const catRows = await db.select({ count: sql<number>`count(*)` }).from(categoriesTable);
        categoriesCount = Number(catRows[0]?.count ?? 0);
        const ordRows = await db.select({ count: sql<number>`count(*)` }).from(ordersTable);
        ordersCount = Number(ordRows[0]?.count ?? 0);
      }
    } catch (err) {
      errorMsg = (err as Error).message;
    }
  }

  if (!includeDetails) {
    res.json({
      databaseConfigured: isConfigured,
      databaseConnected: isConnected,
      status: isConnected ? "ok" : "error",
    });
    return;
  }

  res.json({
    databaseConfigured: isConfigured,
    databaseConnected: isConnected,
    databaseHost: maskedHost || (isConfigured ? "configured" : "NOT SET (Check Environment Variables)"),
    categoriesCount,
    ordersCount,
    isVercel: Boolean(process.env.VERCEL),
    error: errorMsg,
  });
});

export default router;
