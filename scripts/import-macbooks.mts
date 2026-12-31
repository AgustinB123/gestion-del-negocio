/**
 * Importador de MacBooks.
 *   npm run import:preview -- data/macbooks.tsv [--trips data/trips.json] [--expenses data/expenses-and-loose.json] [--notes data/conversion-notes.json]
 *   npm run import:commit  -- data/macbooks.tsv [--trips data/trips.json] [--expenses data/expenses-and-loose.json] [--add-buyer "Nombre"]
 * `preview` no escribe nada. `commit` importa solo filas sin errores y nunca borra ni pisa datos.
 */
import { readFileSync } from "node:fs";
import { Pool } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-serverless";
import * as schema from "../src/db/schema";
import { commitPreview } from "../src/import/commit";
import { buildExpensesPreview, commitExpenses } from "../src/import/expenses";
import { tripReport } from "../src/import/report";
import { buildPreview, type TripRef } from "../src/import/macbooks";
import { parseTripDefs, toTripRefs, upsertTrips } from "../src/import/trips";

for (const file of [".env.local", ".env"]) {
  try {
    process.loadEnvFile(file);
  } catch {
    // sin archivo: se usa el entorno
  }
}

const [mode, file, ...rest] = process.argv.slice(2);
const flag = (name: string) => rest.flatMap((a, i) => (a === name ? [rest[i + 1] ?? ""] : []));
if ((mode !== "preview" && mode !== "commit") || !file) {
  console.error("Uso: import:preview|import:commit -- <archivo.tsv|csv> [--trips trips.json] [--add-buyer Nombre]");
  process.exit(2);
}
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL vacía: definila en .env.local.");

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle({ client: pool, schema });
try {
  const defs = flag("--trips")[0] ? parseTripDefs(JSON.parse(readFileSync(flag("--trips")[0]!, "utf8"))) : [];
  for (const name of flag("--add-buyer")) if (mode === "commit" && name) await db.insert(schema.buyers).values({ name }).onConflictDoNothing();
  const dbTrips: TripRef[] = (await db.select().from(schema.trips)).map((t) => ({ code: t.code, startDate: t.startDate, endDate: t.endDate, fxReference: Number(t.fxReference) }));
  const known = new Map([...dbTrips, ...toTripRefs(defs)].map((t) => [t.code, t]));
  const catalog = (await db.select({ name: schema.buyers.name }).from(schema.buyers)).map((b) => ({ name: b.name }));
  for (const name of flag("--add-buyer")) if (mode === "preview" && name && !catalog.some((b) => b.name === name)) catalog.push({ name });

  const text = readFileSync(file, "utf8");
  const preview = buildPreview(text, { trips: [...known.values()], buyers: catalog });
  // Fila de la planilla original (si el conversor la dejó en Notas): "fila 12 (Excel 33)".
  const excelRow = new Map(text.split(/\r?\n/).flatMap((l, i) => { const m = /\[Excel fila (\d+)\]/.exec(l); return m ? [[i + 1, m[1]!] as const] : []; }));
  const at = (line: number) => `fila ${line}${excelRow.has(line) ? ` (Excel ${excelRow.get(line)})` : ""}`;
  const expPreview = flag("--expenses")[0] ? buildExpensesPreview(JSON.parse(readFileSync(flag("--expenses")[0]!, "utf8")), new Map([...known.values()].map((t) => [t.code, t.fxReference]))) : null;
  const { summary } = preview;
  console.log(`Filas: ${summary.total} · ok ${summary.ok} · a revisar ${summary.review} · con error ${summary.error} · repetidas ${summary.repeated} · posibles duplicados ${summary.duplicatePairs}`);
  if (preview.headerProblems.missingRequired.length) console.log("FALTAN columnas obligatorias:", preview.headerProblems.missingRequired.join(", "));
  if (preview.headerProblems.unknownColumns.length) console.log("Columnas ignoradas:", preview.headerProblems.unknownColumns.join(", "));
  for (const r of preview.rows) for (const i of r.issues) if (i.level !== "info") console.log(`  ${at(r.line)} [${i.level}]${i.field ? ` ${i.field}:` : ""} ${i.message}`);
  for (const d of preview.duplicates) console.log(`  DUPLICADO ${at(d.duplicate)} ~ ${at(d.original)}${d.v4v5 ? " (VIAJE 4 vs 5)" : ""}: ${d.reasons.join("; ")}`);
  if (flag("--notes")[0]) {
    const notes = JSON.parse(readFileSync(flag("--notes")[0]!, "utf8")) as { corrections: { excelRow: number; field: string; level: string; original: string; applied: string; why: string }[]; zeroRowsIgnored: { excelRow: number; trip: string }[]; strayCells: unknown[] };
    console.log("\nAvisos del conversor (Excel → TSV):");
    for (const c of notes.corrections) console.log(`  Excel ${c.excelRow} [${c.level}] ${c.field}: "${c.original}" → "${c.applied}" · ${c.why}`);
    for (const [trip, rows] of Object.entries(Object.groupBy(notes.zeroRowsIgnored, (z) => z.trip))) console.log(`  ${trip}: ${rows!.length} filas en cero ignoradas (Excel ${rows!.map((z) => z.excelRow).join(", ")})`);
    for (const s of notes.strayCells) console.log("  celda suelta:", JSON.stringify(s));
  }
  if (expPreview) for (const e of expPreview.errors) console.log("  GASTOS [error]", e);
  const defsByCode = new Map(defs.map((d) => [d.code, d]));
  const report = tripReport(preview, [...known.values()].filter((t) => preview.rows.some((r) => r.row?.tripCode === t.code)).map((t) => ({ code: t.code, fxReference: t.fxReference, allocationMethod: defsByCode.get(t.code)?.allocationMethod ?? "equal" })), expPreview);
  const ars = (n: number) => n.toLocaleString("es-AR", { maximumFractionDigits: 0 });
  console.log("\nResumen por viaje (fórmulas de finance.ts sobre lo que se importaría):");
  for (const r of report) {
    const st = Object.entries(r.byStatus).map(([k, v]) => `${v} ${k}`).join(", ");
    const sub = expPreview?.subtotals[r.trip];
    console.log(`  ${r.trip}: ${r.units} equipos (${st || "—"}) · costo base $${ars(r.baseCostArs)} · gastos a repartir $${ars(r.allocatableExpensesArs)} · gastos aparte $${ars(r.separateExpensesArs)} · cosas sueltas $${ars(r.looseItemsArs)}${sub ? ` (${sub.looseItems})` : ""}`);
    console.log(`      costo total $${ars(r.totalCostArs)} · vendido $${ars(r.realizedRevenueArs)} · ganancia neta realizada $${ars(r.realizedNetProfitArs)} · esperada (stock) $${ars(r.expectedNetProfitArs)} · pérdida fallada $${ars(r.falladaLossArs)}`);
  }
  console.log("Presets:", preview.presets.map((p) => `${p.label} ×${p.units}`).join(" | ") || "—");

  if (mode === "commit") {
    if (defs.length) console.log(`Viajes creados: ${await upsertTrips(db, defs)}`);
    console.log("Resultado:", await commitPreview(db, preview));
    if (expPreview) console.log("Gastos y cosas sueltas:", await commitExpenses(db, expPreview));
  } else console.log("\n(vista previa: no se escribió nada. Usá import:commit para importar.)");
} finally {
  await pool.end();
}
