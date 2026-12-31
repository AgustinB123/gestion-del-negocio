# Traslado de gastos de viaje → Cosas Sueltas

## Ajustes (base > variable de entorno > default seguro)
| Clave | Valores | Default |
|---|---|---|
| `expense_transfer_mode` | `archive_exclude` · `delete_after_move` · `keep_reference_only` | `archive_exclude` |
| `transfer_include_trip_link` | `true` / `false` | `true` |
| `transfer_default_status` | `en_prueba` · `vendiendo` · `descartado` | `en_prueba` |
| `transfer_recalc_mode` | `auto` (devuelve el resumen recalculado) · `manual` | `auto` |

| Modo | Gasto original | Cuenta en el viaje | Auditoría |
|---|---|---|---|
| `archive_exclude` | `status = archived`, oculto | no | `expense_transfers` + `moved_to_loose_item_id` |
| `keep_reference_only` | `status = moved_to_loose`, visible como "Transferido" | no (efecto 0) | ídem |
| `delete_after_move` | se borra en la misma transacción | no | queda `expense_transfers` con `snapshot` del gasto |

`transfer_include_trip_link = false` deja `source_trip_id` / `source_trip_expense_id` en null en la cosa suelta; la tabla interna `expense_transfers` igual guarda el vínculo (es el historial).

## API (Paso 1: protegida con `Authorization: Bearer <AUTH_SECRET>`, provisorio hasta tener sesión en el Paso 2)
- `POST /api/trip-expenses/:id/move` — body `{ overrides?: {name,category,notes,status,buyerId}, idempotencyKey? }` (o header `Idempotency-Key`). 201 si movió, 200 si ya estaba movido o es un reintento.
- `GET | PUT /api/settings/transfer` — leer / actualizar ajustes (PUT parcial y estricto).
- `POST /api/sync/outbox` — `{ entries: [...] }` con `MOVE_TRIP_EXPENSE_TO_LOOSE_ITEM`; un resultado por entrada.

## Offline
El cliente genera la `idempotencyKey` una sola vez al encolar (`buildMoveOutboxEntry`) y la reenvía igual en cada reintento. Si otro dispositivo ya movió el gasto: la entrada queda `applied` con `resolution: "server_wins"` y apunta a la cosa suelta existente (no se crea otra). Gasto inexistente → `failed / not_found`.

## Plan de UI (Paso 2, todavía no hay pantallas)
1. Vista de gastos del viaje: botón "Mover a Cosas Sueltas" por fila `active`. Modal rápido: nombre, categoría, estado (default = ajuste), notas → confirmar. Offline: encola con `buildMoveOutboxEntry` y marca la fila "moviendo…" hasta sincronizar.
2. Filas `moved_to_loose` con badge "Transferido" y monto tachado (efecto 0); `archived` detrás de "ver archivados".
3. Cosas Sueltas: badge `item.badge` ("Desde Viaje V4") que sale de `listLooseItems`; en el historial del viaje, `listExpenseTransfers`.
4. Ajustes: pantalla sobre `GET/PUT /api/settings/transfer`.
