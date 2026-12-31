import { inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { appSettings, LOOSE_STATUSES, TRANSFER_MODES } from "@/db/schema";
import type { AppDb } from "@/db/types";

export const RECALC_MODES = ["auto", "manual"] as const;

/** Claves y valores válidos del traslado gasto → cosa suelta. */
const fields = {
  /** Qué pasa con el gasto original. `archive_exclude` es el más seguro: no pierde nada y no duplica totales. */
  expense_transfer_mode: z.enum(TRANSFER_MODES),
  /** ¿La cosa suelta conserva `source_trip_id` / `source_trip_expense_id`? */
  transfer_include_trip_link: z.boolean(),
  transfer_default_status: z.enum(LOOSE_STATUSES),
  /** `auto`: el traslado devuelve el resumen del viaje ya recalculado. `manual`: no lo calcula (lo pide la UI cuando quiere). */
  transfer_recalc_mode: z.enum(RECALC_MODES),
};
export type TransferSettings = { [K in keyof typeof fields]: z.infer<(typeof fields)[K]> };
export const TransferSettingsPatch = z.object(fields).partial().strict();

/** Default seguro: archiva (no borra), conserva el vínculo, estado inicial "en prueba" y recalcula. */
export const DEFAULT_TRANSFER_SETTINGS: TransferSettings = {
  expense_transfer_mode: "archive_exclude",
  transfer_include_trip_link: true,
  transfer_default_status: "en_prueba",
  transfer_recalc_mode: "auto",
};

const ENV_NAMES: Record<keyof TransferSettings, string> = {
  expense_transfer_mode: "EXPENSE_TRANSFER_MODE",
  transfer_include_trip_link: "TRANSFER_INCLUDE_TRIP_LINK",
  transfer_default_status: "TRANSFER_DEFAULT_STATUS",
  transfer_recalc_mode: "TRANSFER_RECALC_MODE",
};

type Source = Partial<Record<keyof TransferSettings, unknown>>;

/** Valida clave por clave: un valor inválido se ignora y cae al siguiente nivel (nunca rompe el traslado). */
function pick(source: Source): Partial<TransferSettings> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(fields) as (keyof TransferSettings)[]) {
    if (source[key] === undefined) continue;
    const parsed = fields[key].safeParse(source[key]);
    if (parsed.success) out[key] = parsed.data;
  }
  return out as Partial<TransferSettings>;
}

export function transferSettingsFromEnv(env: Record<string, string | undefined> = process.env): Partial<TransferSettings> {
  const raw: Source = {};
  for (const key of Object.keys(ENV_NAMES) as (keyof TransferSettings)[]) {
    const v = env[ENV_NAMES[key]]?.trim();
    if (!v) continue;
    raw[key] = key === "transfer_include_trip_link" ? (v === "true" ? true : v === "false" ? false : v) : v;
  }
  return pick(raw);
}

/** Precedencia: base de datos (Ajustes) > variable de entorno > default seguro. */
export async function getTransferSettings(db: AppDb, env: Record<string, string | undefined> = process.env): Promise<TransferSettings> {
  const rows = await db.select().from(appSettings).where(inArray(appSettings.key, Object.keys(fields)));
  const stored = pick(Object.fromEntries(rows.map((r) => [r.key, r.value])));
  return { ...DEFAULT_TRANSFER_SETTINGS, ...transferSettingsFromEnv(env), ...stored };
}

/** Guarda solo las claves enviadas; valida estricto (clave o valor desconocido = error, no se guarda nada). */
export async function updateTransferSettings(db: AppDb, patch: unknown, env: Record<string, string | undefined> = process.env): Promise<TransferSettings> {
  const parsed = TransferSettingsPatch.parse(patch);
  const entries = Object.entries(parsed);
  if (entries.length > 0) {
    await db
      .insert(appSettings)
      .values(entries.map(([key, value]) => ({ key, value })))
      .onConflictDoUpdate({ target: appSettings.key, set: { value: sql`excluded.value`, updatedAt: sql`now()` } });
  }
  return getTransferSettings(db, env);
}
