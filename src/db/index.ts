import { neon, Pool } from "@neondatabase/serverless";
import { drizzle as drizzleHttp } from "drizzle-orm/neon-http";
import { drizzle as drizzleWs } from "drizzle-orm/neon-serverless";
import * as schema from "./schema";
import type { AppDb } from "./types";

function url() {
  const u = process.env.DATABASE_URL;
  if (!u) throw new Error("DATABASE_URL no está definida (ver .env.example).");
  return u;
}

/** Conexión perezosa por HTTP (lecturas simples y consultas sueltas). NO soporta transacciones. */
export function getDb() {
  return drizzleHttp(neon(url()), { schema });
}

/** Conexión por WebSocket con transacciones reales (traslados, importaciones). Una por pedido; se cierra al terminar. */
export async function withTxDb<T>(fn: (db: AppDb) => Promise<T>): Promise<T> {
  const pool = new Pool({ connectionString: url() });
  try {
    return await fn(drizzleWs({ client: pool, schema }));
  } finally {
    await pool.end();
  }
}
