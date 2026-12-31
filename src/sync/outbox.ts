import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { syncOutbox } from "@/db/schema";
import type { AppDb } from "@/db/types";
import { ExpenseNotFoundError, IdempotencyConflictError, moveTripExpenseToLooseItem, MoveOverrides } from "@/services/expense-transfer";

export const MOVE_OPERATION = "MOVE_TRIP_EXPENSE_TO_LOOSE_ITEM" as const;

export const MovePayload = z.object({ expenseId: z.uuid(), overrides: MoveOverrides.optional() });

/** Lo que el cliente offline encola y manda al volver la conexión. La clave se genera UNA vez, al encolar. */
export const OutboxEntry = z.object({
  idempotencyKey: z.string().min(8).max(200),
  entity: z.literal("trip_expense"),
  operation: z.literal(MOVE_OPERATION),
  payload: MovePayload,
});
export type OutboxEntry = z.infer<typeof OutboxEntry>;

export function buildMoveOutboxEntry(input: { expenseId: string; overrides?: MoveOverrides; idempotencyKey?: string }): OutboxEntry {
  return {
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
    entity: "trip_expense",
    operation: MOVE_OPERATION,
    payload: { expenseId: input.expenseId, ...(input.overrides ? { overrides: input.overrides } : {}) },
  };
}

export interface OutboxOutcome {
  idempotencyKey: string;
  /** `applied`: ya está en el servidor (incluye conflictos resueltos). `failed`: no se pudo; el cliente decide (reintentar o descartar). `rejected`: pedido mal formado. */
  status: "applied" | "failed" | "rejected";
  /** `moved`, `already_moved`, `replayed`, `not_found`, `key_reuse`, `invalid`, `error`. */
  outcome: string;
  /** Si hubo conflicto (ya movido desde otro dispositivo): gana el servidor y no se crea nada nuevo. */
  resolution: "server_wins" | null;
  looseItemId?: string | null;
  message?: string;
}

/**
 * Aplica una entrada de la cola offline. Idempotente: reenviarla (corte de red, dos pestañas, dos dispositivos) no duplica nada.
 * Conflicto "ya fue movido en otro dispositivo": se resuelve a favor del servidor, la entrada queda `applied` con
 * `resolution = server_wins` y apunta a la cosa suelta ya creada.
 */
export async function applyOutboxEntry(db: AppDb, raw: unknown): Promise<OutboxOutcome> {
  const parsed = OutboxEntry.safeParse(raw);
  if (!parsed.success) {
    const key = typeof (raw as { idempotencyKey?: unknown })?.idempotencyKey === "string" ? (raw as { idempotencyKey: string }).idempotencyKey : "";
    return { idempotencyKey: key, status: "rejected", outcome: "invalid", resolution: null, message: z.prettifyError(parsed.error) };
  }
  const entry = parsed.data;

  const [existing] = await db
    .insert(syncOutbox)
    .values({ idempotencyKey: entry.idempotencyKey, entity: entry.entity, operation: entry.operation, payload: entry.payload })
    .onConflictDoNothing({ target: syncOutbox.idempotencyKey })
    .returning()
    .then(async (inserted) => (inserted.length ? inserted : db.select().from(syncOutbox).where(eq(syncOutbox.idempotencyKey, entry.idempotencyKey))));
  if (existing?.status === "applied") return { ...(existing.result as OutboxOutcome), idempotencyKey: entry.idempotencyKey };

  const finish = async (outcome: OutboxOutcome, error?: string) => {
    await db
      .update(syncOutbox)
      .set({ status: outcome.status === "applied" ? "applied" : "failed", result: outcome, lastError: error ?? null, attempts: sql`${syncOutbox.attempts} + 1`, appliedAt: outcome.status === "applied" ? sql`now()` : null })
      .where(eq(syncOutbox.idempotencyKey, entry.idempotencyKey));
    return outcome;
  };

  try {
    const res = await moveTripExpenseToLooseItem(db, { ...entry.payload, idempotencyKey: entry.idempotencyKey });
    const conflict = res.outcome === "already_moved";
    return finish({ idempotencyKey: entry.idempotencyKey, status: "applied", outcome: res.outcome, resolution: conflict ? "server_wins" : null, looseItemId: res.looseItem?.id ?? null });
  } catch (e) {
    if (e instanceof ExpenseNotFoundError) return finish({ idempotencyKey: entry.idempotencyKey, status: "failed", outcome: "not_found", resolution: null, message: e.message }, e.message);
    if (e instanceof IdempotencyConflictError) return finish({ idempotencyKey: entry.idempotencyKey, status: "failed", outcome: "key_reuse", resolution: null, message: e.message }, e.message);
    const message = e instanceof Error ? e.message : String(e);
    return finish({ idempotencyKey: entry.idempotencyKey, status: "failed", outcome: "error", resolution: null, message }, message); // transitorio: el cliente puede reenviar la misma clave
  }
}
