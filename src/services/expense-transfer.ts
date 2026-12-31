import { createHash } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { expenseTransfers, idempotencyKeys, looseItems, LOOSE_STATUSES, tripExpenses, trips, type TransferMode } from "@/db/schema";
import type { AppDb } from "@/db/types";
import { traceBadge } from "@/domain/transfer";
import { getTransferSettings } from "./settings";
import { loadTripSummary, type TripSummaryView } from "./trip-summary";

export type ExpenseRow = typeof tripExpenses.$inferSelect;
export type LooseItemRow = typeof looseItems.$inferSelect;

export class ExpenseNotFoundError extends Error {
  constructor(public expenseId: string) {
    super(`El gasto ${expenseId} no existe ni fue transferido antes.`);
  }
}
/** Misma `idempotencyKey` reutilizada con otro pedido: es un bug del cliente, no un reintento. */
export class IdempotencyConflictError extends Error {
  constructor(public key: string) {
    super(`La clave de idempotencia "${key}" ya se usó con un pedido distinto.`);
  }
}

export const MoveOverrides = z
  .object({
    name: z.string().trim().min(1).max(200),
    category: z.string().trim().max(100).nullable(),
    notes: z.string().max(2000).nullable(),
    status: z.enum(LOOSE_STATUSES),
    buyerId: z.uuid().nullable(),
  })
  .partial()
  .strict();
export type MoveOverrides = z.infer<typeof MoveOverrides>;

export const MoveInput = z.object({ expenseId: z.uuid(), idempotencyKey: z.string().min(8).max(200), overrides: MoveOverrides.optional() });
export type MoveInput = z.input<typeof MoveInput>;

export interface MoveResult {
  /** `moved`: lo movió este pedido. `already_moved`: ya estaba movido (otro clic u otro dispositivo): no se duplica nada. `replayed`: misma clave reenviada. */
  outcome: "moved" | "already_moved" | "replayed";
  mode: TransferMode;
  /** Gasto original actualizado; `null` si `delete_after_move` lo eliminó. */
  expense: ExpenseRow | null;
  looseItem: LooseItemRow | null;
  /** Resumen del viaje recalculado; `null` si `transfer_recalc_mode = manual`. */
  tripSummary: TripSummaryView | null;
}

const hashRequest = (input: { expenseId: string; overrides?: MoveOverrides }) => createHash("sha256").update(JSON.stringify({ e: input.expenseId, o: Object.entries(input.overrides ?? {}).sort() })).digest("hex");

/**
 * Pasa un gasto de viaje a Cosas Sueltas, todo en UNA transacción:
 *  1. clave ya usada → devuelve la respuesta guardada (o error si el pedido es otro);
 *  2. bloquea el gasto (`FOR UPDATE`): dos clics / dos dispositivos se serializan, el segundo ve el resultado del primero;
 *  3. crea la cosa suelta copiando concepto, notas, monto y moneda, FX, comprador y fecha (con overrides opcionales);
 *  4. aplica el modo configurado y deja una fila de auditoría (`expense_transfers`) en cualquier modo;
 *  5. recalcula el resumen del viaje (si `transfer_recalc_mode = auto`).
 * Si algo falla, la transacción entera se revierte: nunca queda la cosa suelta sin cerrar el gasto, ni al revés.
 */
export async function moveTripExpenseToLooseItem(db: AppDb, rawInput: MoveInput): Promise<MoveResult> {
  const input = MoveInput.parse(rawInput);
  const requestHash = hashRequest(input);

  return db.transaction(async (tx) => {
    const [prev] = await tx.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, input.idempotencyKey));
    if (prev) {
      if (prev.requestHash !== requestHash) throw new IdempotencyConflictError(input.idempotencyKey);
      return { ...(prev.response as MoveResult), outcome: "replayed" as const };
    }

    const finish = async (result: MoveResult) => {
      await tx.insert(idempotencyKeys).values({ key: input.idempotencyKey, requestHash, response: result }).onConflictDoNothing();
      return result;
    };

    const settings = await getTransferSettings(tx);
    const [expense] = await tx.select().from(tripExpenses).where(eq(tripExpenses.id, input.expenseId)).for("update");

    // Ya movido (o borrado por `delete_after_move`): se responde con lo que ya existe, sin crear nada.
    if (!expense || expense.status !== "active") {
      const [log] = await tx.select().from(expenseTransfers).where(eq(expenseTransfers.sourceExpenseId, input.expenseId));
      if (!log) {
        if (!expense) throw new ExpenseNotFoundError(input.expenseId);
        throw new Error(`El gasto ${input.expenseId} está "${expense.status}" pero no tiene registro de traslado (datos inconsistentes).`);
      }
      const [item] = log.looseItemId ? await tx.select().from(looseItems).where(eq(looseItems.id, log.looseItemId)) : [];
      return finish({
        outcome: "already_moved",
        mode: log.mode,
        expense: expense ?? null,
        looseItem: item ?? null,
        tripSummary: settings.transfer_recalc_mode === "auto" ? await loadTripSummary(tx, log.tripId) : null,
      });
    }

    const o = input.overrides ?? {};
    const isUsd = expense.currency === "USD";
    const [trip] = await tx.select({ fxReference: trips.fxReference }).from(trips).where(eq(trips.id, expense.tripId));
    const fxUsed = isUsd ? (expense.fx ?? trip!.fxReference) : null; // la conversión original queda guardada
    const link = settings.transfer_include_trip_link;

    const [looseItem] = await tx
      .insert(looseItems)
      .values({
        name: o.name ?? expense.concept,
        category: o.category ?? null,
        quantity: 1,
        unitCost: expense.amount,
        costCurrency: expense.currency,
        costFx: fxUsed,
        amountUsd: isUsd ? expense.amount : null,
        fxAtCreation: fxUsed,
        boughtOn: expense.spentOn,
        buyerId: o.buyerId !== undefined ? o.buyerId : expense.buyerId,
        notes: o.notes !== undefined ? o.notes : expense.notes,
        status: o.status ?? settings.transfer_default_status,
        originType: "trip_expense_transfer",
        tripId: link ? expense.tripId : null,
        sourceTripId: link ? expense.tripId : null,
        sourceTripExpenseId: link ? expense.id : null,
      })
      .returning();
    if (!looseItem) throw new Error("No se pudo crear la cosa suelta.");

    // Auditoría mínima en TODOS los modos (en `delete_after_move` es lo único que queda del gasto).
    await tx.insert(expenseTransfers).values({
      sourceExpenseId: expense.id,
      tripId: expense.tripId,
      looseItemId: looseItem.id,
      mode: settings.expense_transfer_mode,
      idempotencyKey: input.idempotencyKey,
      snapshot: expense,
    });

    let updated: ExpenseRow | null = null;
    if (settings.expense_transfer_mode === "delete_after_move") {
      await tx.delete(tripExpenses).where(eq(tripExpenses.id, expense.id));
    } else {
      const now = new Date().toISOString();
      [updated = null] = await tx
        .update(tripExpenses)
        .set({
          // archive_exclude → oculto ("archived"); keep_reference_only → visible como "Transferido" con efecto 0 ("moved_to_loose").
          status: settings.expense_transfer_mode === "archive_exclude" ? "archived" : "moved_to_loose",
          movedToLooseItemId: looseItem.id,
          movedAt: now,
          updatedAt: now,
        })
        .where(eq(tripExpenses.id, expense.id))
        .returning();
    }

    return finish({
      outcome: "moved",
      mode: settings.expense_transfer_mode,
      expense: updated,
      looseItem,
      tripSummary: settings.transfer_recalc_mode === "auto" ? await loadTripSummary(tx, expense.tripId) : null,
    });
  });
}

/** Cosas Sueltas con su etiqueta de trazabilidad ("Desde Viaje V4"). */
export async function listLooseItems(db: AppDb) {
  const rows = await db
    .select({ item: looseItems, sourceTripCode: trips.code })
    .from(looseItems)
    .leftJoin(trips, eq(trips.id, looseItems.sourceTripId))
    .orderBy(desc(looseItems.createdAt));
  return rows.map(({ item, sourceTripCode }) => ({ ...item, sourceTripCode, badge: traceBadge({ originType: item.originType, sourceTripCode }) }));
}

/** Historial de traslados de un viaje (incluye los de `delete_after_move`, donde el gasto ya no existe). */
export async function listExpenseTransfers(db: AppDb, tripId: string) {
  return db.select().from(expenseTransfers).where(eq(expenseTransfers.tripId, tripId)).orderBy(desc(expenseTransfers.createdAt));
}
