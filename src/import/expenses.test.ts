import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb } from "@/db/test-helpers";
import { looseItems, tripExpenses, trips } from "@/db/schema";
import { buildExpensesPreview, commitExpenses } from "./expenses";
import { buildPreview } from "./macbooks";
import { tripReport } from "./report";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.client.close();
});
beforeEach(async () => {
  await t.db.execute(sql`truncate trips, loose_items cascade`);
  await t.db.insert(trips).values({ code: "V1", month: "2026-08", startDate: "2026-08-25", endDate: "2026-08-27", slots: 2, fxReference: "1540" });
});

const file = {
  tripExpenses: [
    { trip: "V1", excelRow: 3, concept: "Pasajes ×2", currency: "ARS", amount: 123000 },
    { trip: "V1", excelRow: 4, concept: "Comida", currency: "ARS", amount: 55000 },
  ],
  purchases: [
    { trip: "V1", excelRow: 3, concept: "rompecabezas", currency: "USD", amount: 13, fx: 1540, target: "loose_item" },
    { trip: "V1", excelRow: 6, concept: "uber", currency: "USD", amount: 5, fx: 1540, target: "trip_expense", kind: "imprevisto", allocate: false },
  ],
};
const fx = new Map([["V1", 1540]]);

describe("gastos y compras del Excel", () => {
  it("vista previa: separa gastos del viaje, gastos aparte y cosas sueltas con subtotales en ARS", () => {
    const p = buildExpensesPreview(file, fx);
    expect(p.errors).toEqual([]);
    expect(p.subtotals.V1).toEqual({ tripExpensesArs: 178000, separateArs: 7700, looseItemsArs: 20020, looseItems: 1, expenses: 3 });
  });
  it("viaje inexistente es error (no se importa)", async () => {
    const p = buildExpensesPreview({ ...file, tripExpenses: [{ trip: "V9", concept: "x", currency: "ARS", amount: 1 }] }, fx);
    expect(p.errors.join()).toMatch(/V9/);
    await expect(commitExpenses(t.db, p)).rejects.toThrow();
  });
  it("commit idempotente: una segunda corrida no duplica nada", async () => {
    const p = buildExpensesPreview(file, fx);
    expect(await commitExpenses(t.db, p)).toEqual({ expensesInserted: 3, expensesAlready: 0, looseInserted: 1, looseAlready: 0 });
    expect(await commitExpenses(t.db, p)).toEqual({ expensesInserted: 0, expensesAlready: 3, looseInserted: 0, looseAlready: 1 });
    expect(await t.db.select().from(tripExpenses)).toHaveLength(3);
    const [li] = await t.db.select().from(looseItems);
    expect(li).toMatchObject({ name: "rompecabezas", originType: "import", costCurrency: "USD", amountUsd: "13.00", fxAtCreation: "1540.0000", status: "en_prueba" });
    const uber = (await t.db.select().from(tripExpenses).where(eq(tripExpenses.concept, "uber")))[0];
    expect(uber).toMatchObject({ kind: "imprevisto", allocate: false, currency: "USD", status: "active" });
  });
  it("el resumen por viaje usa las fórmulas reales (gastos repartidos, aparte y fuera de lo transferido)", () => {
    const tsv = ["Viaje\tNombre\tPrecio USD\tEnvío USD\tFX compra\tPrecio venta ARS\tEstado\tFecha venta", "V1\tMacBook Pro 14 M1 Pro 16GB 512GB\t1000\t0\t1540\t2000000\tvendida\t2026-09-01"].join("\n");
    const preview = buildPreview(tsv, { trips: [{ code: "V1", startDate: "2026-08-25", endDate: "2026-08-27", fxReference: 1540 }], buyers: [] });
    const [r] = tripReport(preview, [{ code: "V1", fxReference: 1540, allocationMethod: "equal" }], buildExpensesPreview(file, fx));
    expect(r).toMatchObject({ units: 1, baseCostArs: 1_540_000, allocatableExpensesArs: 178_000, separateExpensesArs: 7_700, looseItemsArs: 20_020, totalCostArs: 1_718_000, realizedNetProfitArs: 282_000 });
  });
});

describe("aviso de cobro lejano a la venta", () => {
  const ctx = { trips: [{ code: "V1", startDate: "2026-08-25", endDate: "2026-08-27", fxReference: 1540 }], buyers: [] };
  const row = (cobro: string) => buildPreview(["Viaje\tNombre\tPrecio USD\tPrecio venta ARS\tEstado\tFecha venta\tFecha cobro", `V1\tMacBook Pro 14 M1 Pro 16GB 512GB\t1000\t2000000\tvendida\t2026-11-26\t${cobro}`].join("\n"), ctx).rows[0]!;
  it("cobro en 2029 por una venta de 2026: advertencia (queda en 'review', no se descarta)", () => {
    const r = row("2029-12-14");
    expect(r.status).toBe("review");
    expect(r.issues.map((i) => i.message).join()).toMatch(/1114 días.*typo de año/);
  });
  it("cobro normal (semanas después): sin advertencia", () => expect(row("2026-12-18").issues.filter((i) => i.level === "warning")).toEqual([]));
});
