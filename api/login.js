import { dbConfigured } from "../lib/redis.js";
import { login, logout, mutationAllowed } from "../lib/auth.js";
import { fail } from "../lib/util.js";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!["POST", "DELETE"].includes(req.method)) return fail(res, 405, "method_not_allowed");
  if (!mutationAllowed(req)) return fail(res, 403, "forbidden");
  if (!process.env.ADMIN_PASSWORD || !dbConfigured())
    return fail(res, 503, "not_configured", "Přihlášení je dočasně nedostupné.");
  try {
    if (req.method === "DELETE") {
      await logout(req, res);
      return res.status(200).json({ ok: true });
    }
    const result = await login(req, res, req.body?.password);
    if (result === "limited") return fail(res, 429, result, "Zkus se přihlásit za 15 minut.");
    if (result !== "ok") return fail(res, 401, result, "Nesprávné heslo.");
    return res.status(200).json({ ok: true });
  } catch {
    return fail(res, 500, "server_error", "Přihlášení se nepodařilo zpracovat.");
  }
}
