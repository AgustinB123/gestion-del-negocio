/**
 * Fórmulas del negocio, puras y auditables: cada resultado trae el desglose y la fórmula usada.
 *
 *   costo base (ARS)   = (precio_usd + envio_usd) × fx_compra          [fx_compra o, si falta, el dólar de referencia del viaje]
 *   gastos del viaje   = solo los de estado `active`: los `moved_to_loose` / `archived` valen 0 (ya viven en Cosas Sueltas; evita doble conteo)
 *   gastos a repartir  = Σ gastos del viaje con allocate = true, pasados a ARS (USD × fx del gasto o, si falta, el del viaje)
 *   prorrateo equal    = gastos a repartir ÷ cantidad de equipos del viaje
 *   prorrateo by_cost  = gastos a repartir × costo base del equipo ÷ Σ costos base del viaje
 *   (el reparto se hace en centavos con "mayor resto": la suma de las partes es EXACTAMENTE el total)
 *   costo total        = costo base + prorrateo
 *   ganancia bruta     = precio − costo base
 *   ganancia neta      = precio − costo total
 *   margen %           = ganancia neta ÷ precio × 100        ROI % = ganancia neta ÷ costo total × 100
 *   precio             = precio de venta si está vendida; si no, el esperado (base "esperado"); fallada = sin precio (pérdida del costo total)
 *   neto en USD        = precio ÷ fx_recompra_usd − costo total ÷ fx_compra   (solo si hay fx_recompra_usd)
 */
import type { AllocationMethod, ExpenseKind, ExpenseStatus, SaleStatus } from "@/db/schema";

export const toNum = (v: string | number | null | undefined): number | null => (v === null || v === undefined || v === "" ? null : Number(v));
const cents = (n: number) => Math.round(n * 100);
const fromCents = (c: number) => c / 100;
const round2 = (n: number) => fromCents(cents(n));

export interface TripInput {
  fxReference: number;
  allocationMethod: AllocationMethod;
}
export interface MacInput {
  id: string;
  priceUsd: number;
  shippingUsd: number;
  fxPurchase: number | null;
  fxRepurchaseUsd: number | null;
  expectedPriceArs: number | null;
  salePriceArs: number | null;
  saleStatus: SaleStatus;
}
export interface ExpenseInput {
  id?: string;
  kind: ExpenseKind;
  currency: "ARS" | "USD";
  amount: number;
  fx: number | null;
  allocate: boolean;
  /** Si falta se asume `active` (compatibilidad con quien todavía no lo informa). */
  status?: ExpenseStatus;
}

/** Monto efectivo de un gasto en el viaje: su monto si está activo, 0 si fue transferido o archivado. */
export const isActiveExpense = (e: { status?: ExpenseStatus }) => (e.status ?? "active") === "active";

export interface ExpenseArs {
  arsAmount: number;
  fxUsed: number | null;
  fxSource: "ars" | "gasto" | "viaje";
}

export function expenseToArs(e: ExpenseInput, tripFx: number): ExpenseArs {
  if (e.currency === "ARS") return { arsAmount: round2(e.amount), fxUsed: null, fxSource: "ars" };
  const fxUsed = e.fx ?? tripFx;
  return { arsAmount: round2(e.amount * fxUsed), fxUsed, fxSource: e.fx ? "gasto" : "viaje" };
}

/** Reparte `total` (ARS) en proporción a `weights` en centavos: la suma de las partes es exactamente `total`. */
export function allocateByWeights(total: number, weights: number[]): number[] {
  if (weights.length === 0) return [];
  const totalCents = cents(total);
  const sum = weights.reduce((a, b) => a + b, 0);
  const w = sum > 0 ? weights : weights.map(() => 1);
  const wSum = w.reduce((a, b) => a + b, 0);
  const raw = w.map((x) => (totalCents * x) / wSum);
  const floors = raw.map(Math.floor);
  let remainder = totalCents - floors.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => ({ i, frac: r - Math.floor(r) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (remainder <= 0) break;
    floors[i]! += 1;
    remainder--;
  }
  return floors.map(fromCents);
}

export interface TripPool {
  /** Gastos que entran al reparto, en ARS. */
  allocatableArs: number;
  /** Lo que NO se reparte (compras extra): se informa aparte, vinculado al viaje. */
  separateArs: number;
  items: (ExpenseInput & ExpenseArs)[];
  /** Gastos dejados afuera por no estar activos (transferidos / archivados): se informan, no se suman. */
  excludedCount: number;
}

export function tripPool(expenses: ExpenseInput[], tripFx: number): TripPool {
  const items = expenses.filter(isActiveExpense).map((e) => ({ ...e, ...expenseToArs(e, tripFx) }));
  const sum = (xs: typeof items) => fromCents(xs.reduce((a, e) => a + cents(e.arsAmount), 0));
  return { allocatableArs: sum(items.filter((e) => e.allocate)), separateArs: sum(items.filter((e) => !e.allocate)), items, excludedCount: expenses.length - items.length };
}

export interface MacResult {
  id: string;
  costUsd: number;
  fxPurchaseUsed: number;
  fxPurchaseSource: "compra" | "viaje";
  baseCostArs: number;
  allocatedArs: number;
  totalCostArs: number;
  /** Con qué precio se calculó la ganancia. */
  priceBasis: "venta" | "esperado" | "perdida" | "sin_precio";
  priceArs: number | null;
  grossProfitArs: number | null;
  netProfitArs: number | null;
  marginPct: number | null;
  roiPct: number | null;
  netUsd: number | null;
  formulas: string[];
}

const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 10_000) / 100 : null);

export function computeTrip(trip: TripInput, macs: MacInput[], expenses: ExpenseInput[]): { pool: TripPool; macs: MacResult[]; summary: TripSummary } {
  const pool = tripPool(expenses, trip.fxReference);
  const bases = macs.map((m) => {
    const fxUsed = m.fxPurchase ?? trip.fxReference;
    const costUsd = round2(m.priceUsd + m.shippingUsd);
    return { m, fxUsed, source: (m.fxPurchase ? "compra" : "viaje") as "compra" | "viaje", costUsd, baseArs: round2(costUsd * fxUsed) };
  });
  const weights = trip.allocationMethod === "equal" ? bases.map(() => 1) : bases.map((b) => cents(b.baseArs));
  const shares = allocateByWeights(pool.allocatableArs, weights);

  const results: MacResult[] = bases.map((b, i) => {
    const allocatedArs = shares[i] ?? 0;
    const totalCostArs = round2(b.baseArs + allocatedArs);
    const { m } = b;
    let priceArs: number | null = null;
    let basis: MacResult["priceBasis"] = "sin_precio";
    if (m.saleStatus === "fallada") basis = "perdida";
    else if (m.saleStatus === "vendida" && m.salePriceArs !== null) {
      priceArs = m.salePriceArs;
      basis = "venta";
    } else if (m.expectedPriceArs !== null) {
      priceArs = m.expectedPriceArs;
      basis = "esperado";
    }
    const gross = priceArs !== null ? round2(priceArs - b.baseArs) : basis === "perdida" ? round2(-b.baseArs) : null;
    const net = priceArs !== null ? round2(priceArs - totalCostArs) : basis === "perdida" ? round2(-totalCostArs) : null;
    const netUsd = priceArs !== null && m.fxRepurchaseUsd ? round2(priceArs / m.fxRepurchaseUsd - totalCostArs / b.fxUsed) : null;
    return {
      id: m.id,
      costUsd: b.costUsd,
      fxPurchaseUsed: b.fxUsed,
      fxPurchaseSource: b.source,
      baseCostArs: b.baseArs,
      allocatedArs,
      totalCostArs,
      priceBasis: basis,
      priceArs,
      grossProfitArs: gross,
      netProfitArs: net,
      marginPct: priceArs !== null && net !== null ? pct(net, priceArs) : null,
      roiPct: net !== null ? pct(net, totalCostArs) : null,
      netUsd,
      formulas: [
        `costo base = (${m.priceUsd} + ${m.shippingUsd}) USD × ${b.fxUsed} (${b.source === "compra" ? "fx de compra" : "dólar de referencia del viaje"}) = ${b.baseArs} ARS`,
        `prorrateo (${trip.allocationMethod}) = ${allocatedArs} ARS de ${pool.allocatableArs} ARS a repartir`,
        `costo total = ${b.baseArs} + ${allocatedArs} = ${totalCostArs} ARS`,
        ...(priceArs !== null ? [`ganancia neta = ${priceArs} (${basis}) − ${totalCostArs} = ${net} ARS`] : []),
      ],
    };
  });

  return { pool, macs: results, summary: summarize(results, macs, pool) };
}

export interface TripSummary {
  units: number;
  totalCostArs: number;
  allocatedArs: number;
  separateExpensesArs: number;
  realizedRevenueArs: number;
  realizedNetProfitArs: number;
  /** Costo de lo que sigue en stock o reservado. */
  stockCostArs: number;
  falladaLossArs: number;
  expectedNetProfitArs: number;
  /** El prorrateo reparte exactamente lo que había que repartir (control de auditoría). */
  allocationBalanced: boolean;
}

function summarize(results: MacResult[], macs: MacInput[], pool: TripPool): TripSummary {
  const sumC = (xs: number[]) => fromCents(xs.reduce((a, x) => a + cents(x), 0));
  const status = new Map(macs.map((m) => [m.id, m.saleStatus]));
  const by = (s: SaleStatus) => results.filter((r) => status.get(r.id) === s);
  const sold = by("vendida").filter((r) => r.priceBasis === "venta");
  const open = [...by("en_stock"), ...by("reservada")];
  return {
    units: results.length,
    totalCostArs: sumC(results.map((r) => r.totalCostArs)),
    allocatedArs: sumC(results.map((r) => r.allocatedArs)),
    separateExpensesArs: pool.separateArs,
    realizedRevenueArs: sumC(sold.map((r) => r.priceArs ?? 0)),
    realizedNetProfitArs: sumC(sold.map((r) => r.netProfitArs ?? 0)),
    stockCostArs: sumC(open.map((r) => r.totalCostArs)),
    falladaLossArs: sumC(by("fallada").map((r) => r.totalCostArs)),
    expectedNetProfitArs: sumC(open.map((r) => r.netProfitArs ?? 0)),
    allocationBalanced: results.length === 0 ? pool.allocatableArs === 0 : cents(sumC(results.map((r) => r.allocatedArs))) === cents(pool.allocatableArs),
  };
}

// ---------- Cosas sueltas ----------

export interface LooseItemInput {
  quantity: number;
  soldQuantity: number;
  unitCost: number;
  costCurrency: "ARS" | "USD";
  costFx: number | null;
  unitSalePriceArs: number | null;
}

/** ROI simple: (vendido − costo de lo vendido) ÷ costo de lo vendido. Lo que no se vendió no suma ni resta. */
export function looseItemRoi(i: LooseItemInput, fallbackFx: number) {
  const unitCostArs = i.costCurrency === "ARS" ? i.unitCost : i.unitCost * (i.costFx ?? fallbackFx);
  const totalCostArs = round2(unitCostArs * i.quantity);
  const soldCostArs = round2(unitCostArs * i.soldQuantity);
  const revenueArs = round2((i.unitSalePriceArs ?? 0) * i.soldQuantity);
  const profitArs = round2(revenueArs - soldCostArs);
  return { totalCostArs, soldCostArs, revenueArs, profitArs, roiPct: i.soldQuantity > 0 && soldCostArs > 0 ? pct(profitArs, soldCostArs) : null };
}
