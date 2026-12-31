import { createHash } from "node:crypto";
import type { SaleStatus } from "@/db/schema";
import { closest, normalizeText, parseDate, parseNumber } from "@/domain/normalize";
import { parsePreset, type PresetSpec } from "@/domain/presets";
import { parseDelimited } from "./table";

// ---------- Encabezados ----------

type Field =
  | "trip" | "purchaseNo" | "orderId" | "tracking" | "nameRaw" | "macCode" | "priceUsd" | "shippingUsd" | "orderDate" | "pickupNo"
  | "pickupDate" | "expectedPriceArs" | "salePriceArs" | "saleStatus" | "saleDate" | "collectionDate" | "fxPurchase" | "fxRepurchaseUsd" | "buyer" | "notes";

/** Alias aceptados por columna (comparados sin acentos ni mayúsculas). */
const HEADERS: Record<Field, string[]> = {
  trip: ["viaje", "trip", "nro viaje", "n viaje"],
  purchaseNo: ["nro compra", "n compra", "numero compra", "numero de compra", "nro de compra", "compra", "#"],
  orderId: ["order id", "orderid", "id pedido", "nro pedido", "pedido", "orden"],
  tracking: ["tracking", "seguimiento", "nro seguimiento", "tracking number"],
  nameRaw: ["nombre", "nombre raw", "nombre equipo", "equipo", "producto", "modelo", "descripcion"],
  macCode: ["cod mac", "codigo mac", "cod", "sku", "part number", "modelo cod"],
  priceUsd: ["precio usd", "precio u$s", "usd", "precio", "costo usd"],
  shippingUsd: ["envio usd", "envio", "shipping usd", "envio u$s"],
  orderDate: ["fecha pedido", "fecha de pedido", "pedido fecha", "fecha compra"],
  pickupNo: ["nro retiro", "n retiro", "numero retiro", "retiro"],
  pickupDate: ["fecha retiro", "fecha de retiro", "retiro fecha"],
  expectedPriceArs: ["precio esperado ars", "precio esperado", "esperado ars", "esperado"],
  salePriceArs: ["precio venta ars", "precio venta", "venta ars", "venta"],
  saleStatus: ["estado venta", "estado", "estado de venta"],
  saleDate: ["fecha venta", "fecha de venta"],
  collectionDate: ["fecha cobro", "fecha de cobro", "cobro"],
  fxPurchase: ["fx compra", "dolar compra", "tc compra", "tipo de cambio compra", "fx"],
  fxRepurchaseUsd: ["fx recompra usd", "fx recompra", "dolar recompra", "tc recompra"],
  buyer: ["comprador", "tarjeta", "quien compro", "compro"],
  notes: ["notas", "nota", "observaciones", "comentarios"],
};
const REQUIRED: Field[] = ["trip", "nameRaw", "priceUsd"];

export function mapHeaders(headers: string[]): { map: Partial<Record<Field, number>>; unknown: string[]; missing: Field[] } {
  const map: Partial<Record<Field, number>> = {};
  const unknown: string[] = [];
  headers.forEach((h, i) => {
    const n = normalizeText(h).replace(/[().:_-]/g, " ").replace(/\s+/g, " ").trim();
    const field = (Object.keys(HEADERS) as Field[]).find((f) => HEADERS[f].includes(n));
    if (field && map[field] === undefined) map[field] = i;
    else if (n !== "") unknown.push(h);
  });
  return { map, unknown, missing: REQUIRED.filter((f) => map[f] === undefined) };
}

// ---------- Tipos ----------

export interface TripRef {
  code: string;
  startDate: string;
  endDate: string;
  fxReference: number;
}
export interface BuyerRef {
  name: string;
}
export type IssueLevel = "error" | "warning" | "info";
export interface Issue {
  level: IssueLevel;
  field?: Field;
  message: string;
}

export interface MacRow {
  tripCode: string;
  purchaseNo: number | null;
  orderId: string | null;
  tracking: string | null;
  nameRaw: string;
  macCode: string | null;
  priceUsd: number;
  shippingUsd: number;
  orderDate: string | null;
  pickupNo: string | null;
  pickupDate: string | null;
  expectedPriceArs: number | null;
  salePriceArs: number | null;
  saleStatus: SaleStatus;
  saleDate: string | null;
  collectionDate: string | null;
  fxPurchase: number | null;
  fxRepurchaseUsd: number | null;
  buyerName: string | null;
  notes: string | null;
  preset: PresetSpec | null;
  sourceHash: string;
}

export interface PreviewRow {
  /** Número de fila en la planilla (la primera de datos es la 2). */
  line: number;
  /** ok = se importa; review = se importa pero hay avisos / posible duplicado; error = no se importa; repeated = fila idéntica ya vista (no se importa, no se borra nada). */
  status: "ok" | "review" | "error" | "repeated";
  issues: Issue[];
  row: MacRow | null;
}

export interface DuplicatePair {
  original: number;
  duplicate: number;
  reasons: string[];
  crossTrip: boolean;
  /** Entre el viaje 4 y el 5: el caso que querés revisar a mano. */
  v4v5: boolean;
}

export interface Preview {
  rows: PreviewRow[];
  duplicates: DuplicatePair[];
  headerProblems: { unknownColumns: string[]; missingRequired: Field[] };
  summary: { total: number; ok: number; review: number; error: number; repeated: number; duplicatePairs: number };
  presets: { key: string; label: string; units: number }[];
  /** Compradores que no están en el catálogo (hay que agregarlos para importar esas filas). */
  unknownBuyers: string[];
}

// ---------- Normalizaciones ----------

const STATUS_ALIASES: Record<SaleStatus, string[]> = {
  en_stock: ["en stock", "stock", "disponible", "sin vender", "en_stock"],
  reservada: ["reservada", "reservado", "seña", "senia", "señada", "apartada"],
  vendida: ["vendida", "vendido", "venta", "cobrada", "cobrado", "entregada"],
  fallada: ["fallada", "fallado", "falla", "con falla", "defectuosa", "defectuoso", "rota", "roto", "devuelta", "garantia"],
};

export function normalizeStatus(raw: string): SaleStatus | null {
  const n = normalizeText(raw).replace(/_/g, " ");
  if (n === "") return "en_stock";
  for (const [status, aliases] of Object.entries(STATUS_ALIASES) as [SaleStatus, string[]][]) if (aliases.some((a) => normalizeText(a) === n)) return status;
  const all = Object.entries(STATUS_ALIASES).flatMap(([s, aliases]) => aliases.map((a) => ({ s: s as SaleStatus, a: normalizeText(a) })));
  const near = closest(n, all.map((x) => x.a), 2);
  return near ? (all.find((x) => x.a === near)?.s ?? null) : null;
}

/** Comprador del catálogo: igual sin acentos, prefijo ("Manuel" ~ "Manu") o con un typo de hasta 1 letra. */
export function matchBuyer(raw: string, catalog: string[]): { name: string; exact: boolean } | null {
  const n = normalizeText(raw);
  const exact = catalog.find((c) => normalizeText(c) === n);
  if (exact) return { name: exact, exact: true };
  const prefix = catalog.filter((c) => n.length >= 3 && (normalizeText(c).startsWith(n) || n.startsWith(normalizeText(c))));
  if (prefix.length === 1) return { name: prefix[0]!, exact: false };
  const near = closest(raw, catalog, 1);
  return near ? { name: near, exact: false } : null;
}

const tripCodeOf = (raw: string) => {
  const m = /(\d+)/.exec(raw);
  return m ? `V${Number(m[1])}` : raw.trim().toUpperCase();
};
const clean = (v: string | undefined) => {
  const s = (v ?? "").trim();
  return s === "" || s === "-" ? null : s;
};

export const hashRow = (r: Pick<MacRow, "tripCode" | "purchaseNo" | "orderId" | "tracking" | "nameRaw" | "priceUsd" | "orderDate">) =>
  createHash("sha256")
    .update([r.tripCode, r.purchaseNo ?? "", normalizeText(r.orderId ?? ""), normalizeText(r.tracking ?? ""), normalizeText(r.nameRaw), r.priceUsd, r.orderDate ?? ""].join("|"))
    .digest("hex")
    .slice(0, 32);

const addDays = (iso: string, days: number) => new Date(Date.parse(iso) + days * 86_400_000).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
/** Más de esto entre venta y cobro se considera sospechoso (un cobro en 2029 por una venta de 2026 es un typo de año). */
const MAX_DAYS_SALE_TO_COLLECTION = 120;

// ---------- Vista previa ----------

export interface PreviewContext {
  trips: TripRef[];
  buyers: BuyerRef[];
}

/** No toca la base: valida, normaliza y detecta duplicados. Lo que sale de acá es lo que `commitPreview` importa. */
export function buildPreview(text: string, ctx: PreviewContext): Preview {
  const table = parseDelimited(text);
  const header = table[0] ?? [];
  const { map, unknown, missing } = mapHeaders(header);
  const trips = new Map(ctx.trips.map((t) => [t.code.toUpperCase(), t]));
  const catalog = ctx.buyers.map((b) => b.name);
  const unknownBuyers = new Set<string>();
  const rows: PreviewRow[] = [];

  if (missing.length === 0) {
    for (let i = 1; i < table.length; i++) {
      const cells = table[i]!;
      const get = (f: Field) => (map[f] === undefined ? undefined : cells[map[f]!]);
      const issues: Issue[] = [];
      const err = (field: Field, message: string) => issues.push({ level: "error", field, message });
      const warn = (field: Field | undefined, message: string) => issues.push({ level: "warning", ...(field ? { field } : {}), message });
      const num = (f: Field) => {
        const r = parseNumber(get(f));
        if (!r.ok) {
          err(f, r.reason);
          return null;
        }
        return r.value;
      };
      const dt = (f: Field) => {
        const r = parseDate(get(f));
        if (!r.ok) {
          err(f, r.reason);
          return null;
        }
        return r.value;
      };

      const tripCode = tripCodeOf(get("trip") ?? "");
      const trip = trips.get(tripCode);
      if (!trip) err("trip", `el viaje "${get("trip")}" no existe (viajes cargados: ${[...trips.keys()].join(", ") || "ninguno"})`);
      const nameRaw = clean(get("nameRaw"));
      if (!nameRaw) err("nameRaw", "falta el nombre del equipo");
      const priceUsd = num("priceUsd");
      if (priceUsd === null && !issues.some((x) => x.field === "priceUsd")) err("priceUsd", "falta el precio en USD");
      if (priceUsd !== null && priceUsd < 0) err("priceUsd", "el precio no puede ser negativo");
      const shippingUsd = num("shippingUsd") ?? 0;
      const purchaseRaw = num("purchaseNo");
      if (purchaseRaw !== null && (!Number.isInteger(purchaseRaw) || purchaseRaw < 1)) err("purchaseNo", `"${get("purchaseNo")}" no es un número de compra válido`);

      const orderDate = dt("orderDate"), pickupDate = dt("pickupDate"), saleDate = dt("saleDate"), collectionDate = dt("collectionDate");
      const expectedPriceArs = num("expectedPriceArs"), salePriceArs = num("salePriceArs"), fxPurchase = num("fxPurchase"), fxRepurchaseUsd = num("fxRepurchaseUsd");

      const statusRaw = get("saleStatus") ?? "";
      let saleStatus = normalizeStatus(statusRaw);
      if (saleStatus === null) {
        err("saleStatus", `estado "${statusRaw}" no reconocido (usá: en_stock, reservada, vendida, fallada)`);
        saleStatus = "en_stock";
      } else if (normalizeText(statusRaw).replace(/ /g, "_") !== saleStatus && normalizeText(statusRaw) !== "") {
        issues.push({ level: "info", field: "saleStatus", message: `"${statusRaw.trim()}" se interpretó como ${saleStatus}` });
      }

      // Comprador
      let buyerName: string | null = null;
      const buyerRaw = clean(get("buyer"));
      if (buyerRaw) {
        const m = matchBuyer(buyerRaw, catalog);
        if (m) {
          buyerName = m.name;
          if (!m.exact) issues.push({ level: "info", field: "buyer", message: `"${buyerRaw}" se tomó como ${m.name}` });
        } else {
          unknownBuyers.add(buyerRaw);
          err("buyer", `el comprador "${buyerRaw}" no está en el catálogo (agregalo o corregí el nombre)`);
        }
      }

      // Coherencia de fechas: un typo de año/mes suele mostrarse como fechas fuera de orden.
      const chain: [string, string | null][] = [["pedido", orderDate], ["retiro", pickupDate], ["venta", saleDate], ["cobro", collectionDate]];
      const present = chain.filter((c): c is [string, string] => c[1] !== null);
      for (let k = 1; k < present.length; k++) {
        if (present[k]![1] < present[k - 1]![1]) warn(undefined, `la fecha de ${present[k]![0]} (${present[k]![1]}) es anterior a la de ${present[k - 1]![0]} (${present[k - 1]![1]}): ¿typo?`);
      }
      if (saleDate && collectionDate && daysBetween(saleDate, collectionDate) > MAX_DAYS_SALE_TO_COLLECTION) {
        warn("collectionDate", `el cobro (${collectionDate}) es ${daysBetween(saleDate, collectionDate)} días posterior a la venta (${saleDate}): ¿typo de año?`);
      }
      if (trip) {
        for (const [f, d] of [["orderDate", orderDate], ["pickupDate", pickupDate]] as const) {
          if (d && (d < addDays(trip.startDate, -45) || d > addDays(trip.endDate, 20))) warn(f, `${f === "orderDate" ? "fecha de pedido" : "fecha de retiro"} ${d} está lejos del viaje ${trip.code} (${trip.startDate} a ${trip.endDate})`);
        }
        if (fxPurchase !== null && (fxPurchase < trip.fxReference * 0.7 || fxPurchase > trip.fxReference * 1.3)) warn("fxPurchase", `fx de compra ${fxPurchase} muy distinto al de referencia del viaje (${trip.fxReference})`);
      }
      if (priceUsd !== null && (priceUsd < 300 || priceUsd > 6000)) warn("priceUsd", `precio USD ${priceUsd} fuera de lo habitual para una MacBook (300–6000): ¿typo?`);
      if (saleStatus === "vendida" && salePriceArs === null) warn("salePriceArs", "está vendida pero no tiene precio de venta");
      if (saleStatus === "vendida" && saleDate === null) warn("saleDate", "está vendida pero no tiene fecha de venta");
      if (saleStatus !== "vendida" && (salePriceArs !== null || saleDate !== null)) warn("saleStatus", `tiene precio/fecha de venta pero el estado es ${saleStatus}`);
      if (collectionDate && !saleDate) warn("collectionDate", "tiene fecha de cobro sin fecha de venta");
      if (saleStatus === "fallada") issues.push({ level: "info", field: "saleStatus", message: "equipo fallado: cuenta como pérdida de su costo total en el viaje" });

      const preset = nameRaw ? parsePreset(nameRaw) : null;
      if (nameRaw && !preset) warn("nameRaw", `no se pudo normalizar la configuración de "${nameRaw}" (queda sin preset para revisar)`);

      const hasError = issues.some((x) => x.level === "error");
      if (hasError || !nameRaw || priceUsd === null) {
        rows.push({ line: i + 1, status: "error", issues, row: null });
        continue;
      }
      const base = { tripCode, purchaseNo: purchaseRaw, orderId: clean(get("orderId")), tracking: clean(get("tracking")), nameRaw, priceUsd, orderDate };
      rows.push({
        line: i + 1,
        status: issues.some((x) => x.level === "warning") ? "review" : "ok",
        issues,
        row: {
          ...base,
          macCode: clean(get("macCode")), shippingUsd, pickupNo: clean(get("pickupNo")), pickupDate, expectedPriceArs, salePriceArs, saleStatus, saleDate, collectionDate,
          fxPurchase, fxRepurchaseUsd, buyerName, notes: clean(get("notes")), preset, sourceHash: hashRow(base),
        },
      });
    }
  }

  // Filas idénticas (misma huella): la segunda no se importa, pero queda listada.
  const seen = new Map<string, number>();
  for (const r of rows) {
    if (!r.row) continue;
    const first = seen.get(r.row.sourceHash);
    if (first !== undefined) {
      r.status = "repeated";
      r.issues.push({ level: "warning", message: `idéntica a la fila ${first}: no se importa (revisala; no se borró nada de tu planilla)` });
    } else seen.set(r.row.sourceHash, r.line);
  }

  const duplicates = findDuplicates(rows.filter((r) => r.row && r.status !== "repeated"));
  for (const d of duplicates) {
    const target = rows.find((r) => r.line === d.duplicate)!;
    target.issues.push({ level: "warning", message: `posible duplicado de la fila ${d.original}: ${d.reasons.join("; ")}` });
    if (target.status === "ok") target.status = "review";
  }

  const presets = new Map<string, { key: string; label: string; units: number }>();
  for (const r of rows) if (r.row?.preset && r.status !== "error" && r.status !== "repeated") {
    const p = presets.get(r.row.preset.key) ?? { key: r.row.preset.key, label: r.row.preset.label, units: 0 };
    p.units++;
    presets.set(p.key, p);
  }
  const count = (s: PreviewRow["status"]) => rows.filter((r) => r.status === s).length;
  return {
    rows,
    duplicates,
    headerProblems: { unknownColumns: unknown, missingRequired: missing },
    summary: { total: rows.length, ok: count("ok"), review: count("review"), error: count("error"), repeated: count("repeated"), duplicatePairs: duplicates.length },
    presets: [...presets.values()].sort((a, b) => b.units - a.units),
    unknownBuyers: [...unknownBuyers],
  };
}

const tripNumber = (code: string) => Number(/\d+/.exec(code)?.[0] ?? 0);

/**
 * Posibles duplicados. El "original" es la fila de viaje más antiguo (y, dentro del viaje, la primera).
 *  - mismo tracking en otro viaje, o mismo order id en otro viaje => muy probable (el mismo pedido cargado dos veces);
 *  - mismo nombre + precio + fecha de pedido en otro viaje => probable;
 *  - mismo tracking dentro del mismo viaje con otro nombre es normal (un pedido con varios equipos): no se marca.
 */
function findDuplicates(rows: PreviewRow[]): DuplicatePair[] {
  const ordered = [...rows].sort((a, b) => tripNumber(a.row!.tripCode) - tripNumber(b.row!.tripCode) || a.line - b.line);
  const pairs: DuplicatePair[] = [];
  const flagged = new Set<number>();
  for (let j = 0; j < ordered.length; j++) {
    for (let i = 0; i < j; i++) {
      const a = ordered[i]!.row!, b = ordered[j]!.row!;
      const cross = a.tripCode !== b.tripCode;
      const sameName = normalizeText(a.nameRaw) === normalizeText(b.nameRaw);
      const reasons: string[] = [];
      if (cross && a.tracking && normalizeText(a.tracking) === normalizeText(b.tracking ?? "")) reasons.push(`mismo tracking (${a.tracking}) en otro viaje`);
      if (cross && a.orderId && normalizeText(a.orderId) === normalizeText(b.orderId ?? "")) reasons.push(`mismo order id (${a.orderId}) en otro viaje`);
      if (cross && sameName && a.priceUsd === b.priceUsd && a.orderDate !== null && a.orderDate === b.orderDate) reasons.push("mismo equipo, precio y fecha de pedido en otro viaje");
      if (!cross && a.tracking && normalizeText(a.tracking) === normalizeText(b.tracking ?? "") && sameName && a.priceUsd === b.priceUsd) reasons.push("mismo tracking, nombre y precio dentro del viaje");
      if (reasons.length > 0 && !flagged.has(ordered[j]!.line)) {
        flagged.add(ordered[j]!.line);
        const nums = [tripNumber(a.tripCode), tripNumber(b.tripCode)].sort();
        pairs.push({ original: ordered[i]!.line, duplicate: ordered[j]!.line, reasons, crossTrip: cross, v4v5: nums[0] === 4 && nums[1] === 5 });
      }
    }
  }
  return pairs.sort((a, b) => a.duplicate - b.duplicate);
}
