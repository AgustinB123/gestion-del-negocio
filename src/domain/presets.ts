import { normalizeText } from "./normalize";

export interface PresetSpec {
  key: string;
  label: string;
  family: "MacBook Pro" | "MacBook Air";
  screenIn: number | null;
  chip: string;
  ramGb: number;
  storageGb: number;
}

const toGb = (n: number, unit: string | undefined) => (unit?.toLowerCase().startsWith("t") ? n * 1024 : n);

/**
 * Normaliza el nombre crudo de la planilla ("Apple MacBook Pro 14'' M1 Pro 16GB/512GB SSD", "mbp 14 m1pro 16 512")
 * a una configuración única. Devuelve null si no puede determinar familia, chip, RAM y almacenamiento
 * (no inventa: el equipo queda sin preset para revisar a mano).
 */
export function parsePreset(nameRaw: string): PresetSpec | null {
  const t = normalizeText(nameRaw).replace(/['"”“´`]|pulgadas|inch/g, " ").replace(/\s+/g, " ");
  const family: PresetSpec["family"] | null = /\b(air|mba)\b/.test(t) ? "MacBook Air" : /\b(pro|mbp)\b|macbook pro/.test(t) ? "MacBook Pro" : null;
  if (!family) return null;
  const chipMatch = /\bm\s?([1-9])\s?(pro|max|ultra)?\b/.exec(t);
  if (!chipMatch) return null;
  const chip = `M${chipMatch[1]}${chipMatch[2] ? ` ${chipMatch[2][0]!.toUpperCase()}${chipMatch[2].slice(1)}` : ""}`;
  // La pantalla es el primer 13/14/15/16 que no sea RAM/almacenamiento (esos van seguidos de gb/tb).
  const screenIn = [...t.replace(chipMatch[0], " ").matchAll(/\b(13|14|15|16)(?:\.\d)?\b(?!\s?(?:gb|tb|g\b))/g)][0]?.[1];
  const sizes = [...t.matchAll(/\b(\d{1,4})\s?(gb|tb|g)\b/g)].map((m) => toGb(Number(m[1]), m[2]));
  let ram: number | undefined, storage: number | undefined;
  if (sizes.length >= 2) {
    const sorted = [...sizes].sort((a, b) => a - b);
    ram = sorted[0];
    storage = sorted[sorted.length - 1];
  } else {
    // "16/512" sin unidades
    const pair = /\b(8|16|18|24|32|36|48|64|96|128)\s?(?:\/\s?|\s)(128|256|512|1024|1|2|4|8)\b/.exec(t.replace(chipMatch[0], " "));
    if (!pair) return null;
    ram = Number(pair[1]);
    storage = Number(pair[2]) <= 8 ? Number(pair[2]) * 1024 : Number(pair[2]);
  }
  if (!ram || !storage || ram >= storage) return null;
  const screenNum = screenIn ? Number(screenIn) : null;
  const key = `${family === "MacBook Pro" ? "mbp" : "mba"}-${screenNum ?? "x"}-${chip.toLowerCase().replace(" ", "")}-${ram}-${storage}`;
  const storageLabel = storage >= 1024 ? `${storage / 1024}TB` : `${storage}GB`;
  const label = `${family}${screenNum ? ` ${screenNum}"` : ""} ${chip} ${ram}GB/${storageLabel}`;
  return { key, label, family, screenIn: screenNum, chip, ramGb: ram, storageGb: storage };
}
