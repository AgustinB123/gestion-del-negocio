import { defineConfig } from "drizzle-kit";

// drizzle-kit no lee .env por sí solo; Node >= 20.12 trae loadEnvFile (no pisa variables ya definidas).
// Misma precedencia que Next: .env.local antes que .env.
for (const file of [".env.local", ".env"]) {
  try {
    process.loadEnvFile(file);
  } catch {
    // Archivo ausente: se usa DATABASE_URL del entorno (CI / Vercel).
  }
}

// `db:generate` no necesita conexión; `db:migrate` sí: sin URL no hay forma de aplicar migraciones.
const url = process.env.DIRECT_URL || process.env.DATABASE_URL || ""; // las migraciones van por la conexión directa de Neon (sin pooler) si existe
if (!url && process.argv.some((arg) => arg === "migrate" || arg === "push")) {
  throw new Error("DIRECT_URL o DATABASE_URL vacías: definí una en .env.local o .env antes de migrar (ver .env.example).");
}

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: { url },
  strict: true,
  verbose: true,
});
