-- Paso 1: esquema inicial de Gestión del Negocio (viajes, compradores, presets, MacBooks, gastos, cosas sueltas, cola offline).
CREATE TABLE "buyers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "buyers_name_not_blank" CHECK (length(btrim("buyers"."name")) > 0)
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"key" text PRIMARY KEY NOT NULL,
	"request_hash" text NOT NULL,
	"response" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "loose_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trip_id" uuid,
	"name" text NOT NULL,
	"category" text,
	"quantity" integer DEFAULT 1 NOT NULL,
	"unit_cost" numeric(14, 2) NOT NULL,
	"cost_currency" text DEFAULT 'ARS' NOT NULL,
	"cost_fx" numeric(12, 4),
	"unit_sale_price_ars" numeric(14, 2),
	"sold_quantity" integer DEFAULT 0 NOT NULL,
	"bought_on" date,
	"sold_on" date,
	"buyer_id" uuid,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "loose_items_qty" CHECK ("loose_items"."quantity" >= 1 and "loose_items"."sold_quantity" between 0 and "loose_items"."quantity"),
	CONSTRAINT "loose_items_cost" CHECK ("loose_items"."unit_cost" >= 0 and ("loose_items"."unit_sale_price_ars" is null or "loose_items"."unit_sale_price_ars" >= 0)),
	CONSTRAINT "loose_items_currency_valid" CHECK ("loose_items"."cost_currency" in ('ARS', 'USD'))
);
--> statement-breakpoint
CREATE TABLE "macbook_presets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"label" text NOT NULL,
	"family" text NOT NULL,
	"screen_in" numeric(4, 1),
	"chip" text NOT NULL,
	"ram_gb" integer NOT NULL,
	"storage_gb" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "macbook_presets_sizes" CHECK ("macbook_presets"."ram_gb" > 0 and "macbook_presets"."storage_gb" > 0)
);
--> statement-breakpoint
CREATE TABLE "macbooks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trip_id" uuid NOT NULL,
	"purchase_no" integer,
	"order_id" text,
	"tracking" text,
	"name_raw" text NOT NULL,
	"preset_id" uuid,
	"mac_code" text,
	"price_usd" numeric(14, 2) NOT NULL,
	"shipping_usd" numeric(14, 2) DEFAULT '0' NOT NULL,
	"order_date" date,
	"pickup_no" text,
	"pickup_date" date,
	"expected_price_ars" numeric(14, 2),
	"sale_price_ars" numeric(14, 2),
	"sale_status" text DEFAULT 'en_stock' NOT NULL,
	"sale_date" date,
	"collection_date" date,
	"fx_purchase" numeric(12, 4),
	"fx_repurchase_usd" numeric(12, 4),
	"buyer_id" uuid,
	"notes" text,
	"dup_status" text DEFAULT 'none' NOT NULL,
	"dup_of_id" uuid,
	"source_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "macbooks_sale_status_valid" CHECK ("macbooks"."sale_status" in ('en_stock', 'reservada', 'vendida', 'fallada')),
	CONSTRAINT "macbooks_dup_status_valid" CHECK ("macbooks"."dup_status" in ('none', 'suspect', 'distinct')),
	CONSTRAINT "macbooks_amounts_valid" CHECK ("macbooks"."price_usd" >= 0 and "macbooks"."shipping_usd" >= 0 and ("macbooks"."sale_price_ars" is null or "macbooks"."sale_price_ars" >= 0)),
	CONSTRAINT "macbooks_fx_positive" CHECK (("macbooks"."fx_purchase" is null or "macbooks"."fx_purchase" > 0) and ("macbooks"."fx_repurchase_usd" is null or "macbooks"."fx_repurchase_usd" > 0))
);
--> statement-breakpoint
CREATE TABLE "sync_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"idempotency_key" text NOT NULL,
	"entity" text NOT NULL,
	"operation" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"applied_at" timestamp with time zone,
	CONSTRAINT "sync_outbox_status_valid" CHECK ("sync_outbox"."status" in ('pending', 'applied', 'failed')),
	CONSTRAINT "sync_outbox_operation_valid" CHECK ("sync_outbox"."operation" in ('create', 'update', 'delete'))
);
--> statement-breakpoint
CREATE TABLE "trip_expenses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trip_id" uuid NOT NULL,
	"kind" text DEFAULT 'obligatorio' NOT NULL,
	"concept" text NOT NULL,
	"currency" text NOT NULL,
	"amount" numeric(14, 2) NOT NULL,
	"fx" numeric(12, 4),
	"spent_on" date,
	"buyer_id" uuid,
	"allocate" boolean DEFAULT true NOT NULL,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trip_expenses_kind_valid" CHECK ("trip_expenses"."kind" in ('obligatorio', 'imprevisto', 'compra_extra')),
	CONSTRAINT "trip_expenses_currency_valid" CHECK ("trip_expenses"."currency" in ('ARS', 'USD')),
	CONSTRAINT "trip_expenses_amount_positive" CHECK ("trip_expenses"."amount" > 0),
	CONSTRAINT "trip_expenses_fx_positive" CHECK ("trip_expenses"."fx" is null or "trip_expenses"."fx" > 0)
);
--> statement-breakpoint
CREATE TABLE "trips" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"month" text NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"slots" integer DEFAULT 1 NOT NULL,
	"fx_reference" numeric(12, 4) NOT NULL,
	"status" text DEFAULT 'planificado' NOT NULL,
	"allocation_method" text DEFAULT 'equal' NOT NULL,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trips_month_format" CHECK ("trips"."month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "trips_dates_order" CHECK ("trips"."end_date" >= "trips"."start_date"),
	CONSTRAINT "trips_slots_positive" CHECK ("trips"."slots" >= 1),
	CONSTRAINT "trips_fx_positive" CHECK ("trips"."fx_reference" > 0),
	CONSTRAINT "trips_status_valid" CHECK ("trips"."status" in ('planificado', 'en_curso', 'cerrado')),
	CONSTRAINT "trips_allocation_valid" CHECK ("trips"."allocation_method" in ('equal', 'by_cost'))
);
--> statement-breakpoint
ALTER TABLE "loose_items" ADD CONSTRAINT "loose_items_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loose_items" ADD CONSTRAINT "loose_items_buyer_id_buyers_id_fk" FOREIGN KEY ("buyer_id") REFERENCES "public"."buyers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "macbooks" ADD CONSTRAINT "macbooks_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "macbooks" ADD CONSTRAINT "macbooks_preset_id_macbook_presets_id_fk" FOREIGN KEY ("preset_id") REFERENCES "public"."macbook_presets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "macbooks" ADD CONSTRAINT "macbooks_buyer_id_buyers_id_fk" FOREIGN KEY ("buyer_id") REFERENCES "public"."buyers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "macbooks" ADD CONSTRAINT "macbooks_dup_of_id_macbooks_id_fk" FOREIGN KEY ("dup_of_id") REFERENCES "public"."macbooks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_expenses" ADD CONSTRAINT "trip_expenses_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_expenses" ADD CONSTRAINT "trip_expenses_buyer_id_buyers_id_fk" FOREIGN KEY ("buyer_id") REFERENCES "public"."buyers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "buyers_name_uq" ON "buyers" USING btree (lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "macbook_presets_key_uq" ON "macbook_presets" USING btree ("key");--> statement-breakpoint
CREATE INDEX "macbooks_trip_idx" ON "macbooks" USING btree ("trip_id");--> statement-breakpoint
CREATE INDEX "macbooks_preset_idx" ON "macbooks" USING btree ("preset_id");--> statement-breakpoint
CREATE UNIQUE INDEX "macbooks_source_hash_uq" ON "macbooks" USING btree ("source_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "macbooks_trip_purchase_uq" ON "macbooks" USING btree ("trip_id","purchase_no");--> statement-breakpoint
CREATE UNIQUE INDEX "sync_outbox_key_uq" ON "sync_outbox" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "sync_outbox_status_idx" ON "sync_outbox" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "trip_expenses_trip_idx" ON "trip_expenses" USING btree ("trip_id");--> statement-breakpoint
CREATE UNIQUE INDEX "trips_code_uq" ON "trips" USING btree (lower("code"));--> statement-breakpoint
-- Catálogo inicial de compradores (editable desde la app; idempotente: no duplica si ya existen).
INSERT INTO "buyers" ("name") VALUES ('Agustín'), ('Manu'), ('Elías') ON CONFLICT DO NOTHING;
