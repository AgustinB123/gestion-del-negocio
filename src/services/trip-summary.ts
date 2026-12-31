import { eq } from "drizzle-orm";
import { macbooks, tripExpenses, trips } from "@/db/schema";
import type { AppDb } from "@/db/types";
import { computeTrip, toNum, type TripSummary } from "@/domain/finance";

export interface TripSummaryView {
  tripId: string;
  tripCode: string;
  summary: TripSummary;
  /** Gastos que entran al reparto / gastos fuera del reparto (compras extra), en ARS. */
  allocatableArs: number;
  separateArs: number;
  /** Gastos transferidos o archivados que NO se suman. */
  excludedExpenses: number;
}

/** Recalcula el resumen del viaje desde la base. Corre con la misma conexión (o transacción) que se le pase. */
export async function loadTripSummary(db: AppDb, tripId: string): Promise<TripSummaryView> {
  const [trip] = await db.select().from(trips).where(eq(trips.id, tripId));
  if (!trip) throw new Error(`Viaje inexistente: ${tripId}`);
  const [macs, expenses] = await Promise.all([db.select().from(macbooks).where(eq(macbooks.tripId, tripId)), db.select().from(tripExpenses).where(eq(tripExpenses.tripId, tripId))]);
  const result = computeTrip(
    { fxReference: Number(trip.fxReference), allocationMethod: trip.allocationMethod },
    macs.map((m) => ({
      id: m.id,
      priceUsd: Number(m.priceUsd),
      shippingUsd: Number(m.shippingUsd),
      fxPurchase: toNum(m.fxPurchase),
      fxRepurchaseUsd: toNum(m.fxRepurchaseUsd),
      expectedPriceArs: toNum(m.expectedPriceArs),
      salePriceArs: toNum(m.salePriceArs),
      saleStatus: m.saleStatus,
    })),
    expenses.map((e) => ({ id: e.id, kind: e.kind, currency: e.currency, amount: Number(e.amount), fx: toNum(e.fx), allocate: e.allocate, status: e.status })),
  );
  return {
    tripId,
    tripCode: trip.code,
    summary: result.summary,
    allocatableArs: result.pool.allocatableArs,
    separateArs: result.pool.separateArs,
    excludedExpenses: result.pool.excludedCount,
  };
}
