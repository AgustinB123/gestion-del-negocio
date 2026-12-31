#!/usr/bin/env python3
"""
Conversor TEMPORAL: "Macbooks ordenes.xlsx" (Hoja 1) -> data/trips.json, data/macbooks.tsv, data/expenses-and-loose.json, data/conversion-notes.json
Solo librería estándar. No sube nada a ningún lado; `data/` y `*.xlsx` están en .gitignore.

  python3 scripts/tools/xlsx_to_import.py "Macbooks ordenes.xlsx"

Regla de oro: NUNCA se corrige algo en silencio. Cada corrección o duda queda en conversion-notes.json (y en la columna Notas del equipo).
"""
import json, re, sys, datetime as dt
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))
from xlsx_reader import read

SRC = sys.argv[1] if len(sys.argv) > 1 else "Macbooks ordenes.xlsx"
OUT = Path("data"); OUT.mkdir(exist_ok=True)
BUYERS = {"yo": "Agustín", "manu": "Manu", "elias": "Elías", "la vieja": "La vieja"}  # 'yo' = el dueño del Excel (a confirmar)
MONTHS = {"enero": 1, "febrero": 2, "marzo": 3, "abril": 4, "mayo": 5, "junio": 6, "julio": 7, "agosto": 8, "septiembre": 9, "setiembre": 9, "octubre": 10, "noviembre": 11, "diciembre": 12}
ITEM_WORDS = {"rompecabezas", "pilas", "auriculares", "ropa", "fundas", "compras"}  # van a Cosas Sueltas; el resto (uber, comida) queda como gasto del viaje
notes_log = []  # {excelRow, field, level, original, applied, why}

def log(row, field, level, original, applied, why):
    notes_log.append({"excelRow": row, "field": field, "level": level, "original": original, "applied": applied, "why": why})

def val(cells, i):
    return cells[i][0] if i in cells else None
def txt(v):
    return None if v is None else str(v).strip()
def iso(y, m, d):
    try: return dt.date(y, m, d).isoformat()
    except ValueError: return None

sheet = read(SRC)["Hoja 1"]
rows = {rn: cells for rn, cells in sheet}

# ---- 1) bloques por viaje ----
starts = [rn for rn, c in sheet if txt(val(c, 1)) == "Viaje"]
blocks = []
for k, s in enumerate(starts):
    end = (starts[k + 1] - 1) if k + 1 < len(starts) else max(rows)
    blocks.append((s, end))

def parse_text_date(s):
    """Texto de fecha del Excel -> (iso, kind). Los textos vienen en formato EE.UU. (m/d/aaaa)."""
    s = s.strip()
    m = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})", s)
    if m: return s, "real"
    m = re.fullmatch(r"(\d{1,2})/(\d{1,2})/(\d{4})", s)
    if m:
        a, b, y = map(int, m.groups())
        if a > 12 >= b: return iso(y, b, a), "text-dmy"   # 25/8 -> dd/mm
        return iso(y, a, b), "text-mdy"                    # 8/18 -> mm/dd
    m = re.fullmatch(r"(\d{1,2})/(\d{1,2})(\d{4})", s)  # '12/122026': falta una barra
    if m:
        a, b, y = map(int, m.groups()); return iso(y, a, b), "missing-slash"
    return None, "unparseable"

trips, macs, expenses, purchases, stray, zero_rows = [], [], [], [], [], []
for (s, e) in blocks:
    h = rows[s]
    code = f"V{int(val(h, 0))}"
    month_name = (txt(val(h, 2)) or "").lower()
    fx_header = float(val(h, 5))
    desc = txt(val(h, 3)) or ""
    rng = re.match(r"(\d{1,2})/(\d{1,2})/(\d{4}) a (\d{1,2})/(\d{1,2})/(\d{4})\s+(\d+)\s+viajes", desc)
    year = None
    if rng:
        d1, m1, y1, d2, m2, y2, slots = map(int, rng.groups())
        start, end_d = iso(y1, m1, d1), iso(y2, m2, d2)
        if end_d < start:
            fixed = iso(y2, m1, d2)  # "23/11/2026" con inicio 22/12/2026: el mes de fin se tipeó mal
            log(s, f"{code} rango de fechas", "revisar", desc, f"{start} a {fixed}", f"el fin ({end_d}) es anterior al inicio; los retiros de {code} son el 22 y 23/12 -> se asumió 23/12/2026")
            end_d = fixed
        year = y1
        placeholder = False
    else:
        year = 2026
        start = end_d = "2026-12-31"; slots = None; placeholder = True
        log(s, f"{code} rango de fechas", "revisar", desc, "2026-12-31 (provisoria)", "el viaje aún no se hizo: la base exige fechas, se puso la de hoy; actualizala cuando haya fecha")
    month = f"{year}-{MONTHS[month_name]:02d}"
    block_rows = [rn for rn in sorted(rows) if s + 2 <= rn <= e]
    sub = next((rn for rn in block_rows if txt(val(rows[rn], 17)) == "SUB TOTAL"), e + 1)
    data_rows = [rn for rn in block_rows if rn < sub]
    mac_rows = [rn for rn in data_rows if isinstance(val(rows[rn], 0), (int, float)) and val(rows[rn], 3)]
    fx_rows = [val(rows[rn], 11) / val(rows[rn], 10) for rn in mac_rows if isinstance(val(rows[rn], 10), (int, float)) and isinstance(val(rows[rn], 11), (int, float)) and val(rows[rn], 10)]
    # K y L son fórmulas: leemos su valor cacheado
    trip = {"code": code, "month": month, "startDate": start, "endDate": end_d, "slots": slots or max(len(mac_rows), 1), "fxReference": fx_header, "allocationMethod": "equal",
            "status": "planificado" if placeholder else "cerrado", **({"notes": "Fechas provisorias: todavía no se viajó."} if placeholder else {})}
    trips.append(trip)

    # filas en cero (plantilla vacía)
    for rn in data_rows:
        c = rows[rn]
        if rn not in mac_rows and any(isinstance(val(c, i), (int, float)) for i in (10, 11, 12, 15, 16)) and all((val(c, i) in (0, None)) for i in (0, 1, 2, 3, 4, 10, 11, 12, 15, 16)):
            zero_rows.append({"excelRow": rn, "trip": code})

    # dólar efectivo con el que el Excel calculó cada fila
    eff = {}
    for rn in mac_rows:
        c = rows[rn]; k, l = val(c, 10), val(c, 11)
        if isinstance(k, (int, float)) and isinstance(l, (int, float)) and k: eff[rn] = round(l / k, 4)
    fx_note = None
    if eff and set(eff.values()) != {fx_header}:
        used = sorted(set(eff.values()))
        used_s = ", ".join(f"{u:g}" for u in used)
        if placeholder:
            fx_note = f"Dólar de compra {fx_header:g} (encabezado). El Excel calculó esta fila con {used_s}: diferencia consciente, se usa {fx_header:g}."
            log(s, f"{code} dólar", "decidido", f"filas calculadas con {used_s}", f"{fx_header:g}", "decisión del dueño: V5 usa el dólar del encabezado")
        else:
            fx_note = f"Dólar del encabezado del Excel: {fx_header:g}; el Excel calculó con {used_s} y se conserva {used_s}."
            log(s, f"{code} dólar", "decidido", f"encabezado {fx_header:g}", used_s, "decisión del dueño: se conserva el dólar con el que el Excel calculó cada fila")
            trip["fxReference"] = used[0]
        trip["notes"] = " ".join(filter(None, [trip.get("notes"), fx_note]))

    # ---- macbooks ----
    resolved_by_order = {}
    for rn in mac_rows:
        c = rows[rn]
        order = val(c, 1)
        raw = val(c, 5)
        resolved_by_order[rn] = (order, raw)
    for rn in mac_rows:
        c = rows[rn]
        n = []
        order, tracking, name = val(c, 1), val(c, 2), txt(val(c, 3))
        cod = txt(val(c, 9))
        if cod and re.fullmatch(r"x+", cod, re.I):
            log(rn, "COD MAC", "revisar", cod, "(vacío)", "es un relleno 'xxxxxxxxx'"); n.append(f"COD MAC original: {cod}"); cod = None
        track = txt(tracking)
        if track and track.lower() == "cellshop": n.append("Tracking original: 'cellshop' (no es un tracking: ¿tienda?)")
        # estado + fechas de venta
        sale_raw, cobro_raw, price = val(c, 13), val(c, 14), val(c, 12)
        status, sale_date, cobro, expected, sale_price = "en_stock", None, None, None, None
        if isinstance(sale_raw, str) and sale_raw.strip().lower() == "fallada":
            status = "fallada"; expected = price
        elif sale_raw:
            d, _ = parse_text_date(str(sale_raw)); status = "vendida"; sale_date = d; sale_price = price
        else:
            expected = price
        if cobro_raw:
            d, kind = parse_text_date(str(cobro_raw))
            if kind == "missing-slash":
                log(rn, "Dia Cobro", "corregida", str(cobro_raw), d, "falta una barra ('12/122026'): coincide con el día de venta"); n.append(f"Fecha cobro corregida de '{cobro_raw}'")
            cobro = d
            if d and sale_date and abs(int(d[:4]) - int(sale_date[:4])) > 1:
                log(rn, "Dia Cobro", "pendiente", str(cobro_raw), "(vacío)", f"cobro en {d[:4]} con venta {sale_date}: queda pendiente de revisión, no se asume ninguna fecha")
                n.append(f"REVISAR cobro: el Excel dice {cobro_raw} (typo de año); cobro pendiente")
                cobro = None
        # fecha de pedido (la más delicada)
        order_date, odk = parse_text_date(str(val(c, 5))) if val(c, 5) else (None, None)
        buyer_raw = txt(val(c, 22))
        buyer = None
        if buyer_raw:
            buyer = BUYERS.get(buyer_raw.lower())
            if buyer is None: buyer = buyer_raw; log(rn, "Comprador", "revisar", buyer_raw, buyer_raw, "comprador sin mapeo")
        extra = txt(val(c, 23))
        if extra: n.append(extra)
        if fx_note and (placeholder or False): n.append(fx_note)
        if name and "(2023)" in name and "M3" in name:
            n.append("REVISAR: precio USD igual al de una 16\" M1 Pro y venta esperada muy alta; posible precio copiado")
            log(rn, "precio", "revisar", f"USD {val(c, 4)} / venta {price}", "sin cambios", "MacBook Pro 2023 M3 Pro con el mismo precio USD que una 16\" M1 Pro: ¿typo?")
        macs.append({"excelRow": rn, "trip": code, "no": int(val(c, 0)), "order": order, "tracking": track, "name": name, "cod": cod, "price": val(c, 4), "ship": val(c, 6) or 0,
                     "orderDate": order_date, "orderKind": odk, "orderRaw": val(c, 5), "pickupNo": val(c, 7), "pickupDate": val(c, 8), "expected": expected, "salePrice": sale_price,
                     "status": status, "saleDate": sale_date, "cobro": cobro, "fx": (fx_header if placeholder else eff.get(rn)), "buyer": buyer, "notes": n})

    # ---- gastos del viaje (col R/S) y compras (T/U/V) ----
    for rn in data_rows:
        c = rows[rn]
        g, gv = txt(val(c, 17)), val(c, 18)
        if g and isinstance(gv, (int, float)):
            concept = re.sub(r"\s+", " ", re.sub(r"(?i)^pasajes?\s*[x×]\s*(\d+)$", lambda m: f"Pasajes ×{m.group(1)}", g)).strip()
            concept = concept[0].upper() + concept[1:]
            expenses.append({"trip": code, "excelRow": rn, "kind": "obligatorio", "concept": concept, "currency": "ARS", "amount": gv, "allocate": True})
        t, u, v = txt(val(c, 19)), val(c, 20), val(c, 21)
        if t and isinstance(u, (int, float)):
            if u == 0:
                log(rn, "Compras", "info", f"{t} = 0", "(omitida)", "monto 0"); continue
            fxp = round(v / u, 4) if isinstance(v, (int, float)) and u else fx_header
            is_item = t.lower() in ITEM_WORDS
            purchases.append({"trip": code, "excelRow": rn, "concept": t if t.lower() != "compras" else "Compras (sin detalle)", "currency": "USD", "amount": u, "fx": fxp,
                              "target": "loose_item" if is_item else "trip_expense", **({} if is_item else {"kind": "imprevisto", "allocate": False})})
    # referencias sueltas / textos fuera de columnas
    for rn in data_rows:
        if rn in mac_rows: continue
        c = rows[rn]
        for i, v in c.items():
            x = v[0]
            if x in (None, "", " ", 0): continue
            if i in (17, 18, 19, 20, 21): continue
            if i in (10, 11, 12, 15, 16) and isinstance(x, (int, float)) and x == 0: continue
            stray.append({"trip": code, "excelRow": rn, "col": i, "value": x})
    # bloque V4: referencia suelta debajo de la tabla (fila del SUB TOTAL, col B)
    for rn in range(sub, e + 1):
        if rn in rows and isinstance(val(rows[rn], 1), (int, float)):
            stray.append({"trip": code, "excelRow": rn, "col": 1, "value": val(rows[rn], 1)})

# ---- 2) fechas de pedido: día/mes invertidos (se detectan por el Nro. de orden, que crece con el tiempo) ----
known = sorted([(m["order"], m["orderDate"]) for m in macs if m["orderDate"] and m["orderKind"] in ("text-mdy", "text-dmy") or (m["orderDate"] and m["orderKind"] == "real" and int(m["orderDate"][8:]) > 12)])
def bounds(order, tol=4):
    lo = [d for o, d in known if o <= order]; hi = [d for o, d in known if o >= order]
    L = dt.date.fromisoformat(lo[-1]) - dt.timedelta(days=tol) if lo else None
    H = dt.date.fromisoformat(hi[0]) + dt.timedelta(days=tol) if hi else None
    return L, H
def fits(d, order):
    L, H = bounds(order); x = dt.date.fromisoformat(d)
    return (L is None or x >= L) and (H is None or x <= H)
pending = [m for m in macs if m["orderKind"] == "real" and int(m["orderDate"][8:]) <= 12 and m["orderDate"][5:7] != m["orderDate"][8:]]
for _ in range(3):
    for m in list(pending):
        y, mo, d = map(int, m["orderDate"].split("-"))
        cands = []
        for label, cand in (("original", m["orderDate"]), ("día/mes invertidos", iso(y, d, mo)), ("año 2026", iso(2026, mo, d)), ("día/mes invertidos + año 2026", iso(2026, d, mo))):
            if cand and fits(cand, m["order"]) and cand not in [c[1] for c in cands]: cands.append((label, cand))
        if len(cands) == 1:
            label, cand = cands[0]
            if cand != m["orderDate"]:
                conf = "alta" if label == "día/mes invertidos" else "media"
                log(m["excelRow"], "F pedido", "corregida", m["orderRaw"], cand, f"{label}: el Nro. de orden {m['order']} calza cronológicamente con esa fecha y no con la original (confianza {conf})")
                m["notes"].append(f"Fecha pedido corregida de {m['orderRaw']} ({label})")
                m["orderDate"] = cand
            known.append((m["order"], m["orderDate"])); known.sort(); pending.remove(m)
        elif len(cands) == 0:
            pass
for m in pending:
    log(m["excelRow"], "F pedido", "revisar", m["orderRaw"], m["orderDate"], "fecha ambigua (día ≤ 12): no se pudo confirmar con el Nro. de orden; se dejó tal cual")

# ---- 3) referencia suelta 73076720 ----
for st in stray:
    if st["col"] == 1:
        tgt = next((m for m in macs if m["order"] == st["value"]), None)
        if tgt:
            tgt["notes"].append(f"Aparece también como referencia suelta '{st['value']}' en {st['trip']} (Excel fila {st['excelRow']}): revisar")
            log(st["excelRow"], "referencia suelta", "revisar", str(st["value"]), f"nota en {tgt['trip']} #{tgt['no']}", f"el Nro. de orden {st['value']} corresponde a {tgt['trip']} (fila {tgt['excelRow']}, nota 'pidiendo reembolso'); en {st['trip']} no tiene datos")

# ---- 4) salidas ----
def n(x):
    if x is None: return ""
    if isinstance(x, float) and x == int(x): return str(int(x))
    return str(x)
HEAD = ["Viaje", "Nro compra", "Order ID", "Tracking", "Nombre", "Cod Mac", "Precio USD", "Envío USD", "Fecha pedido", "Nro retiro", "Fecha retiro", "Precio esperado ARS", "Precio venta ARS", "Estado", "Fecha venta", "Fecha cobro", "FX compra", "Comprador", "Notas"]
lines = ["\t".join(HEAD)]
for m in macs:
    notes = " | ".join([f"[Excel fila {m['excelRow']}]"] + m["notes"])
    cells = [m["trip"], m["no"], m["order"], m["tracking"], m["name"], m["cod"], m["price"], m["ship"], m["orderDate"], m["pickupNo"], m["pickupDate"], m["expected"], m["salePrice"], m["status"], m["saleDate"], m["cobro"], m["fx"], m["buyer"], notes]
    lines.append("\t".join(n(x).replace("\t", " ").replace("\n", " ") for x in cells))
(OUT / "macbooks.tsv").write_text("\n".join(lines) + "\n", encoding="utf-8")
(OUT / "trips.json").write_text(json.dumps(trips, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
(OUT / "expenses-and-loose.json").write_text(json.dumps({"tripExpenses": expenses, "purchases": purchases}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
(OUT / "conversion-notes.json").write_text(json.dumps({"corrections": notes_log, "strayCells": stray, "zeroRowsIgnored": zero_rows}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print(f"{len(trips)} viajes · {len(macs)} equipos · {len(expenses)} gastos de viaje · {len(purchases)} compras · {len(notes_log)} avisos de conversión · {len(zero_rows)} filas en cero ignoradas")
