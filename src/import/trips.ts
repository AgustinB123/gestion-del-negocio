import { z } from "zod";
import { trips } from "@/db/schema";
import type { AppDb } from "@/db/types";
import type { TripRef } from "./macbooks";

/** Definición de viajes para el importador (archivo JSON): se crean si no existen, nunca se pisan los existentes. */
export const tripDefSchema = z
  .object({
    code: z.string().regex(/^V\d+$/i),
    month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    slots: z.number().int().min(1).default(1),
    fxReference: z.number().positive(),
    allocationMethod: z.enum(["equal", "by_cost"]).default("equal"),
    status: z.enum(["planificado", "en_curso", "cerrado"]).default("cerrado"),
    notes: z.string().optional(),
  })
  .refine((t) => t.endDate >= t.startDate, { message: "endDate es anterior a startDate" });
export type TripDef = z.infer<typeof tripDefSchema>;

export const parseTripDefs = (json: unknown): TripDef[] => z.array(tripDefSchema).parse(json).map((t) => ({ ...t, code: t.code.toUpperCase() }));
export const toTripRefs = (defs: TripDef[]): TripRef[] => defs.map((t) => ({ code: t.code, startDate: t.startDate, endDate: t.endDate, fxReference: t.fxReference }));

export async function upsertTrips(db: AppDb, defs: TripDef[]): Promise<number> {
  let created = 0;
  for (const t of defs) {
    const rows = await db
      .insert(trips)
      .values({ code: t.code, month: t.month, startDate: t.startDate, endDate: t.endDate, slots: t.slots, fxReference: String(t.fxReference), allocationMethod: t.allocationMethod, status: t.status, notes: t.notes ?? null })
      .onConflictDoNothing()
      .returning({ id: trips.id });
    created += rows.length;
  }
  return created;
}
