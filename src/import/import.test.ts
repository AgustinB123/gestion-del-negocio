import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import * as s from "@/db/schema";
import { createTestDb } from "@/db/test-helpers";
import { commitPreview } from "./commit";
import { buildPreview, mapHeaders, matchBuyer, normalizeStatus } from "./macbooks";
import { parseDelimited } from "./table";
import { parseTripDefs, toTripRefs, upsertTrips } from "./trips";

const text = readFileSync("fixtures/macbooks.sample.tsv", "utf8");
const defs = parseTripDefs(JSON.parse(readFileSync("fixtures/trips.sample.json", "utf8")));
const ctx = { trips: toTripRefs(defs), buyers: [{ name: "Agustín" }, { name: "Manu" }, { name: "Elías" }] };
const preview = buildPreview(text, ctx);
const row = (line: number) => preview.rows.find((r) => r.line === line)!;

describe("lector de tablas", () => {
  it("detecta TSV/CSV/; y respeta comillas con separadores y saltos de línea", () => {
    expect(parseDelimited('a;b;c\n1;"x;y";3')).toEqual([["a", "b", "c"], ["1", "x;y", "3"]]);
    expect(parseDelimited('a,b\n"1,5","di ""hola"""\n')).toEqual([["a", "b"], ["1,5", 'di "hola"']]);
    expect(parseDelimited("a\tb\r\n1\t2\r\n\r\n")).toEqual([["a", "b"], ["1", "2"]]);
  });
  it("reconoce encabezados con alias, acentos y signos; avisa columnas ignoradas y obligatorias faltantes", () => {
    const { map, unknown } = mapHeaders(["Viaje", "Nombre", "Precio USD", "Envío USD", "Nro. compra", "Columna rara"]);
    expect(map).toMatchObject({ trip: 0, nameRaw: 1, priceUsd: 2, shippingUsd: 3, purchaseNo: 4 });
    expect(unknown).toEqual(["Columna rara"]);
    expect(mapHeaders(["Nombre"]).missing).toEqual(["trip", "priceUsd"]);
    expect(buildPreview("Nombre\nx", ctx).headerProblems.missingRequired).toEqual(["trip", "priceUsd"]);
  });
  it("estados y compradores con typos", () => {
    expect(["vendia", "Vendido", "falla", "FALLADA", "en stock", "señada", ""].map(normalizeStatus)).toEqual(["vendida", "vendida", "fallada", "fallada", "en_stock", "reservada", "en_stock"]);
    expect(normalizeStatus("quizas")).toBeNull();
    expect(matchBuyer("Agustin", ["Agustín", "Manu"])).toEqual({ name: "Agustín", exact: true });
    expect(matchBuyer("Manuel", ["Agustín", "Manu"])).toEqual({ name: "Manu", exact: false });
    expect(matchBuyer("Lucas", ["Agustín", "Manu"])).toBeNull();
  });
});

describe("vista previa sobre la planilla de ejemplo (sin tocar la base)", () => {
  it("resumen: 14 filas; errores, repetidas y a revisar quedan separados", () => {
    expect(preview.summary).toMatchObject({ total: 14, error: 3 });
    expect(preview.summary.ok + preview.summary.review + preview.summary.error + preview.summary.repeated).toBe(14);
  });

  it("fechas imposibles, viaje inexistente y comprador desconocido son errores con motivo claro", () => {
    expect(row(13).status).toBe("error");
    expect(row(13).issues.map((i) => i.message).join(" ")).toMatch(/31\/02\/2025.*no es una fecha real/);
    expect(row(14).issues.map((i) => i.message).join(" ")).toMatch(/Lucas.*no está en el catálogo/);
    expect(row(15).issues.map((i) => i.message).join(" ")).toMatch(/viaje "V9" no existe/);
    expect(preview.unknownBuyers).toEqual(["Lucas"]);
  });

  it("typos: 'vendia' → vendida y 'Manuel' → Manu, con aviso informativo", () => {
    const r = row(5);
    expect(r.row).toMatchObject({ saleStatus: "vendida", buyerName: "Manu" });
    expect(r.issues.filter((i) => i.level === "info").map((i) => i.message).join(" ")).toMatch(/vendia.*vendida.*Manuel.*Manu/);
  });

  it("detecta 'fallada' como estado y lo informa", () => {
    const r = row(8);
    expect(r.row?.saleStatus).toBe("fallada");
    expect(r.issues.some((i) => /equipo fallado/.test(i.message))).toBe(true);
  });

  it("marca el posible duplicado entre el viaje 4 y el 5 sin borrar ninguna de las dos filas", () => {
    expect(preview.duplicates).toHaveLength(1);
    expect(preview.duplicates[0]).toMatchObject({ original: 10, duplicate: 11, crossTrip: true, v4v5: true });
    expect(preview.duplicates[0]!.reasons.join(" ")).toMatch(/mismo tracking.*mismo order id.*mismo equipo/);
    expect(row(10).status).not.toBe("error");
    expect(row(11).status).toBe("review");
    expect(row(11).issues.some((i) => /posible duplicado de la fila 10/.test(i.message))).toBe(true);
  });

  it("dos equipos iguales en el mismo viaje (mismo modelo y precio, distinto tracking) NO son duplicados y comparten preset", () => {
    expect(preview.duplicates.some((d) => d.duplicate === 7 || d.original === 6)).toBe(false);
    expect(row(6).row?.preset?.key).toBe(row(7).row?.preset?.key);
    expect(preview.presets.find((p) => p.key === "mbp-14-m2pro-16-512")?.units).toBe(2);
  });

  it("filas exactamente repetidas dentro de la planilla no se importan pero quedan listadas", () => {
    const again = buildPreview(`${text}${text.split("\n")[1]}\n`, ctx);
    const last = again.rows.at(-1)!;
    expect(last.status).toBe("repeated");
    expect(last.issues[0]!.message).toMatch(/idéntica a la fila 2/);
  });

  it("vendida sin precio / fechas desordenadas se avisan sin bloquear", () => {
    const t = "Viaje\tNombre\tPrecio USD\tEstado\tFecha pedido\tFecha retiro\nV1\tMacBook Air 13 M1 8GB 256GB\t700\tvendida\t10/03/2025\t01/03/2025\n";
    const r = buildPreview(t, ctx).rows[0]!;
    expect(r.status).toBe("review");
    expect(r.issues.map((i) => i.message).join(" | ")).toMatch(/sin precio de venta.*sin fecha de venta|anterior a la de pedido/s);
  });
});

describe("importación en la base (migraciones reales sobre Postgres embebido)", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => {
    t = await createTestDb();
    await upsertTrips(t.db, defs);
  });

  it("la migración siembra a Agustín, Manu y Elías sin duplicar", async () => {
    const names = (await t.db.select().from(s.buyers)).map((b) => b.name).sort();
    expect(names).toEqual(["Agustín", "Elías", "Manu"]);
    await t.client.exec(`INSERT INTO buyers (name) VALUES ('Agustín') ON CONFLICT DO NOTHING`);
    expect(await t.db.select().from(s.buyers)).toHaveLength(3);
    await expect(t.client.exec(`INSERT INTO buyers (name) VALUES ('MANU')`)).rejects.toThrow(); // único sin importar mayúsculas
  });

  it("importa solo lo válido, marca el duplicado V4/V5 y es idempotente", async () => {
    const first = await commitPreview(t.db, preview);
    expect(first).toMatchObject({ inserted: 11, alreadyImported: 0, skipped: 3, flaggedDuplicates: 1 });
    const all = await t.db.select().from(s.macbooks);
    expect(all).toHaveLength(11);
    const dup = all.find((m) => m.dupStatus === "suspect")!;
    const original = all.find((m) => m.id === dup.dupOfId)!;
    expect([original.orderId, dup.orderId]).toEqual(["W400002", "W400002"]);
    expect(original.dupStatus).toBe("none"); // el original no se toca
    expect((await t.db.select().from(s.macbookPresets)).length).toBeGreaterThanOrEqual(8);
    expect(all.find((m) => m.saleStatus === "fallada")).toBeDefined();

    const again = await commitPreview(t.db, preview);
    expect(again).toMatchObject({ inserted: 0, alreadyImported: 11 });
    expect(await t.db.select().from(s.macbooks)).toHaveLength(11);
  });

  it("los datos importados respetan tipos y vínculos (compradores, presets, dinero exacto)", async () => {
    const [m] = await t.db.select().from(s.macbooks).where(eq(s.macbooks.orderId, "W100001"));
    expect(m).toMatchObject({ priceUsd: "1499.00", shippingUsd: "30.00", salePriceArs: "2650000.00", saleStatus: "vendida", orderDate: "2025-03-05", fxPurchase: "1050.0000" });
    const buyer = await t.db.select().from(s.buyers).where(eq(s.buyers.id, m!.buyerId!));
    expect(buyer[0]!.name).toBe("Agustín");
    const preset = await t.db.select().from(s.macbookPresets).where(eq(s.macbookPresets.id, m!.presetId!));
    expect(preset[0]).toMatchObject({ key: "mbp-14-m1pro-16-512", chip: "M1 Pro", ramGb: 16, storageGb: 512 });
  });

  it("las restricciones de la base frenan datos inválidos", async () => {
    const [trip] = await t.db.select().from(s.trips).limit(1);
    const bad = (sql: string) => expect(t.client.exec(sql)).rejects.toThrow();
    await bad(`INSERT INTO macbooks (trip_id, name_raw, price_usd, sale_status) VALUES ('${trip!.id}', 'x', 100, 'regalada')`);
    await bad(`INSERT INTO macbooks (trip_id, name_raw, price_usd) VALUES ('${trip!.id}', 'x', -1)`);
    await bad(`INSERT INTO trips (code, month, start_date, end_date, fx_reference) VALUES ('V8', '2025-13', '2025-01-01', '2025-01-02', 1000)`);
    await bad(`INSERT INTO trips (code, month, start_date, end_date, fx_reference) VALUES ('V8', '2025-01', '2025-01-05', '2025-01-02', 1000)`);
    await bad(`INSERT INTO trip_expenses (trip_id, concept, currency, amount) VALUES ('${trip!.id}', 'x', 'EUR', 10)`);
    await bad(`INSERT INTO loose_items (name, unit_cost, quantity, sold_quantity) VALUES ('x', 10, 2, 3)`);
    await bad(`INSERT INTO sync_outbox (idempotency_key, entity, operation, payload) VALUES ('k', 'e', 'upsert', '{}')`);
  });

  it("gastos del viaje, cosas sueltas, cola offline e idempotencia se guardan y deduplican", async () => {
    const [trip] = await t.db.select().from(s.trips).where(eq(s.trips.code, "V1"));
    await t.db.insert(s.tripExpenses).values([
      { tripId: trip!.id, kind: "obligatorio", concept: "Pasajes", currency: "USD", amount: "300", fx: "1050" },
      { tripId: trip!.id, kind: "compra_extra", concept: "Zapatillas", currency: "ARS", amount: "80000", allocate: false },
    ]);
    expect((await t.db.select().from(s.tripExpenses)).map((e) => e.allocate).sort()).toEqual([false, true]);
    await t.db.insert(s.looseItems).values({ name: "Pilas AA", category: "pilas", quantity: 20, unitCost: "500", unitSalePriceArs: "1200", soldQuantity: 12 });
    await t.db.insert(s.syncOutbox).values({ idempotencyKey: "op-1", entity: "macbook", operation: "create", payload: { a: 1 } });
    await expect(t.db.insert(s.syncOutbox).values({ idempotencyKey: "op-1", entity: "macbook", operation: "create", payload: {} })).rejects.toThrow();
    await t.db.insert(s.idempotencyKeys).values({ key: "op-1", requestHash: "h", response: { ok: true } });
    await expect(t.db.insert(s.idempotencyKeys).values({ key: "op-1", requestHash: "h" })).rejects.toThrow();
  });
});
