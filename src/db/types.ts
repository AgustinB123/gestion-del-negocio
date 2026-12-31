import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type * as schema from "./schema";

/** Cualquier driver de Drizzle con transacciones (Neon por WebSocket en producción, PGlite en tests). */
export type AppDb = PgDatabase<PgQueryResultHKT, typeof schema>;
