import { z } from "zod";
import { withTxDb } from "@/db";
import { requireApiAuth } from "@/lib/auth";
import { errorResponse } from "@/lib/http";
import { applyOutboxEntry } from "@/sync/outbox";

export const runtime = "nodejs";

/** POST /api/sync/outbox — {"entries":[...]}: aplica en orden lo encolado offline y devuelve un resultado por entrada. */
export async function POST(req: Request) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { entries } = z.object({ entries: z.array(z.unknown()).max(100) }).parse(await req.json().catch(() => ({})));
    const results = await withTxDb(async (db) => {
      const out = [];
      for (const entry of entries) out.push(await applyOutboxEntry(db, entry));
      return out;
    });
    return Response.json({ results });
  } catch (e) {
    return errorResponse(e);
  }
}
