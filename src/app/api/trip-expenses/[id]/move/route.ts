import { z } from "zod";
import { withTxDb } from "@/db";
import { requireApiAuth } from "@/lib/auth";
import { errorResponse } from "@/lib/http";
import { MoveOverrides, moveTripExpenseToLooseItem } from "@/services/expense-transfer";

export const runtime = "nodejs";

const Body = z.object({ overrides: MoveOverrides.optional(), idempotencyKey: z.string().min(8).max(200).optional() });

/** POST /api/trip-expenses/:id/move — "Mover a Cosas Sueltas". La clave puede ir en el header `Idempotency-Key` o en el body. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { id } = await ctx.params;
    const body = Body.parse(await req.json().catch(() => ({})));
    const idempotencyKey = req.headers.get("idempotency-key") ?? body.idempotencyKey;
    const result = await withTxDb((db) => moveTripExpenseToLooseItem(db, { expenseId: id, overrides: body.overrides, idempotencyKey: idempotencyKey ?? "" }));
    return Response.json(result, { status: result.outcome === "moved" ? 201 : 200 });
  } catch (e) {
    return errorResponse(e);
  }
}
