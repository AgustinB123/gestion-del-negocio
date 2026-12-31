import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { boolean, check, date, index, integer, jsonb, numeric, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });
/** Dinero: `numeric` exacto (nunca float). Drizzle lo entrega como string; el dominio lo convierte con `toNum`. */
const money = (name: string) => numeric(name, { precision: 14, scale: 2, mode: "string" });
const fx = (name: string) => numeric(name, { precision: 12, scale: 4, mode: "string" });
const day = (name: string) => date(name, { mode: "string" });

export const SALE_STATUSES = ["en_stock", "reservada", "vendida", "fallada"] as const;
export type SaleStatus = (typeof SALE_STATUSES)[number];
export const TRIP_STATUSES = ["planificado", "en_curso", "cerrado"] as const;
export const ALLOCATION_METHODS = ["equal", "by_cost"] as const;
export type AllocationMethod = (typeof ALLOCATION_METHODS)[number];
export const EXPENSE_KINDS = ["obligatorio", "imprevisto", "compra_extra"] as const;
export type ExpenseKind = (typeof EXPENSE_KINDS)[number];
/** `active` cuenta en el viaje; `moved_to_loose` (visible como "Transferido") y `archived` (oculto) quedan fuera de todo cálculo. */
export const EXPENSE_STATUSES = ["active", "moved_to_loose", "archived"] as const;
export type ExpenseStatus = (typeof EXPENSE_STATUSES)[number];
export const LOOSE_STATUSES = ["en_prueba", "vendiendo", "descartado"] as const;
export type LooseStatus = (typeof LOOSE_STATUSES)[number];
export const LOOSE_ORIGINS = ["manual", "import", "trip_expense_transfer"] as const;
export type LooseOrigin = (typeof LOOSE_ORIGINS)[number];
export const TRANSFER_MODES = ["archive_exclude", "delete_after_move", "keep_reference_only"] as const;
export type TransferMode = (typeof TRANSFER_MODES)[number];
export const OUTBOX_OPERATIONS = ["create", "update", "delete", "MOVE_TRIP_EXPENSE_TO_LOOSE_ITEM"] as const;
export type OutboxOperation = (typeof OUTBOX_OPERATIONS)[number];

/** Valores como literales (en un CHECK no se admiten parámetros). Solo recibe constantes del código, nunca entrada de usuario. */
const inList = (col: unknown, values: readonly string[]) => sql`${col} in (${sql.raw(values.map((v) => `'${v.replace(/'/g, "''")}'`).join(", "))})`;

/** Quién compró / con qué tarjeta. Catálogo editable: se archiva, no se borra (los equipos viejos lo siguen citando). */
export const buyers = pgTable(
  "buyers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    archivedAt: ts("archived_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("buyers_name_uq").on(sql`lower(${t.name})`), check("buyers_name_not_blank", sql`length(btrim(${t.name})) > 0`)],
);

/** Un viaje a comprar equipos. `fx_reference` = dólar de referencia (ARS por USD) para lo que no tenga FX propio. */
export const trips = pgTable(
  "trips",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** "V1".."V5": lo usa el importador para ubicar cada fila. */
    code: text("code").notNull(),
    /** YYYY-MM */
    month: text("month").notNull(),
    startDate: day("start_date").notNull(),
    endDate: day("end_date").notNull(),
    /** Cupos / cantidad de equipos que se planeó traer. */
    slots: integer("slots").notNull().default(1),
    fxReference: fx("fx_reference").notNull(),
    status: text("status").notNull().default("planificado"),
    /** Cómo se reparten los gastos del viaje entre los equipos: partes iguales o proporcional al costo. */
    allocationMethod: text("allocation_method").$type<AllocationMethod>().notNull().default("equal"),
    notes: text("notes"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("trips_code_uq").on(sql`lower(${t.code})`),
    check("trips_month_format", sql`${t.month} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
    check("trips_dates_order", sql`${t.endDate} >= ${t.startDate}`),
    check("trips_slots_positive", sql`${t.slots} >= 1`),
    check("trips_fx_positive", sql`${t.fxReference} > 0`),
    check("trips_status_valid", inList(t.status, TRIP_STATUSES)),
    check("trips_allocation_valid", inList(t.allocationMethod, ALLOCATION_METHODS)),
  ],
);

/** Configuración normalizada para agrupar equipos iguales (ej. MBP 14" M1 Pro 16/512). `key` es único y estable. */
export const macbookPresets = pgTable(
  "macbook_presets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    key: text("key").notNull(),
    label: text("label").notNull(),
    family: text("family").notNull(),
    screenIn: numeric("screen_in", { precision: 4, scale: 1, mode: "string" }),
    chip: text("chip").notNull(),
    ramGb: integer("ram_gb").notNull(),
    storageGb: integer("storage_gb").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("macbook_presets_key_uq").on(t.key), check("macbook_presets_sizes", sql`${t.ramGb} > 0 and ${t.storageGb} > 0`)],
);

export const macbooks = pgTable(
  "macbooks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "restrict" }),
    /** Número de compra dentro del viaje (planilla). */
    purchaseNo: integer("purchase_no"),
    orderId: text("order_id"),
    tracking: text("tracking"),
    nameRaw: text("name_raw").notNull(),
    presetId: uuid("preset_id").references(() => macbookPresets.id, { onDelete: "set null" }),
    macCode: text("mac_code"),
    priceUsd: money("price_usd").notNull(),
    shippingUsd: money("shipping_usd").notNull().default("0"),
    orderDate: day("order_date"),
    pickupNo: text("pickup_no"),
    pickupDate: day("pickup_date"),
    expectedPriceArs: money("expected_price_ars"),
    salePriceArs: money("sale_price_ars"),
    saleStatus: text("sale_status").$type<SaleStatus>().notNull().default("en_stock"),
    saleDate: day("sale_date"),
    collectionDate: day("collection_date"),
    /** ARS por USD al comprar. Si falta, las fórmulas usan `trips.fx_reference` y lo dejan indicado. */
    fxPurchase: fx("fx_purchase"),
    /** ARS por USD al recomprar dólares con lo cobrado (para medir el resultado en USD). */
    fxRepurchaseUsd: fx("fx_repurchase_usd"),
    buyerId: uuid("buyer_id").references(() => buyers.id, { onDelete: "set null" }),
    notes: text("notes"),
    /** Posible duplicado (p. ej. entre el viaje 4 y el 5): se marca para revisar, nunca se borra solo. */
    dupStatus: text("dup_status").notNull().default("none"),
    dupOfId: uuid("dup_of_id").references((): AnyPgColumn => macbooks.id, { onDelete: "set null" }),
    /** Huella de la fila importada: re-importar la misma planilla no duplica nada. */
    sourceHash: text("source_hash"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("macbooks_trip_idx").on(t.tripId),
    index("macbooks_preset_idx").on(t.presetId),
    uniqueIndex("macbooks_source_hash_uq").on(t.sourceHash),
    uniqueIndex("macbooks_trip_purchase_uq").on(t.tripId, t.purchaseNo),
    check("macbooks_sale_status_valid", inList(t.saleStatus, SALE_STATUSES)),
    check("macbooks_dup_status_valid", inList(t.dupStatus, ["none", "suspect", "distinct"])),
    check("macbooks_amounts_valid", sql`${t.priceUsd} >= 0 and ${t.shippingUsd} >= 0 and (${t.salePriceArs} is null or ${t.salePriceArs} >= 0)`),
    check("macbooks_fx_positive", sql`(${t.fxPurchase} is null or ${t.fxPurchase} > 0) and (${t.fxRepurchaseUsd} is null or ${t.fxRepurchaseUsd} > 0)`),
  ],
);

/** Gastos del viaje. Los `compra_extra` (compras boludas) quedan vinculadas al viaje pero fuera del prorrateo por defecto. */
export const tripExpenses = pgTable(
  "trip_expenses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),
    kind: text("kind").$type<ExpenseKind>().notNull().default("obligatorio"),
    concept: text("concept").notNull(),
    currency: text("currency").$type<"ARS" | "USD">().notNull(),
    amount: money("amount").notNull(),
    /** ARS por USD de este gasto (solo si es USD); si falta se usa el dólar de referencia del viaje. */
    fx: fx("fx"),
    spentOn: day("spent_on"),
    buyerId: uuid("buyer_id").references(() => buyers.id, { onDelete: "set null" }),
    /** ¿Entra en el reparto entre equipos? Por defecto sí, salvo `compra_extra`. */
    allocate: boolean("allocate").notNull().default(true),
    notes: text("notes"),
    createdAt: ts("created_at").notNull().defaultNow(),
    /** Ciclo de vida: solo `active` entra en el prorrateo y los totales del viaje. */
    status: text("status").$type<ExpenseStatus>().notNull().default("active"),
    /** Cosa Suelta a la que se pasó (vínculo de auditoría; si se borra la cosa suelta queda en null, no se pierde el gasto). */
    movedToLooseItemId: uuid("moved_to_loose_item_id").references((): AnyPgColumn => looseItems.id, { onDelete: "set null" }),
    movedAt: ts("moved_at"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("trip_expenses_trip_idx").on(t.tripId),
    index("trip_expenses_trip_status_idx").on(t.tripId, t.status),
    check("trip_expenses_status_valid", inList(t.status, EXPENSE_STATUSES)),
    check("trip_expenses_moved_consistent", sql`${t.status} = 'active' or ${t.movedAt} is not null`),
    check("trip_expenses_kind_valid", inList(t.kind, EXPENSE_KINDS)),
    check("trip_expenses_currency_valid", inList(t.currency, ["ARS", "USD"])),
    check("trip_expenses_amount_positive", sql`${t.amount} > 0`),
    check("trip_expenses_fx_positive", sql`${t.fx} is null or ${t.fx} > 0`),
  ],
);

/** Módulo "Cosas Sueltas": plantas, rompecabezas, pilas, auriculares, ropa, fundas… con un ROI simple. */
export const looseItems = pgTable(
  "loose_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tripId: uuid("trip_id").references(() => trips.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    category: text("category"),
    quantity: integer("quantity").notNull().default(1),
    /** Costo por unidad en `cost_currency`. */
    unitCost: money("unit_cost").notNull(),
    costCurrency: text("cost_currency").$type<"ARS" | "USD">().notNull().default("ARS"),
    costFx: fx("cost_fx"),
    /** Precio de venta por unidad en ARS y cuántas se vendieron. */
    unitSalePriceArs: money("unit_sale_price_ars"),
    soldQuantity: integer("sold_quantity").notNull().default(0),
    boughtOn: day("bought_on"),
    soldOn: day("sold_on"),
    buyerId: uuid("buyer_id").references(() => buyers.id, { onDelete: "set null" }),
    notes: text("notes"),
    status: text("status").$type<LooseStatus>().notNull().default("en_prueba"),
    /** De dónde salió: carga manual, importación o traslado desde un gasto de viaje. */
    originType: text("origin_type").$type<LooseOrigin>().notNull().default("manual"),
    /** Trazabilidad ("Desde Viaje V4"). Sin FK al gasto a propósito: el gasto puede borrarse (`delete_after_move`) y el rastro sigue. */
    sourceTripId: uuid("source_trip_id").references(() => trips.id, { onDelete: "set null" }),
    sourceTripExpenseId: uuid("source_trip_expense_id"),
    /** Conversión original, para no perderla: monto en USD y dólar vigente al crear (null si el gasto era en ARS). */
    amountUsd: money("amount_usd"),
    fxAtCreation: fx("fx_at_creation"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("loose_items_source_trip_idx").on(t.sourceTripId),
    /** Un gasto nunca genera dos cosas sueltas (última defensa contra el doble clic / dos dispositivos). */
    uniqueIndex("loose_items_source_expense_uq").on(t.sourceTripExpenseId).where(sql`${t.sourceTripExpenseId} is not null`),
    check("loose_items_status_valid", inList(t.status, LOOSE_STATUSES)),
    check("loose_items_origin_valid", inList(t.originType, LOOSE_ORIGINS)),
    check("loose_items_qty", sql`${t.quantity} >= 1 and ${t.soldQuantity} between 0 and ${t.quantity}`),
    check("loose_items_cost", sql`${t.unitCost} >= 0 and (${t.unitSalePriceArs} is null or ${t.unitSalePriceArs} >= 0)`),
    check("loose_items_currency_valid", inList(t.costCurrency, ["ARS", "USD"])),
  ],
);

/** Dedupe de pedidos reintentados (cola offline): la misma clave devuelve la respuesta guardada. */
export const idempotencyKeys = pgTable("idempotency_keys", {
  key: text("key").primaryKey(),
  requestHash: text("request_hash").notNull(),
  response: jsonb("response"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/** Operaciones enviadas por la cola offline del cliente, con su estado de aplicación. */
export const syncOutbox = pgTable(
  "sync_outbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    idempotencyKey: text("idempotency_key").notNull(),
    entity: text("entity").notNull(),
    operation: text("operation").notNull(),
    payload: jsonb("payload").notNull(),
    /** Resultado de aplicarla en el servidor (incluye `outcome` y, si hubo conflicto, cómo se resolvió). */
    result: jsonb("result"),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    createdAt: ts("created_at").notNull().defaultNow(),
    appliedAt: ts("applied_at"),
  },
  (t) => [
    uniqueIndex("sync_outbox_key_uq").on(t.idempotencyKey),
    index("sync_outbox_status_idx").on(t.status, t.createdAt),
    check("sync_outbox_status_valid", inList(t.status, ["pending", "applied", "failed"])),
    check("sync_outbox_operation_valid", inList(t.operation, OUTBOX_OPERATIONS)),
  ],
);

/** Ajustes de la app (clave → valor JSON). Las claves y sus valores válidos se validan en `src/services/settings.ts`. */
export const appSettings = pgTable("app_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/**
 * Auditoría de cada traslado gasto → cosa suelta. Una fila por gasto (único): sirve de historial y de idempotencia
 * incluso con `delete_after_move`, cuando el gasto original ya no existe. `snapshot` guarda el gasto tal como era.
 */
export const expenseTransfers = pgTable(
  "expense_transfers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sourceExpenseId: uuid("source_expense_id").notNull(),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "restrict" }),
    looseItemId: uuid("loose_item_id").references(() => looseItems.id, { onDelete: "set null" }),
    mode: text("mode").$type<TransferMode>().notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    snapshot: jsonb("snapshot").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("expense_transfers_expense_uq").on(t.sourceExpenseId),
    index("expense_transfers_trip_idx").on(t.tripId),
    check("expense_transfers_mode_valid", inList(t.mode, TRANSFER_MODES)),
  ],
);
