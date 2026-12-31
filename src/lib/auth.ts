import { timingSafeEqual } from "node:crypto";

/**
 * Guardia provisoria de la API (Paso 1): exige `Authorization: Bearer <AUTH_SECRET>` y falla CERRADO si AUTH_SECRET no está definido.
 * El PWA no puede guardar ese secreto en el navegador: en el Paso 2 esto se reemplaza por sesión de usuario real.
 * Hasta entonces, no expongas estas rutas a clientes públicos.
 */
export function requireApiAuth(req: Request, env: Record<string, string | undefined> = process.env): Response | null {
  const secret = env.AUTH_SECRET;
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const ok = !!secret && secret.length >= 16 && token.length === secret.length && timingSafeEqual(Buffer.from(token), Buffer.from(secret));
  return ok ? null : Response.json({ error: "No autorizado" }, { status: 401 });
}
