import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const categoryUnitEnum = pgEnum("category_unit", [
  "kilo",
  "half_kilo",
  "quarter_kilo",
  "box",
  "piece",
  "amount",
]);
export const orderStatusEnum = pgEnum("order_status", [
  "pending",
  "accepted",
  "rejected",
  "preparing",
  "ready",
  "delivered",
]);
export const orderCreatedByEnum = pgEnum("order_created_by", ["guest", "admin"]);

export const categoriesTable = pgTable(
  "categories",
  {
    id: serial("id").primaryKey(),
    name: varchar("name", { length: 160 }).notNull(),
    unit: categoryUnitEnum("unit").notNull(),
    pricePerUnit: numeric("price_per_unit", { precision: 10, scale: 2 }).notNull(),
    stockQuantity: numeric("stock_quantity", { precision: 10, scale: 2 }).notNull().default("0"),
    lowStockThreshold: numeric("low_stock_threshold", { precision: 10, scale: 2 }).notNull().default("5"),
    imageUrl: text("image_url"),
    halfKiloPrice: numeric("half_kilo_price", { precision: 10, scale: 2 }),
    halfKiloStock: numeric("half_kilo_stock", { precision: 10, scale: 2 }).notNull().default("0"),
    halfKiloThreshold: numeric("half_kilo_threshold", { precision: 10, scale: 2 }).notNull().default("5"),
    quarterKiloEnabled: boolean("quarter_kilo_enabled").notNull().default(false),
    quarterKiloPrice: numeric("quarter_kilo_price", { precision: 10, scale: 2 }),
    quarterKiloStock: numeric("quarter_kilo_stock", { precision: 10, scale: 2 }).notNull().default("0"),
    quarterKiloThreshold: numeric("quarter_kilo_threshold", { precision: 10, scale: 2 }).notNull().default("5"),
    isActive: boolean("is_active").notNull().default(true),
  },
  (table) => [
    index("categories_is_active_idx").on(table.isActive),
    check("categories_stock_quantity_check", sql`${table.stockQuantity} >= 0`),
    check("categories_half_kilo_stock_check", sql`${table.halfKiloStock} >= 0`),
    check("categories_quarter_kilo_stock_check", sql`${table.quarterKiloStock} >= 0`),
  ],
);

export const paymentMethodEnum = pgEnum("payment_method", ["cash", "instapay", "vodafone_cash", "card"]);
export const paymentStatusEnum = pgEnum("payment_status", ["unpaid", "partially_paid", "paid"]);

export const staffShiftsTable = pgTable(
  "staff_shifts",
  {
    id: serial("id").primaryKey(),
    userId: varchar("user_id", { length: 64 }).notNull(),
    shiftDate: date("shift_date", { mode: "string" }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    status: varchar("status", { length: 16 }).notNull().default("active"),
    deliveredOrdersCount: integer("delivered_orders_count").notNull().default(0),
    deliveredRevenue: numeric("delivered_revenue", { precision: 12, scale: 2 }).notNull().default("0"),
    cashTotal: numeric("cash_total", { precision: 12, scale: 2 }).notNull().default("0"),
    instapayTotal: numeric("instapay_total", { precision: 12, scale: 2 }).notNull().default("0"),
    vodafoneCashTotal: numeric("vodafone_cash_total", { precision: 12, scale: 2 }).notNull().default("0"),
    cardTotal: numeric("card_total", { precision: 12, scale: 2 }).notNull().default("0"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("staff_shifts_user_id_idx").on(table.userId),
    index("staff_shifts_shift_date_idx").on(table.shiftDate),
    index("staff_shifts_user_status_idx").on(table.userId, table.status),
    uniqueIndex("staff_shifts_one_active_per_user_idx")
      .on(table.userId)
      .where(sql`${table.status} = 'active'`),
  ],
);

export const ordersTable = pgTable(
  "orders",
  {
    id: serial("id").primaryKey(),
    orderNumber: varchar("order_number", { length: 32 }).notNull().unique(),
    customerName: varchar("customer_name", { length: 160 }).notNull(),
    phoneNumber: varchar("phone_number", { length: 32 }).notNull(),
    pickupDate: date("pickup_date", { mode: "string" }).notNull(),
    pickupTime: varchar("pickup_time", { length: 32 }).notNull(),
    deliveryMethod: varchar("delivery_method", { length: 16 }).notNull().default("pickup"),
    deliveryAddress: text("delivery_address"),
    status: orderStatusEnum("status").notNull().default("pending"),
    notes: text("notes"),
    totalPrice: numeric("total_price", { precision: 12, scale: 2 }).notNull().default("0"),
    depositAmount: numeric("deposit_amount", { precision: 12, scale: 2 }).notNull().default("0"),
    remainingBalance: numeric("remaining_balance", { precision: 12, scale: 2 }).notNull().default("0"),
    paymentMethod: varchar("payment_method", { length: 32 }).notNull().default("cash"),
    paymentStatus: varchar("payment_status", { length: 32 }).notNull().default("unpaid"),
    createdBy: orderCreatedByEnum("created_by").notNull().default("guest"),
    deliveredByUserId: varchar("delivered_by_user_id", { length: 64 }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    shiftId: integer("shift_id").references(() => staffShiftsTable.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("orders_pickup_date_idx").on(table.pickupDate),
    index("orders_phone_number_idx").on(table.phoneNumber),
    index("orders_status_idx").on(table.status),
    index("orders_delivery_method_idx").on(table.deliveryMethod),
    index("orders_created_at_idx").on(table.createdAt),
    index("orders_status_created_at_idx").on(table.status, table.createdAt),
    index("orders_status_pickup_date_idx").on(table.status, table.pickupDate),
    index("orders_delivered_by_user_idx").on(table.deliveredByUserId),
    index("orders_shift_id_idx").on(table.shiftId),
    check("orders_total_price_check", sql`${table.totalPrice} >= 0`),
    check("orders_deposit_amount_check", sql`${table.depositAmount} >= 0`),
    check("orders_remaining_balance_check", sql`${table.remainingBalance} >= 0`),
  ],
);

export const orderItemsTable = pgTable(
  "order_items",
  {
    id: serial("id").primaryKey(),
    orderId: integer("order_id").notNull().references(() => ordersTable.id, { onDelete: "cascade" }),
    categoryId: integer("category_id").notNull().references(() => categoriesTable.id),
    categoryNameSnapshot: varchar("category_name_snapshot", { length: 160 }).notNull().default(""),
    unitPriceSnapshot: numeric("unit_price_snapshot", { precision: 10, scale: 2 }).notNull().default("0"),
    unit: varchar("unit", { length: 32 }).notNull().default("kilo"),
    quantity: numeric("quantity", { precision: 10, scale: 2 }).notNull(),
    subtotal: numeric("subtotal", { precision: 12, scale: 2 }).notNull(),
  },
  (table) => [
    index("order_items_order_id_idx").on(table.orderId),
    index("order_items_category_id_idx").on(table.categoryId),
    index("order_items_cat_unit_idx").on(table.categoryId, table.unit),
    check("order_items_quantity_check", sql`${table.quantity} > 0`),
    check("order_items_subtotal_check", sql`${table.subtotal} >= 0`),
  ],
);

export const insertCategorySchema = createInsertSchema(categoriesTable).omit({ id: true });
export const insertOrderSchema = createInsertSchema(ordersTable).omit({
  id: true,
  orderNumber: true,
  createdAt: true,
});
export const insertOrderItemSchema = createInsertSchema(orderItemsTable).omit({ id: true });

export const userRoleEnum = pgEnum("user_role", ["owner", "staff"]);
export const userStatusEnum = pgEnum("user_status", ["pending", "approved", "rejected"]);

export const usersTable = pgTable(
  "users",
  {
    id: serial("id").primaryKey(),
    username: varchar("username", { length: 64 }).notNull().unique(),
    fullName: varchar("full_name", { length: 160 }).notNull(),
    email: varchar("email", { length: 160 }),
    passwordHash: text("password_hash").notNull(),
    role: userRoleEnum("role").notNull().default("staff"),
    status: userStatusEnum("status").notNull().default("pending"),
    staffAccess: boolean("staff_access").notNull().default(false),
    permissions: jsonb("permissions").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    tokenVersion: integer("token_version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("users_username_idx").on(table.username),
    index("users_role_idx").on(table.role),
  ],
);

export const insertUserSchema = createInsertSchema(usersTable).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const shopSettingsTable = pgTable("shop_settings", {
  key: varchar("key", { length: 64 }).primaryKey(),
  value: text("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type Category = typeof categoriesTable.$inferSelect;
export type InsertCategory = z.infer<typeof insertCategorySchema>;
export type Order = typeof ordersTable.$inferSelect;
export type InsertOrder = z.infer<typeof insertOrderSchema>;
export type OrderItem = typeof orderItemsTable.$inferSelect;
export type InsertOrderItem = z.infer<typeof insertOrderItemSchema>;
export type User = typeof usersTable.$inferSelect;
export type InsertUser = z.infer<typeof insertUserSchema>;
export type StaffShift = typeof staffShiftsTable.$inferSelect;
export type ShopSetting = typeof shopSettingsTable.$inferSelect;
