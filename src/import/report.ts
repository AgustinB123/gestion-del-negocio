import { computeTrip, type ExpenseInput } from "@/domain/finance";
import type { Preview } from "./macbooks";
import type { ExpensesPreview } from "./expenses";

export interface TripReportRow {
  trip: string;
  units: number;
  byStatus: Record<string, number>;
  baseCostArs: number;
  allocatableExpensesArs: number;
  separateExpensesArs: number;
  looseItemsArs: number;
  totalCostArs: number;
  realizedRevenueArs: number;
  realizedNetProfitArs: number;
  expectedNetProfitArs: number;
  falladaLossArs: number;
}

/** Resumen por viaje con las fórmulas reales de `finance.ts`, sobre lo que se importaría (sin tocar la base). */
export function tripReport(preview: Preview, trips: { code: string; fxReference: number; allocationMethod: "equal" | "by_cost" }[], exp: ExpensesPreview | null): TripReportRow[] {
  return trips.map((t) => {
    const all = preview.rows.filter((r) => (r.row?.tripCode ?? "") === t.code);
    const ok = all.filter((r) => r.row && (r.status === "ok" || r.status === "review"));
    const macs = ok.map((r, i) => ({ id: String(i), priceUsd: r.row!.priceUsd, shippingUsd: r.row!.shippingUsd, fxPurchase: r.row!.fxPurchase, fxRepurchaseUsd: r.row!.fxRepurchaseUsd, expectedPriceArs: r.row!.expectedPriceArs, salePriceArs: r.row!.salePriceArs, saleStatus: r.row!.saleStatus }));
    const expenses: ExpenseInput[] = (exp?.expenses ?? []).filter((e) => e.trip === t.code).map((e) => ({ kind: e.kind, currency: e.currency, amount: e.amount, fx: e.fx, allocate: e.allocate }));
    const res = computeTrip({ fxReference: t.fxReference, allocationMethod: t.allocationMethod }, macs, expenses);
    const byStatus: Record<string, number> = {};
    for (const m of macs) byStatus[m.saleStatus] = (byStatus[m.saleStatus] ?? 0) + 1;
    return {
      trip: t.code,
      units: macs.length,
      byStatus,
      baseCostArs: Math.round(res.macs.reduce((a, m) => a + m.baseCostArs, 0) * 100) / 100,
      allocatableExpensesArs: res.pool.allocatableArs,
      separateExpensesArs: res.pool.separateArs,
      looseItemsArs: exp?.subtotals[t.code]?.looseItemsArs ?? 0,
      totalCostArs: res.summary.totalCostArs,
      realizedRevenueArs: res.summary.realizedRevenueArs,
      realizedNetProfitArs: res.summary.realizedNetProfitArs,
      expectedNetProfitArs: res.summary.expectedNetProfitArs,
      falladaLossArs: res.summary.falladaLossArs,
    };
  });
}
