/**
 * Importador de MacBooks.
 *   npm run import:preview -- data/macbooks.tsv [--trips data/trips.json]
 *   npm run import:commit  -- data/macbooks.tsv [--trips data/trips.json] [--add-buyer "Nombre"]
 * `preview` no escribe nada. `commit` importa solo filas sin errores y nunca borra ni pisa datos.
 */
import { readFileSync } from "node:fs";
import { Pool } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-serverless";
import * as schema from "../src/db/schema";
import { commitPreview } from "../src/import/commit";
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

  const preview = buildPreview(readFileSync(file, "utf8"), { trips: [...known.values()], buyers: catalog });
  const { summary } = preview;
  console.log(`Filas: ${summary.total} · ok ${summary.ok} · a revisar ${summary.review} · con error ${summary.error} · repetidas ${summary.repeated} · posibles duplicados ${summary.duplicatePairs}`);
  if (preview.headerProblems.missingRequired.length) console.log("FALTAN columnas obligatorias:", preview.headerProblems.missingRequired.join(", "));
  if (preview.headerProblems.unknownColumns.length) console.log("Columnas ignoradas:", preview.headerProblems.unknownColumns.join(", "));
  for (const r of preview.rows) for (const i of r.issues) if (i.level !== "info") console.log(`  fila ${r.line} [${i.level}]${i.field ? ` ${i.field}:` : ""} ${i.message}`);
  for (const d of preview.duplicates) console.log(`  DUPLICADO fila ${d.duplicate} ~ fila ${d.original}${d.v4v5 ? " (VIAJE 4 vs 5)" : ""}: ${d.reasons.join("; ")}`);
  console.log("Presets:", preview.presets.map((p) => `${p.label} ×${p.units}`).join(" | ") || "—");

  if (mode === "commit") {
    if (defs.length) console.log(`Viajes creados: ${await upsertTrips(db, defs)}`);
    console.log("Resultado:", await commitPreview(db, preview));
  } else console.log("\n(vista previa: no se escribió nada. Usá import:commit para importar.)");
} finally {
  await pool.end();
}
