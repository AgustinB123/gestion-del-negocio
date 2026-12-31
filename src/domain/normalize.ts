/** Utilidades de normalización para datos de planilla (formato argentino, typos, acentos). Sin dependencias. */

/** minúsculas, sin acentos, espacios colapsados. */
export function normalizeText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

/** El candidato más parecido (distancia <= `max`), o null. Con empate no adivina: devuelve null. */
export function closest(value: string, candidates: readonly string[], max = 2): string | null {
  const v = normalizeText(value);
  const scored = candidates.map((c) => ({ c, d: levenshtein(v, normalizeText(c)) })).sort((x, y) => x.d - y.d);
  const best = scored[0];
  if (!best || best.d > max) return null;
  if (scored[1] && scored[1].d === best.d) return null;
  return best.c;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

/**
 * Número en formato AR o internacional: "1.234,56", "1,234.56", "$ 1.200.000", "USD 1299", "1299.5", "(150)".
 * Vacío/"-" => ok con null (campo ausente). Devuelve error si no se puede interpretar sin adivinar.
 */
export function parseNumber(raw: string | undefined | null): Parsed<number | null> {
  const s = (raw ?? "").trim();
  if (s === "" || s === "-" || s === "—") return { ok: true, value: null };
  let t = s.replace(/usd|u\$s|us\$|ars|\$|\s/gi, "");
  let negative = false;
  if (/^\(.*\)$/.test(t)) {
    negative = true;
    t = t.slice(1, -1);
  }
  if (t.startsWith("-")) {
    negative = true;
    t = t.slice(1);
  }
  if (!/^[0-9.,]+$/.test(t) || !/[0-9]/.test(t)) return { ok: false, reason: `"${s}" no es un número` };
  const lastDot = t.lastIndexOf("."), lastComma = t.lastIndexOf(",");
  let normalized: string;
  if (lastDot !== -1 && lastComma !== -1) {
    const decimal = lastDot > lastComma ? "." : ",";
    const thousands = decimal === "." ? "," : ".";
    normalized = t.split(thousands).join("").replace(decimal, ".");
  } else if (lastDot !== -1 || lastComma !== -1) {
    const sep = lastDot !== -1 ? "." : ",";
    const parts = t.split(sep);
    const tail = parts[parts.length - 1]!;
    // "1.234" / "1.234.567" => miles; "12.5" / "12,50" => decimales. Un solo separador con 3 dígitos detrás se toma como miles.
    normalized = parts.length > 2 || tail.length === 3 ? parts.join("") : `${parts[0]}.${tail}`;
  } else normalized = t;
  const n = Number(normalized);
  if (!Number.isFinite(n)) return { ok: false, reason: `"${s}" no es un número` };
  return { ok: true, value: negative ? -n : n };
}

const MIN_YEAR = 2020;
const MAX_YEAR = 2035;

/** Fecha d/m/aaaa (también d-m-aa, d.m.aa) o ISO aaaa-mm-dd. Rechaza días imposibles (31/02) y años fuera de rango. */
export function parseDate(raw: string | undefined | null): Parsed<string | null> {
  const s = (raw ?? "").trim();
  if (s === "" || s === "-") return { ok: true, value: null };
  let y: number, m: number, d: number;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(s);
  const dmy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(s);
  if (iso) [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])] as [number, number, number];
  else if (dmy) {
    [d, m] = [Number(dmy[1]), Number(dmy[2])] as [number, number];
    y = Number(dmy[3]);
    if (dmy[3]!.length === 2) y += 2000;
  } else return { ok: false, reason: `"${s}" no tiene formato de fecha (dd/mm/aaaa)` };
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return { ok: false, reason: `"${s}" no es una fecha real` };
  if (y < MIN_YEAR || y > MAX_YEAR) return { ok: false, reason: `"${s}": el año ${y} parece un error de tipeo` };
  return { ok: true, value: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` };
}
