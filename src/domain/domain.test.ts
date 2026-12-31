import { describe, expect, it } from "vitest";
import { allocateByWeights, computeTrip, expenseToArs, looseItemRoi, type ExpenseInput, type MacInput } from "./finance";
import { closest, levenshtein, normalizeText, parseDate, parseNumber } from "./normalize";
import { parsePreset } from "./presets";

describe("números y fechas de planilla argentina", () => {
  it.each([
    ["1.234,56", 1234.56], ["$ 1.200.000", 1200000], ["USD 1.299", 1299], ["1,234.56", 1234.56], ["1299.5", 1299.5],
    ["12,5", 12.5], ["1.499", 1499], ["(150)", -150], ["-30", -30], ["699", 699],
  ])("parseNumber(%s) = %s", (raw, expected) => expect(parseNumber(raw)).toEqual({ ok: true, value: expected }));
  it("vacío es ausente; basura es error (no adivina)", () => {
    expect(parseNumber("")).toEqual({ ok: true, value: null });
    expect(parseNumber("-")).toEqual({ ok: true, value: null });
    expect(parseNumber("doce").ok).toBe(false);
    expect(parseNumber("1.2.3,4,5x").ok).toBe(false);
  });
  it("fechas: dd/mm/aaaa, ISO y años de 2 dígitos; rechaza días imposibles y años absurdos", () => {
    expect(parseDate("05/03/2025")).toEqual({ ok: true, value: "2025-03-05" });
    expect(parseDate("5-3-25")).toEqual({ ok: true, value: "2025-03-05" });
    expect(parseDate("2025-03-05")).toEqual({ ok: true, value: "2025-03-05" });
    expect(parseDate("")).toEqual({ ok: true, value: null });
    expect(parseDate("31/02/2025")).toMatchObject({ ok: false });
    expect(parseDate("15/13/2025")).toMatchObject({ ok: false });
    expect(parseDate("05/03/2052")).toMatchObject({ ok: false });
    expect(parseDate("mañana")).toMatchObject({ ok: false });
  });
  it("texto: acentos, mayúsculas y typos cercanos (sin adivinar en empates)", () => {
    expect(normalizeText("  AGUSTÍN  Brites ")).toBe("agustin brites");
    expect(levenshtein("vendia", "vendida")).toBe(1);
    expect(closest("Agustin", ["Agustín", "Manu", "Elías"])).toBe("Agustín");
    expect(closest("Zzz", ["Agustín", "Manu"])).toBeNull();
    expect(closest("ab", ["aa", "ac"], 1)).toBeNull(); // empate: no adivina
  });
});

describe("presets de MacBook", () => {
  it.each([
    ["Apple MacBook Pro 14'' M1 Pro 16GB/512GB SSD", "mbp-14-m1pro-16-512", 'MacBook Pro 14" M1 Pro 16GB/512GB'],
    ["mbp 14 m1pro 16 512", "mbp-14-m1pro-16-512", 'MacBook Pro 14" M1 Pro 16GB/512GB'],
    ['MacBook Pro 16" M1 Max 32GB 1TB', "mbp-16-m1max-32-1024", 'MacBook Pro 16" M1 Max 32GB/1TB'],
    ["MacBook Air 13 M2 8GB/256GB", "mba-13-m2-8-256", 'MacBook Air 13" M2 8GB/256GB'],
    ["MacBook Air 15 M3 16GB 512GB", "mba-15-m3-16-512", 'MacBook Air 15" M3 16GB/512GB'],
  ])("%s", (raw, key, label) => expect(parsePreset(raw)).toMatchObject({ key, label }));
  it("equipos iguales con distinto texto caen en el mismo preset; lo ambiguo queda sin preset", () => {
    expect(parsePreset("MacBook Pro 14 M2 Pro 16GB 512GB")?.key).toBe(parsePreset("macbook pro 14'' m2 pro 16gb/512gb ssd")?.key);
    expect(parsePreset("Notebook cualquiera")).toBeNull();
    expect(parsePreset("MacBook Pro 14 M2 Pro")).toBeNull(); // falta RAM/almacenamiento
  });
});

const mac = (over: Partial<MacInput> & { id: string }): MacInput => ({ priceUsd: 1000, shippingUsd: 0, fxPurchase: null, fxRepurchaseUsd: null, expectedPriceArs: null, salePriceArs: null, saleStatus: "en_stock", ...over });
const exp = (over: Partial<ExpenseInput>): ExpenseInput => ({ kind: "obligatorio", currency: "ARS", amount: 0, fx: null, allocate: true, ...over });

describe("fórmulas de costo, prorrateo y ganancia", () => {
  it("reparte en centavos con mayor resto: la suma es exacta", () => {
    expect(allocateByWeights(100, [1, 1, 1])).toEqual([33.34, 33.33, 33.33]);
    expect(allocateByWeights(100, [1, 1, 1]).reduce((a, b) => a + b, 0)).toBeCloseTo(100, 10);
    expect(allocateByWeights(1000, [3, 1])).toEqual([750, 250]);
    expect(allocateByWeights(10, [0, 0])).toEqual([5, 5]); // sin pesos: partes iguales
    expect(allocateByWeights(10, [])).toEqual([]);
  });

  it("gastos en USD usan el fx del gasto o, si falta, el del viaje", () => {
    expect(expenseToArs(exp({ currency: "USD", amount: 100, fx: 1200 }), 1000)).toEqual({ arsAmount: 120000, fxUsed: 1200, fxSource: "gasto" });
    expect(expenseToArs(exp({ currency: "USD", amount: 100 }), 1000)).toEqual({ arsAmount: 100000, fxUsed: 1000, fxSource: "viaje" });
    expect(expenseToArs(exp({ currency: "ARS", amount: 5000 }), 1000)).toEqual({ arsAmount: 5000, fxUsed: null, fxSource: "ars" });
  });

  const trip = { fxReference: 1000, allocationMethod: "equal" as const };
  const expenses = [exp({ amount: 90000 }), exp({ currency: "USD", amount: 100, fx: 1100, kind: "imprevisto" }), exp({ amount: 50000, kind: "compra_extra", allocate: false })];

  it("prorrateo equal: ejemplo completo, auditable a mano", () => {
    const macs = [
      mac({ id: "a", priceUsd: 1000, shippingUsd: 50, fxPurchase: 1000, saleStatus: "vendida", salePriceArs: 1500000 }),
      mac({ id: "b", priceUsd: 2000, fxPurchase: 1000, saleStatus: "vendida", salePriceArs: 2400000 }),
    ];
    const { pool, macs: r, summary } = computeTrip(trip, macs, expenses);
    expect(pool).toMatchObject({ allocatableArs: 200000, separateArs: 50000 }); // 90.000 + 100 USD × 1.100; las compras extra aparte
    const [a, b] = r;
    expect(a).toMatchObject({ baseCostArs: 1050000, allocatedArs: 100000, totalCostArs: 1150000, grossProfitArs: 450000, netProfitArs: 350000, marginPct: 23.33, roiPct: 30.43 });
    expect(b).toMatchObject({ baseCostArs: 2000000, allocatedArs: 100000, totalCostArs: 2100000, grossProfitArs: 400000, netProfitArs: 300000, marginPct: 12.5, roiPct: 14.29 });
    expect(a!.formulas.join(" | ")).toContain("costo base = (1000 + 50) USD × 1000");
    expect(summary).toMatchObject({ units: 2, realizedRevenueArs: 3900000, realizedNetProfitArs: 650000, separateExpensesArs: 50000, allocationBalanced: true });
  });

  it("prorrateo by_cost: proporcional al costo base", () => {
    const macs = [mac({ id: "a", priceUsd: 1000, fxPurchase: 1000 }), mac({ id: "b", priceUsd: 3000, fxPurchase: 1000 })];
    const { macs: r } = computeTrip({ ...trip, allocationMethod: "by_cost" }, macs, expenses);
    expect(r.map((x) => x.allocatedArs)).toEqual([50000, 150000]);
  });

  it("sin fx de compra usa el del viaje y lo indica; con fx_recompra calcula el neto en USD", () => {
    const m = mac({ id: "a", priceUsd: 1000, saleStatus: "vendida", salePriceArs: 1200000, fxRepurchaseUsd: 1200 });
    const [r] = computeTrip(trip, [m], []).macs;
    expect(r).toMatchObject({ fxPurchaseUsed: 1000, fxPurchaseSource: "viaje", netProfitArs: 200000 });
    expect(r!.netUsd).toBe(0); // 1.200.000/1200 = 1000 USD recomprados − 1000 USD invertidos
    expect(r!.formulas[0]).toContain("dólar de referencia del viaje");
  });

  it("fallada: pérdida de su costo total (y sigue absorbiendo prorrateo); en stock usa el precio esperado", () => {
    const macs = [mac({ id: "ok", fxPurchase: 1000, saleStatus: "en_stock", expectedPriceArs: 1300000 }), mac({ id: "bad", fxPurchase: 1000, saleStatus: "fallada" })];
    const { macs: r, summary } = computeTrip(trip, macs, [exp({ amount: 20000 })]);
    expect(r[0]).toMatchObject({ priceBasis: "esperado", netProfitArs: 290000 });
    expect(r[1]).toMatchObject({ priceBasis: "perdida", totalCostArs: 1010000, netProfitArs: -1010000, marginPct: null });
    expect(summary.falladaLossArs).toBe(1010000);
    expect(summary.realizedNetProfitArs).toBe(0); // nada vendido todavía
  });

  it("viaje sin equipos o sin gastos no rompe", () => {
    expect(computeTrip(trip, [], [exp({ amount: 10 })]).summary.allocationBalanced).toBe(false); // hay gastos y nadie que los absorba: se advierte
    expect(computeTrip(trip, [], []).summary.allocationBalanced).toBe(true);
    expect(computeTrip(trip, [mac({ id: "x", fxPurchase: 1000 })], []).macs[0]!.allocatedArs).toBe(0);
  });

  it("cosas sueltas: ROI simple solo sobre lo vendido", () => {
    expect(looseItemRoi({ quantity: 10, soldQuantity: 4, unitCost: 1000, costCurrency: "ARS", costFx: null, unitSalePriceArs: 2500 }, 1000)).toEqual({ totalCostArs: 10000, soldCostArs: 4000, revenueArs: 10000, profitArs: 6000, roiPct: 150 });
    expect(looseItemRoi({ quantity: 2, soldQuantity: 0, unitCost: 5, costCurrency: "USD", costFx: 1200, unitSalePriceArs: null }, 1000)).toMatchObject({ totalCostArs: 12000, roiPct: null });
  });
});
