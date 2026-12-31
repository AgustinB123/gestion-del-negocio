import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb } from "@/db/test-helpers";
import { appSettings, buyers, expenseTransfers, idempotencyKeys, looseItems, macbooks, syncOutbox, tripExpenses, trips } from "@/db/schema";
import { computeTrip } from "@/domain/finance";
import { requireApiAuth } from "@/lib/auth";
import { applyOutboxEntry, buildMoveOutboxEntry } from "@/sync/outbox";
import { ExpenseNotFoundError, IdempotencyConflictError, listExpenseTransfers, listLooseItems, moveTripExpenseToLooseItem } from "./expense-transfer";
import { DEFAULT_TRANSFER_SETTINGS, getTransferSettings, transferSettingsFromEnv, updateTransferSettings } from "./settings";
import { loadTripSummary } from "./trip-summary";

let t: Awaited<ReturnType<typeof createTestDb>>;
const NO_ENV = {};
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.client.close();
});
beforeEach(async () => {
  await t.db.execute(sql`truncate trips, loose_items, idempotency_keys, sync_outbox, app_settings cascade`);
});

/**
 * Viaje de ejemplo (equal, dólar 1000): 2 equipos de USD 1000 → costo base 1.000.000 c/u.
 *   nafta 200.000 ARS + peaje USD 100 (= 100.000 ARS) a repartir; compra extra 50.000 fuera del reparto.
 */
async function seed() {
  const [trip] = await t.db.insert(trips).values({ code: "V4", month: "2025-11", startDate: "2025-11-03", endDate: "2025-11-13", slots: 2, fxReference: "1000", allocationMethod: "equal" }).returning();
  for (const n of [1, 2]) await t.db.insert(macbooks).values({ tripId: trip!.id, purchaseNo: n, nameRaw: `Mac ${n}`, priceUsd: "1000", fxPurchase: "1000", saleStatus: "en_stock" });
  const [agus] = await t.db.select().from(buyers).where(eq(buyers.name, "Agustín"));
  const [nafta, peaje, extra] = await t.db
    .insert(tripExpenses)
    .values([
      { tripId: trip!.id, concept: "Nafta", currency: "ARS", amount: "200000" },
      { tripId: trip!.id, concept: "Peaje", currency: "USD", amount: "100", buyerId: agus!.id, spentOn: "2025-11-05", notes: "Ruta 9" },
      { tripId: trip!.id, kind: "compra_extra", concept: "Auriculares", currency: "ARS", amount: "50000", allocate: false },
    ])
    .returning();
  return { trip: trip!, nafta: nafta!, peaje: peaje!, extra: extra!, agus: agus! };
}
const key = (n = "a") => `key-${n}-0123456789`;
const totalCost = (s: { summary: { totalCostArs: number } }) => s.summary.totalCostArs;

describe("migración 0001 (esquema)", () => {
  it("defaults seguros en gastos y cosas sueltas ya existentes", async () => {
    const { nafta } = await seed();
    expect(nafta).toMatchObject({ status: "active", movedToLooseItemId: null, movedAt: null });
    expect(nafta.updatedAt).toBeTruthy();
    const [li] = await t.db.insert(looseItems).values({ name: "Pilas", unitCost: "1000" }).returning();
    expect(li).toMatchObject({ status: "en_prueba", originType: "manual", sourceTripId: null, sourceTripExpenseId: null, amountUsd: null, fxAtCreation: null });
  });
  it("las restricciones de la base rechazan valores inválidos", async () => {
    const { nafta } = await seed();
    await expect(t.db.update(tripExpenses).set({ status: "borrado" as never }).where(eq(tripExpenses.id, nafta.id))).rejects.toThrow();
    await expect(t.db.update(tripExpenses).set({ status: "archived" }).where(eq(tripExpenses.id, nafta.id))).rejects.toThrow(); // sin moved_at
    await expect(t.db.insert(looseItems).values({ name: "x", unitCost: "1", status: "roto" as never })).rejects.toThrow();
    await expect(t.db.insert(syncOutbox).values({ idempotencyKey: "k", entity: "e", operation: "OTRA", payload: {} })).rejects.toThrow();
    await t.db.insert(syncOutbox).values({ idempotencyKey: "k-ok", entity: "trip_expense", operation: "MOVE_TRIP_EXPENSE_TO_LOOSE_ITEM", payload: {} });
  });
  it("un gasto no puede generar dos cosas sueltas", async () => {
    const { nafta } = await seed();
    await t.db.insert(looseItems).values({ name: "a", unitCost: "1", sourceTripExpenseId: nafta.id });
    await expect(t.db.insert(looseItems).values({ name: "b", unitCost: "1", sourceTripExpenseId: nafta.id })).rejects.toThrow();
  });
});

describe("fórmulas: solo cuentan los gastos activos", () => {
  const trip = { fxReference: 1000, allocationMethod: "equal" as const };
  const macs = [1, 2].map((i) => ({ id: `m${i}`, priceUsd: 1000, shippingUsd: 0, fxPurchase: 1000, fxRepurchaseUsd: null, expectedPriceArs: null, salePriceArs: null, saleStatus: "en_stock" as const }));
  const e = (amount: number, status?: "active" | "moved_to_loose" | "archived") => ({ kind: "obligatorio" as const, currency: "ARS" as const, amount, fx: null, allocate: true, status });
  it("moved_to_loose y archived valen 0 en prorrateo y totales; sin status se asume active", () => {
    const all = computeTrip(trip, macs, [e(200_000), e(100_000)]);
    const without = computeTrip(trip, macs, [e(200_000), e(100_000, "moved_to_loose"), e(999, "archived")]);
    expect(all.pool.allocatableArs).toBe(300_000);
    expect(without.pool).toMatchObject({ allocatableArs: 200_000, excludedCount: 2 });
    expect(without.summary.totalCostArs).toBe(2_200_000);
    expect(without.macs.map((m) => m.allocatedArs)).toEqual([100_000, 100_000]);
    expect(without.summary.allocationBalanced).toBe(true);
  });
  it("también aplica a by_cost", () => {
    const r = computeTrip({ ...trip, allocationMethod: "by_cost" }, macs, [e(100_000), e(50_000, "archived")]);
    expect(r.pool.allocatableArs).toBe(100_000);
  });
});

describe("ajustes del traslado", () => {
  it("default seguro: archive_exclude, con vínculo, en_prueba, recalcula", async () => {
    expect(DEFAULT_TRANSFER_SETTINGS).toEqual({ expense_transfer_mode: "archive_exclude", transfer_include_trip_link: true, transfer_default_status: "en_prueba", transfer_recalc_mode: "auto" });
    expect(await getTransferSettings(t.db, NO_ENV)).toEqual(DEFAULT_TRANSFER_SETTINGS);
  });
  it("precedencia base > entorno > default; un valor inválido se ignora sin romper", async () => {
    const env = { EXPENSE_TRANSFER_MODE: "keep_reference_only", TRANSFER_INCLUDE_TRIP_LINK: "false", TRANSFER_DEFAULT_STATUS: "inventado" };
    expect(transferSettingsFromEnv(env)).toEqual({ expense_transfer_mode: "keep_reference_only", transfer_include_trip_link: false });
    expect(await getTransferSettings(t.db, env)).toMatchObject({ expense_transfer_mode: "keep_reference_only", transfer_include_trip_link: false, transfer_default_status: "en_prueba" });
    await updateTransferSettings(t.db, { expense_transfer_mode: "delete_after_move" }, env);
    expect((await getTransferSettings(t.db, env)).expense_transfer_mode).toBe("delete_after_move");
    await t.db.insert(appSettings).values({ key: "transfer_default_status", value: "basura" }).onConflictDoUpdate({ target: appSettings.key, set: { value: "basura" } });
    expect((await getTransferSettings(t.db, NO_ENV)).transfer_default_status).toBe("en_prueba"); // valor corrupto en la base: cae al default
  });
  it("actualizar es estricto: claves o valores desconocidos no guardan nada", async () => {
    await expect(updateTransferSettings(t.db, { expense_transfer_mode: "borrar_todo" }, NO_ENV)).rejects.toThrow();
    await expect(updateTransferSettings(t.db, { transfer_default_status: "en_prueba", otra_clave: 1 }, NO_ENV)).rejects.toThrow();
    expect(await t.db.select().from(appSettings)).toHaveLength(0);
    expect(await updateTransferSettings(t.db, { transfer_recalc_mode: "manual", transfer_include_trip_link: false }, NO_ENV)).toMatchObject({ transfer_recalc_mode: "manual", transfer_include_trip_link: false });
  });
});

describe("mover gasto → cosa suelta", () => {
  it("archive_exclude (default): copia datos, archiva el gasto y el total del viaje no se duplica ni queda huérfano", async () => {
    const { trip, peaje, agus } = await seed();
    const before = await loadTripSummary(t.db, trip.id);
    expect(totalCost(before)).toBe(2_300_000);

    const r = await moveTripExpenseToLooseItem(t.db, { expenseId: peaje.id, idempotencyKey: key() });
    expect(r.outcome).toBe("moved");
    expect(r.mode).toBe("archive_exclude");
    expect(r.looseItem).toMatchObject({
      name: "Peaje", notes: "Ruta 9", quantity: 1, unitCost: "100.00", costCurrency: "USD", costFx: "1000.0000", amountUsd: "100.00", fxAtCreation: "1000.0000",
      boughtOn: "2025-11-05", buyerId: agus.id, status: "en_prueba", originType: "trip_expense_transfer", sourceTripId: trip.id, sourceTripExpenseId: peaje.id, tripId: trip.id,
    });
    expect(r.expense).toMatchObject({ id: peaje.id, status: "archived", movedToLooseItemId: r.looseItem!.id });
    expect(r.expense!.movedAt).toBeTruthy();

    // total del viaje bajó exactamente lo transferido (100 USD × 1000) y esa plata vive en la cosa suelta: nada duplicado ni perdido
    expect(r.tripSummary).toMatchObject({ allocatableArs: 200_000, separateArs: 50_000, excludedExpenses: 1 });
    expect(totalCost(r.tripSummary!)).toBe(2_200_000);
    expect(totalCost(r.tripSummary!) + 100 * 1000).toBe(totalCost(before));
    expect(r.tripSummary!.summary.allocationBalanced).toBe(true);
    expect(await t.db.select().from(tripExpenses).where(eq(tripExpenses.tripId, trip.id))).toHaveLength(3); // el historial se conserva
    expect(await listExpenseTransfers(t.db, trip.id)).toMatchObject([{ sourceExpenseId: peaje.id, looseItemId: r.looseItem!.id, mode: "archive_exclude" }]);
  });

  it("keep_reference_only: queda visible como Transferido (moved_to_loose) con efecto 0", async () => {
    const { trip, nafta } = await seed();
    await updateTransferSettings(t.db, { expense_transfer_mode: "keep_reference_only" }, NO_ENV);
    const r = await moveTripExpenseToLooseItem(t.db, { expenseId: nafta.id, idempotencyKey: key() });
    expect(r.mode).toBe("keep_reference_only");
    expect(r.expense).toMatchObject({ status: "moved_to_loose", movedToLooseItemId: r.looseItem!.id });
    expect(r.looseItem).toMatchObject({ costCurrency: "ARS", unitCost: "200000.00", costFx: null, amountUsd: null });
    expect(r.tripSummary).toMatchObject({ allocatableArs: 100_000, excludedExpenses: 1 });
    expect(totalCost(r.tripSummary!)).toBe(2_100_000);
    expect((await loadTripSummary(t.db, trip.id)).excludedExpenses).toBe(1);
  });

  it("delete_after_move: borra el gasto en la misma transacción y deja auditoría mínima", async () => {
    const { trip, peaje } = await seed();
    await updateTransferSettings(t.db, { expense_transfer_mode: "delete_after_move" }, NO_ENV);
    const r = await moveTripExpenseToLooseItem(t.db, { expenseId: peaje.id, idempotencyKey: key() });
    expect(r.expense).toBeNull();
    expect(await t.db.select().from(tripExpenses).where(eq(tripExpenses.id, peaje.id))).toHaveLength(0);
    const [log] = await listExpenseTransfers(t.db, trip.id);
    expect(log).toMatchObject({ sourceExpenseId: peaje.id, looseItemId: r.looseItem!.id, mode: "delete_after_move" });
    expect(log!.snapshot).toMatchObject({ concept: "Peaje", currency: "USD", amount: "100.00" });
    expect(r.looseItem!.sourceTripExpenseId).toBe(peaje.id); // el rastro sobrevive aunque el gasto ya no exista
    expect(totalCost(r.tripSummary!)).toBe(2_200_000);
    expect(r.tripSummary!.excludedExpenses).toBe(0);
  });

  it("transfer_include_trip_link = false: la cosa suelta no guarda el vínculo (la auditoría interna sí)", async () => {
    const { trip, nafta } = await seed();
    await updateTransferSettings(t.db, { transfer_include_trip_link: false }, NO_ENV);
    const r = await moveTripExpenseToLooseItem(t.db, { expenseId: nafta.id, idempotencyKey: key() });
    expect(r.looseItem).toMatchObject({ tripId: null, sourceTripId: null, sourceTripExpenseId: null, originType: "trip_expense_transfer" });
    expect(await listExpenseTransfers(t.db, trip.id)).toHaveLength(1);
  });

  it("estado inicial configurable y overrides (nombre, categoría, notas, estado, comprador)", async () => {
    const { nafta, peaje, agus } = await seed();
    await updateTransferSettings(t.db, { transfer_default_status: "vendiendo" }, NO_ENV);
    const a = await moveTripExpenseToLooseItem(t.db, { expenseId: nafta.id, idempotencyKey: key("a") });
    expect(a.looseItem!.status).toBe("vendiendo");
    const b = await moveTripExpenseToLooseItem(t.db, { expenseId: peaje.id, idempotencyKey: key("b"), overrides: { name: "Peaje Ruta 9", category: "viaje", notes: null, status: "descartado", buyerId: null } });
    expect(b.looseItem).toMatchObject({ name: "Peaje Ruta 9", category: "viaje", notes: null, status: "descartado", buyerId: null });
    await expect(moveTripExpenseToLooseItem(t.db, { expenseId: agus.id, idempotencyKey: key("c"), overrides: { status: "roto" as never } })).rejects.toThrow();
  });

  it("transfer_recalc_mode = manual: no calcula el resumen", async () => {
    const { nafta } = await seed();
    await updateTransferSettings(t.db, { transfer_recalc_mode: "manual" }, NO_ENV);
    expect((await moveTripExpenseToLooseItem(t.db, { expenseId: nafta.id, idempotencyKey: key() })).tripSummary).toBeNull();
  });

  it("gasto inexistente: error claro y no se escribe nada", async () => {
    await seed();
    await expect(moveTripExpenseToLooseItem(t.db, { expenseId: crypto.randomUUID(), idempotencyKey: key() })).rejects.toBeInstanceOf(ExpenseNotFoundError);
    expect(await t.db.select().from(looseItems)).toHaveLength(0);
    expect(await t.db.select().from(idempotencyKeys)).toHaveLength(0);
  });

  it("si algo falla a mitad, se revierte todo (ni cosa suelta, ni auditoría, ni gasto tocado)", async () => {
    const { nafta } = await seed();
    await expect(moveTripExpenseToLooseItem(t.db, { expenseId: nafta.id, idempotencyKey: key(), overrides: { buyerId: crypto.randomUUID() } })).rejects.toThrow(); // comprador inexistente → FK
    expect(await t.db.select().from(looseItems)).toHaveLength(0);
    expect(await t.db.select().from(expenseTransfers)).toHaveLength(0);
    expect(await t.db.select().from(idempotencyKeys)).toHaveLength(0);
    expect((await t.db.select().from(tripExpenses).where(eq(tripExpenses.id, nafta.id)))[0]).toMatchObject({ status: "active", movedAt: null });
    // y se puede reintentar bien
    expect((await moveTripExpenseToLooseItem(t.db, { expenseId: nafta.id, idempotencyKey: key() })).outcome).toBe("moved");
  });
});

describe("idempotencia (doble clic, reintentos, otro dispositivo)", () => {
  it.each(["archive_exclude", "keep_reference_only", "delete_after_move"] as const)("[%s] doble clic en paralelo: una sola cosa suelta", async (mode) => {
    const { trip, peaje } = await seed();
    await updateTransferSettings(t.db, { expense_transfer_mode: mode }, NO_ENV);
    const results = await Promise.all([1, 2, 3].map((n) => moveTripExpenseToLooseItem(t.db, { expenseId: peaje.id, idempotencyKey: key(String(n)) })));
    expect(results.filter((r) => r.outcome === "moved")).toHaveLength(1);
    expect(results.filter((r) => r.outcome === "already_moved")).toHaveLength(2);
    expect(new Set(results.map((r) => r.looseItem!.id)).size).toBe(1);
    expect(await t.db.select().from(looseItems)).toHaveLength(1);
    expect(await t.db.select().from(expenseTransfers)).toHaveLength(1);
    expect(totalCost((await loadTripSummary(t.db, trip.id)) as never)).toBe(2_200_000); // no se descuenta dos veces
  });

  it("misma clave reenviada: devuelve la respuesta guardada (replayed)", async () => {
    const { peaje } = await seed();
    const first = await moveTripExpenseToLooseItem(t.db, { expenseId: peaje.id, idempotencyKey: key() });
    const again = await moveTripExpenseToLooseItem(t.db, { expenseId: peaje.id, idempotencyKey: key() });
    expect(again.outcome).toBe("replayed");
    expect(again.looseItem!.id).toBe(first.looseItem!.id);
    expect(await t.db.select().from(looseItems)).toHaveLength(1);
  });

  it("la misma clave con otro pedido es un error (no un reintento)", async () => {
    const { peaje, nafta } = await seed();
    await moveTripExpenseToLooseItem(t.db, { expenseId: peaje.id, idempotencyKey: key() });
    await expect(moveTripExpenseToLooseItem(t.db, { expenseId: nafta.id, idempotencyKey: key() })).rejects.toBeInstanceOf(IdempotencyConflictError);
    await expect(moveTripExpenseToLooseItem(t.db, { expenseId: peaje.id, idempotencyKey: key(), overrides: { name: "otro" } })).rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it("otro dispositivo con otra clave: ya movido, no se crea nada nuevo y se devuelve lo existente", async () => {
    const { peaje } = await seed();
    const first = await moveTripExpenseToLooseItem(t.db, { expenseId: peaje.id, idempotencyKey: key("tel") });
    const second = await moveTripExpenseToLooseItem(t.db, { expenseId: peaje.id, idempotencyKey: key("pc"), overrides: { name: "no se aplica" } });
    expect(second.outcome).toBe("already_moved");
    expect(second.looseItem).toMatchObject({ id: first.looseItem!.id, name: "Peaje" });
    expect(await t.db.select().from(looseItems)).toHaveLength(1);
  });
});

describe("cola offline (sync_outbox)", () => {
  it("encola con clave propia y la aplica; reenviarla no duplica", async () => {
    const { peaje } = await seed();
    const entry = buildMoveOutboxEntry({ expenseId: peaje.id, overrides: { status: "vendiendo" } });
    expect(entry).toMatchObject({ entity: "trip_expense", operation: "MOVE_TRIP_EXPENSE_TO_LOOSE_ITEM" });
    const a = await applyOutboxEntry(t.db, entry);
    expect(a).toMatchObject({ status: "applied", outcome: "moved", resolution: null });
    const b = await applyOutboxEntry(t.db, entry);
    expect(b).toMatchObject({ status: "applied", looseItemId: a.looseItemId });
    expect(await t.db.select().from(looseItems)).toHaveLength(1);
    const [row] = await t.db.select().from(syncOutbox);
    expect(row).toMatchObject({ status: "applied", operation: "MOVE_TRIP_EXPENSE_TO_LOOSE_ITEM", attempts: 1 });
    expect(row!.appliedAt).toBeTruthy();
  });

  it("conflicto: ya lo movió otro dispositivo → gana el servidor, entrada applied con resolution=server_wins", async () => {
    const { peaje } = await seed();
    const phone = await applyOutboxEntry(t.db, buildMoveOutboxEntry({ expenseId: peaje.id }));
    const laptop = await applyOutboxEntry(t.db, buildMoveOutboxEntry({ expenseId: peaje.id, overrides: { name: "distinto" } }));
    expect(laptop).toMatchObject({ status: "applied", outcome: "already_moved", resolution: "server_wins", looseItemId: phone.looseItemId });
    expect(await t.db.select().from(looseItems)).toHaveLength(1);
  });

  it("gasto que ya no existe: failed/not_found (el cliente decide); pedidos mal formados: rejected sin tocar la base", async () => {
    await seed();
    expect(await applyOutboxEntry(t.db, buildMoveOutboxEntry({ expenseId: crypto.randomUUID() }))).toMatchObject({ status: "failed", outcome: "not_found" });
    expect(await applyOutboxEntry(t.db, { idempotencyKey: "abcdefgh1", entity: "trip_expense", operation: "DROP", payload: {} })).toMatchObject({ status: "rejected", outcome: "invalid" });
    expect(await applyOutboxEntry(t.db, "basura")).toMatchObject({ status: "rejected" });
    expect(await t.db.select().from(syncOutbox)).toHaveLength(1); // solo la válida quedó registrada
  });

  it("una entrada fallida se puede reintentar con la misma clave", async () => {
    const { peaje } = await seed();
    const entry = buildMoveOutboxEntry({ expenseId: peaje.id, overrides: { buyerId: crypto.randomUUID() } }); // FK inválida → error
    expect(await applyOutboxEntry(t.db, entry)).toMatchObject({ status: "failed", outcome: "error" });
    expect((await t.db.select().from(syncOutbox))[0]).toMatchObject({ status: "failed", attempts: 1 });
    const fixed = buildMoveOutboxEntry({ expenseId: peaje.id, idempotencyKey: entry.idempotencyKey });
    expect(await applyOutboxEntry(t.db, fixed)).toMatchObject({ status: "applied", outcome: "moved" });
    expect((await t.db.select().from(syncOutbox))[0]).toMatchObject({ status: "applied", attempts: 2 });
  });
});

describe("trazabilidad en Cosas Sueltas", () => {
  it('muestra "Desde Viaje V4" solo en lo transferido', async () => {
    const { peaje } = await seed();
    await t.db.insert(looseItems).values({ name: "Pilas", unitCost: "1000" });
    await moveTripExpenseToLooseItem(t.db, { expenseId: peaje.id, idempotencyKey: key() });
    const items = await listLooseItems(t.db);
    expect(items.find((i) => i.name === "Peaje")).toMatchObject({ badge: "Desde Viaje V4", sourceTripCode: "V4" });
    expect(items.find((i) => i.name === "Pilas")?.badge).toBeNull();
  });
});

describe("guardia de la API", () => {
  const req = (auth?: string) => new Request("http://x/api", { headers: auth ? { authorization: auth } : {} });
  const secret = "un-secreto-bien-largo-123";
  it("falla cerrado: sin secreto configurado, sin header o con token distinto → 401", () => {
    expect(requireApiAuth(req(`Bearer ${secret}`), {})?.status).toBe(401);
    expect(requireApiAuth(req(), { AUTH_SECRET: secret })?.status).toBe(401);
    expect(requireApiAuth(req("Bearer otro-secreto-bien-largo"), { AUTH_SECRET: secret })?.status).toBe(401);
    expect(requireApiAuth(req(`Bearer ${secret}`), { AUTH_SECRET: "corto" })?.status).toBe(401); // secretos débiles no valen
    expect(requireApiAuth(req(`Bearer ${secret}`), { AUTH_SECRET: secret })).toBeNull();
  });
});
