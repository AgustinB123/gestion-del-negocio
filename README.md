# Gestión del Negocio

PWA offline-first (Next.js App Router · TypeScript estricto · Tailwind · Drizzle + Neon · Vercel).
**Paso 1:** base de datos, importador de MacBooks y fórmulas auditables. La interfaz y la cola offline llegan en los próximos pasos.

## Por qué Drizzle (y no Prisma)
1. Corre sobre el driver serverless de Neon sin motor binario (Prisma suma un engine pesado que complica Vercel y el arranque en frío).
2. Las migraciones son SQL plano versionado: se revisan a mano y se prueban en tests con Postgres embebido (PGlite) sin tocar Neon.
3. Los tipos salen del esquema y las restricciones (`CHECK`, únicos) viven en la base, no solo en el código.

## Archivos del Paso 1
| Archivo | Qué hace |
|---|---|
| `src/db/schema.ts` | Tablas: `trips`, `buyers`, `macbook_presets`, `macbooks`, `trip_expenses`, `loose_items`, `sync_outbox`, `idempotency_keys` |
| `drizzle/0000_esquema_inicial.sql` | Migración (incluye la siembra idempotente de compradores: Agustín, Manu, Elías) |
| `src/domain/normalize.ts` | Números y fechas en formato argentino, typos (Levenshtein), acentos |
| `src/domain/presets.ts` | "MacBook Pro 14'' M1 Pro 16GB/512GB" → preset normalizado (`mbp-14-m1pro-16-512`) |
| `src/domain/finance.ts` | Costo total, prorrateo, ganancia bruta/neta, margen % y ROI, con la fórmula escrita en cada resultado |
| `src/import/table.ts`, `macbooks.ts` | Lector TSV/CSV y vista previa con validaciones y detección de duplicados |
| `src/import/commit.ts`, `trips.ts` | Importación transaccional e idempotente; alta de viajes desde JSON |
| `scripts/import-macbooks.mts` | CLI: `import:preview` (no escribe) e `import:commit` |
| `drizzle/0001_traslado_gastos.sql` | Migración: estado del gasto, trazabilidad en cosas sueltas, `app_settings`, `expense_transfers` |
| `src/services/expense-transfer.ts`, `settings.ts`, `trip-summary.ts` | Traslado gasto → cosa suelta (transaccional, idempotente), ajustes y resumen del viaje |
| `src/sync/outbox.ts`, `src/app/api/**` | Cola offline `MOVE_TRIP_EXPENSE_TO_LOOSE_ITEM` y endpoints. Ver `docs/traslado-gastos.md` |
| `fixtures/` | Planilla y viajes de **ejemplo** (datos inventados) usados por los tests |

## Uso
```bash
npm install
npm run db:migrate                         # aplica el esquema en Neon (usa DATABASE_URL de .env.local)
npm run import:preview -- data/macbooks.tsv --trips data/trips.json   # revisá el reporte
npm run import:commit  -- data/macbooks.tsv --trips data/trips.json
```
`data/` está en `.gitignore`: tus planillas reales no se suben a GitHub.

## Fórmulas (todas en `src/domain/finance.ts`)
```
costo base (ARS)   = (precio_usd + envio_usd) × fx_compra        (si falta: dólar de referencia del viaje, indicado en el resultado)
gastos a repartir  = Σ gastos con allocate = true, en ARS (USD × fx del gasto o, si falta, el del viaje)
prorrateo equal    = gastos a repartir ÷ equipos del viaje
prorrateo by_cost  = gastos a repartir × costo base ÷ Σ costos base
costo total        = costo base + prorrateo        (reparto en centavos, mayor resto: la suma es exacta)
ganancia bruta     = precio − costo base           ganancia neta = precio − costo total
margen %           = neta ÷ precio × 100           ROI % = neta ÷ costo total × 100
fallada            = pérdida de su costo total (sigue absorbiendo prorrateo)
```
`compra_extra` (compras no esenciales) queda vinculada al viaje pero fuera del prorrateo; se informa aparte.
