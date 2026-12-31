import { inArray } from "drizzle-orm";
import { buyers, macbookPresets, macbooks, trips } from "@/db/schema";
import type { AppDb } from "@/db/types";
import type { Preview } from "./macbooks";

export interface CommitResult {
  inserted: number;
  alreadyImported: number;
  skipped: number;
  flaggedDuplicates: number;
  presetsCreated: number;
}

/**
 * Importa SOLO las filas sin errores (ok y review) en una transacción. Nunca borra ni pisa nada:
 *  - re-importar la misma planilla no duplica (huella `source_hash` única);
 *  - las filas "repetidas" y las que tienen errores se omiten y quedan en el reporte;
 *  - los posibles duplicados se importan marcados `dup_status = 'suspect'` con `dup_of_id` para que los revises.
 */
export async function commitPreview(db: AppDb, preview: Preview): Promise<CommitResult> {
  // Orden viaje → línea: el "original" de un posible duplicado (viaje más viejo) se inserta antes que su copia.
  const tripNo = (code: string) => Number(/\d+/.exec(code)?.[0] ?? 0);
  const importable = preview.rows
    .filter((r) => r.row && (r.status === "ok" || r.status === "review"))
    .sort((a, b) => tripNo(a.row!.tripCode) - tripNo(b.row!.tripCode) || a.line - b.line);
  const dupOf = new Map(preview.duplicates.map((d) => [d.duplicate, d.original]));
  const result: CommitResult = { inserted: 0, alreadyImported: 0, skipped: preview.rows.filter((r) => !(r.row && (r.status === "ok" || r.status === "review"))).length, flaggedDuplicates: 0, presetsCreated: 0 };

  await db.transaction(async (tx) => {
    const tripRows = await tx.select({ id: trips.id, code: trips.code }).from(trips);
    const tripId = new Map(tripRows.map((t) => [t.code.toUpperCase(), t.id]));
    const buyerRows = await tx.select({ id: buyers.id, name: buyers.name }).from(buyers);
    const buyerId = new Map(buyerRows.map((b) => [b.name, b.id]));

    const specs = new Map(importable.flatMap((r) => (r.row!.preset ? [[r.row!.preset.key, r.row!.preset] as const] : [])));
    const presetId = new Map<string, string>();
    if (specs.size > 0) {
      const existing = await tx.select({ id: macbookPresets.id, key: macbookPresets.key }).from(macbookPresets).where(inArray(macbookPresets.key, [...specs.keys()]));
      for (const e of existing) presetId.set(e.key, e.id);
      for (const [key, p] of specs) {
        if (presetId.has(key)) continue;
        const [created] = await tx
          .insert(macbookPresets)
          .values({ key, label: p.label, family: p.family, screenIn: p.screenIn === null ? null : String(p.screenIn), chip: p.chip, ramGb: p.ramGb, storageGb: p.storageGb })
          .returning({ id: macbookPresets.id });
        presetId.set(key, created!.id);
        result.presetsCreated++;
      }
    }

    const idByHash = new Map<string, string>();
    const existingHashes = await tx.select({ id: macbooks.id, hash: macbooks.sourceHash }).from(macbooks).where(inArray(macbooks.sourceHash, importable.map((r) => r.row!.sourceHash)));
    for (const e of existingHashes) if (e.hash) idByHash.set(e.hash, e.id);

    const lineHash = new Map(importable.map((r) => [r.line, r.row!.sourceHash]));
    for (const r of importable) {
      const m = r.row!;
      if (idByHash.has(m.sourceHash)) {
        result.alreadyImported++;
        continue;
      }
      const tid = tripId.get(m.tripCode.toUpperCase());
      if (!tid) throw new Error(`El viaje ${m.tripCode} no existe en la base: cargalo antes de importar.`);
      const originalLine = dupOf.get(r.line);
      const originalId = originalLine !== undefined ? idByHash.get(lineHash.get(originalLine) ?? "") : undefined;
      const [row] = await tx
        .insert(macbooks)
        .values({
          tripId: tid, purchaseNo: m.purchaseNo, orderId: m.orderId, tracking: m.tracking, nameRaw: m.nameRaw,
          presetId: m.preset ? presetId.get(m.preset.key) ?? null : null, macCode: m.macCode,
          priceUsd: String(m.priceUsd), shippingUsd: String(m.shippingUsd), orderDate: m.orderDate, pickupNo: m.pickupNo, pickupDate: m.pickupDate,
          expectedPriceArs: m.expectedPriceArs === null ? null : String(m.expectedPriceArs), salePriceArs: m.salePriceArs === null ? null : String(m.salePriceArs),
          saleStatus: m.saleStatus, saleDate: m.saleDate, collectionDate: m.collectionDate,
          fxPurchase: m.fxPurchase === null ? null : String(m.fxPurchase), fxRepurchaseUsd: m.fxRepurchaseUsd === null ? null : String(m.fxRepurchaseUsd),
          buyerId: m.buyerName ? buyerId.get(m.buyerName) ?? null : null, notes: m.notes, sourceHash: m.sourceHash,
          dupStatus: originalLine !== undefined ? "suspect" : "none", dupOfId: originalId ?? null,
        })
        .onConflictDoNothing({ target: macbooks.sourceHash })
        .returning({ id: macbooks.id });
      if (!row) {
        result.alreadyImported++;
        continue;
      }
      idByHash.set(m.sourceHash, row.id);
      result.inserted++;
      if (originalLine !== undefined) result.flaggedDuplicates++;
    }
  });
  return result;
}
