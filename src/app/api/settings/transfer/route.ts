import { withTxDb } from "@/db";
import { requireApiAuth } from "@/lib/auth";
import { errorResponse } from "@/lib/http";
import { getTransferSettings, updateTransferSettings } from "@/services/settings";

export const runtime = "nodejs";

/** GET /api/settings/transfer — valores vigentes (base > entorno > default). */
export async function GET(req: Request) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    return Response.json(await withTxDb((db) => getTransferSettings(db)));
  } catch (e) {
    return errorResponse(e);
  }
}

/** PUT /api/settings/transfer — body parcial, ej. {"expense_transfer_mode":"keep_reference_only"}. Claves o valores desconocidos = 400. */
export async function PUT(req: Request) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    return Response.json(await withTxDb(async (db) => updateTransferSettings(db, await req.json().catch(() => ({})))));
  } catch (e) {
    return errorResponse(e);
  }
}
