CREATE TABLE "app_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "expense_transfers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_expense_id" uuid NOT NULL,
	"trip_id" uuid NOT NULL,
	"loose_item_id" uuid,
	"mode" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "expense_transfers_mode_valid" CHECK ("expense_transfers"."mode" in ('archive_exclude', 'delete_after_move', 'keep_reference_only'))
);
--> statement-breakpoint
ALTER TABLE "sync_outbox" DROP CONSTRAINT "sync_outbox_operation_valid";--> statement-breakpoint
ALTER TABLE "loose_items" ADD COLUMN "status" text DEFAULT 'en_prueba' NOT NULL;--> statement-breakpoint
ALTER TABLE "loose_items" ADD COLUMN "origin_type" text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "loose_items" ADD COLUMN "source_trip_id" uuid;--> statement-breakpoint
ALTER TABLE "loose_items" ADD COLUMN "source_trip_expense_id" uuid;--> statement-breakpoint
ALTER TABLE "loose_items" ADD COLUMN "amount_usd" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "loose_items" ADD COLUMN "fx_at_creation" numeric(12, 4);--> statement-breakpoint
ALTER TABLE "loose_items" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "sync_outbox" ADD COLUMN "result" jsonb;--> statement-breakpoint
ALTER TABLE "trip_expenses" ADD COLUMN "status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "trip_expenses" ADD COLUMN "moved_to_loose_item_id" uuid;--> statement-breakpoint
ALTER TABLE "trip_expenses" ADD COLUMN "moved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "trip_expenses" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "expense_transfers" ADD CONSTRAINT "expense_transfers_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_transfers" ADD CONSTRAINT "expense_transfers_loose_item_id_loose_items_id_fk" FOREIGN KEY ("loose_item_id") REFERENCES "public"."loose_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "expense_transfers_expense_uq" ON "expense_transfers" USING btree ("source_expense_id");--> statement-breakpoint
CREATE INDEX "expense_transfers_trip_idx" ON "expense_transfers" USING btree ("trip_id");--> statement-breakpoint
ALTER TABLE "loose_items" ADD CONSTRAINT "loose_items_source_trip_id_trips_id_fk" FOREIGN KEY ("source_trip_id") REFERENCES "public"."trips"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_expenses" ADD CONSTRAINT "trip_expenses_moved_to_loose_item_id_loose_items_id_fk" FOREIGN KEY ("moved_to_loose_item_id") REFERENCES "public"."loose_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "loose_items_source_trip_idx" ON "loose_items" USING btree ("source_trip_id");--> statement-breakpoint
CREATE UNIQUE INDEX "loose_items_source_expense_uq" ON "loose_items" USING btree ("source_trip_expense_id") WHERE "loose_items"."source_trip_expense_id" is not null;--> statement-breakpoint
CREATE INDEX "trip_expenses_trip_status_idx" ON "trip_expenses" USING btree ("trip_id","status");--> statement-breakpoint
ALTER TABLE "loose_items" ADD CONSTRAINT "loose_items_status_valid" CHECK ("loose_items"."status" in ('en_prueba', 'vendiendo', 'descartado'));--> statement-breakpoint
ALTER TABLE "loose_items" ADD CONSTRAINT "loose_items_origin_valid" CHECK ("loose_items"."origin_type" in ('manual', 'import', 'trip_expense_transfer'));--> statement-breakpoint
ALTER TABLE "sync_outbox" ADD CONSTRAINT "sync_outbox_operation_valid" CHECK ("sync_outbox"."operation" in ('create', 'update', 'delete', 'MOVE_TRIP_EXPENSE_TO_LOOSE_ITEM'));--> statement-breakpoint
ALTER TABLE "trip_expenses" ADD CONSTRAINT "trip_expenses_status_valid" CHECK ("trip_expenses"."status" in ('active', 'moved_to_loose', 'archived'));--> statement-breakpoint
ALTER TABLE "trip_expenses" ADD CONSTRAINT "trip_expenses_moved_consistent" CHECK ("trip_expenses"."status" = 'active' or "trip_expenses"."moved_at" is not null);