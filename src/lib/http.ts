import { ZodError, z } from "zod";
import { ExpenseNotFoundError, IdempotencyConflictError } from "@/services/expense-transfer";

/** Traduce errores del dominio a respuestas HTTP sin filtrar detalles internos. */
export function errorResponse(e: unknown): Response {
  if (e instanceof ZodError) return Response.json({ error: "Datos inválidos", detail: z.prettifyError(e) }, { status: 400 });
  if (e instanceof ExpenseNotFoundError) return Response.json({ error: e.message }, { status: 404 });
  if (e instanceof IdempotencyConflictError) return Response.json({ error: e.message }, { status: 409 });
  console.error(e);
  return Response.json({ error: "Error interno" }, { status: 500 });
}
