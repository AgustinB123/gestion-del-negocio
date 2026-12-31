import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { EXPENSE_KINDS, looseItems, tripExpenses, trips } from "@/db/schema";
import type { AppDb } from "@/db/types";

const code = z.string().regex(/^V\d+$/i).transform((c) => c.toUpperCase());
const money = z.number().positive();

/** Archivo `expenses-and-loose.json`: gastos del viaje (ARS) y compras (generalmente en USD) a separar en gasto o cosa suelta. */
export const expensesFileSchema = z.object({
  tripExpenses: z.array(
    z.object({
      trip: code,
      excelRow: z.number().int().optional(),
      kind: z.enum(EXPENSE_KINDS).default("obligatorio"),
      concept: z.string().trim().min(1),
      currency: z.enum(["ARS", "USD"]),
      amount: money,
      fx: z.number().positive().optional(),
      allocate: z.boolean().default(true),
    }),
  ),
  purchases: z.array(
    z.object({
      trip: code,
      excelRow: z.number().int().optional(),
      concept: z.string().trim().min(1),
      currency: z.enum(["ARS", "USD"]),
      amount: money,
      fx: z.number().positive().optional(),
      /** `loose_item` → Cosas Sueltas; `trip_expense` → gasto del viaje fuera del prorrateo. Editable en el JSON antes de importar. */
      target: z.enum(["loose_item", "trip_expense"]),
      kind: z.enum(EXPENSE_KINDS).default("imprevisto"),
      allocate: z.boolean().default(false),
    }),
  ),
});

export interface ImportExpense { trip: string; kind: (typeof EXPENSE_KINDS)[number]; concept: string; currency: "ARS" | "USD"; amount: number; fx: number | null; allocate: boolean; note: string }
export interface ImportLooseItem { trip: string; name: string; currency: "ARS" | "USD"; amount: number; fx: number | null; note: string }
export interface TripSubtotals { tripExpensesArs: number; separateArs: number; looseItemsArs: number; looseItems: number; expenses: number }
export interface ExpensesPreview { expenses: ImportExpense[]; looseItems: ImportLooseItem[]; errors: string[]; subtotals: Record<string, TripSubtotals> }

const r2 = (n: number) => Math.round(n * 100) / 100;

/** No toca la base. `tripFx`: dólar de referencia por viaje, para pasar a ARS lo que no trae su propio fx. */
export function buildExpensesPreview(json: unknown, tripFx: Map<string, number>): ExpensesPreview {
  const file = expensesFileSchema.parse(json);
  const errors: string[] = [];
  const expenses: ImportExpense[] = [];
  const items: ImportLooseItem[] = [];
  const ref = (excelRow?: number) => `import xlsx${excelRow ? ` (Excel fila ${excelRow})` : ""}`;
  const check = (trip: string, currency: string, fx: number | undefined, label: string) => {
    if (!tripFx.has(trip)) errors.push(`${label}: el viaje ${trip} no existe`);
    if (currency === "USD" && fx === undefined && !tripFx.has(trip)) errors.push(`${label}: en USD sin fx y sin viaje de referencia`);
  };
  for (const e of file.tripExpenses) {
    check(e.trip, e.currency, e.fx, `Gasto "${e.concept}"`);
    expenses.push({ trip: e.trip, kind: e.kind, concept: e.concept, currency: e.currency, amount: e.amount, fx: e.currency === "USD" ? (e.fx ?? tripFx.get(e.trip) ?? null) : null, allocate: e.allocate, note: ref(e.excelRow) });
  }
  for (const p of file.purchases) {
    check(p.trip, p.currency, p.fx, `Compra "${p.concept}"`);
    const fx = p.currency === "USD" ? (p.fx ?? tripFx.get(p.trip) ?? null) : null;
    if (p.target === "trip_expense") expenses.push({ trip: p.trip, kind: p.kind, concept: p.concept, currency: p.currency, amount: p.amount, fx, allocate: p.allocate, note: ref(p.excelRow) });
    else items.push({ trip: p.trip, name: p.concept, currency: p.currency, amount: p.amount, fx, note: ref(p.excelRow) });
  }
  const ars = (x: { currency: string; amount: number; fx: number | null }) => r2(x.currency === "USD" ? x.amount * (x.fx ?? 0) : x.amount);
  const subtotals: Record<string, TripSubtotals> = {};
  const at = (t: string) => (subtotals[t] ??= { tripExpensesArs: 0, separateArs: 0, looseItemsArs: 0, looseItems: 0, expenses: 0 });
  for (const e of expenses) {
    const s = at(e.trip);
    s.expenses++;
    if (e.allocate) s.tripExpensesArs = r2(s.tripExpensesArs + ars(e));
    else s.separateArs = r2(s.separateArs + ars(e));
  }
  for (const i of items) {
    const s = at(i.trip);
    s.looseItems++;
    s.looseItemsArs = r2(s.looseItemsArs + ars(i));
  }
  return { expenses, looseItems: items, errors, subtotals };
}

export interface ExpensesCommitResult { expensesInserted: number; expensesAlready: number; looseInserted: number; looseAlready: number }

/** Idempotente: una fila igual (mismo viaje, concepto, monto y marca de importación) no se vuelve a insertar. No borra ni pisa nada. */
export async function commitExpenses(db: AppDb, preview: ExpensesPreview): Promise<ExpensesCommitResult> {
  if (preview.errors.length) throw new Error(`Hay errores en gastos/compras: ${preview.errors.join("; ")}`);
  const result: ExpensesCommitResult = { expensesInserted: 0, expensesAlready: 0, looseInserted: 0, looseAlready: 0 };
  await db.transaction(async (tx) => {
    const tripId = new Map((await tx.select({ id: trips.id, code: trips.code }).from(trips)).map((t) => [t.code.toUpperCase(), t.id]));
    for (const e of preview.expenses) {
      const tid = tripId.get(e.trip)!;
      const same = await tx.select({ id: tripExpenses.id }).from(tripExpenses).where(and(eq(tripExpenses.tripId, tid), eq(tripExpenses.concept, e.concept), eq(tripExpenses.amount, String(e.amount)), eq(tripExpenses.currency, e.currency), eq(tripExpenses.notes, e.note)));
      if (same.length) { result.expensesAlready++; continue; }
      await tx.insert(tripExpenses).values({ tripId: tid, kind: e.kind, concept: e.concept, currency: e.currency, amount: String(e.amount), fx: e.fx === null ? null : String(e.fx), allocate: e.allocate, notes: e.note });
      result.expensesInserted++;
    }
    for (const i of preview.looseItems) {
      const tid = tripId.get(i.trip)!;
      const same = await tx.select({ id: looseItems.id }).from(looseItems).where(and(eq(looseItems.tripId, tid), eq(looseItems.name, i.name), eq(looseItems.unitCost, String(i.amount)), eq(looseItems.originType, "import"), eq(looseItems.notes, i.note)));
      if (same.length) { result.looseAlready++; continue; }
      await tx.insert(looseItems).values({
        name: i.name, quantity: 1, unitCost: String(i.amount), costCurrency: i.currency, costFx: i.fx === null ? null : String(i.fx),
        amountUsd: i.currency === "USD" ? String(i.amount) : null, fxAtCreation: i.fx === null ? null : String(i.fx), tripId: tid, originType: "import", notes: i.note,
      });
      result.looseInserted++;
    }
  });
  return result;
}
