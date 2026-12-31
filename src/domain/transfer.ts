import type { LooseOrigin } from "@/db/schema";

/** Etiqueta de trazabilidad para Cosas Sueltas e historial: "Desde Viaje V4". null si no viene de un viaje. */
export function traceBadge(item: { originType: LooseOrigin; sourceTripCode?: string | null }): string | null {
  if (item.originType !== "trip_expense_transfer") return null;
  return item.sourceTripCode ? `Desde Viaje ${item.sourceTripCode}` : "Desde un viaje";
}
