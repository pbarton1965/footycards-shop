import { hgetall, dbConfigured } from "../lib/redis.js";
import { isAdmin, mutationAllowed } from "../lib/auth.js";
import { reapReservations, transitionOrder } from "../lib/order-store.js";
import { fail } from "../lib/util.js";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!dbConfigured()) return fail(res, 503, "db_not_configured", "Databáze není připojená.");
  try {
    if (!(await isAdmin(req))) return fail(res, 401, "unauthorized", "Přihlášení správce vypršelo.");
    if (req.method === "GET") {
      await reapReservations();
      const [raw, notifications] = await Promise.all([hgetall("orders"), hgetall("order_notifications")]);
      const orders = Object.values(raw).map((s) => {
        const order = JSON.parse(s);
        if (notifications[order.id]) order.notify = JSON.parse(notifications[order.id]);
        return order;
      }).sort((a, b) => b.date.localeCompare(a.date));
      return res.status(200).json({ ok: true, orders });
    }
    if (!["DELETE", "PATCH"].includes(req.method)) return fail(res, 405, "method_not_allowed");
    if (!mutationAllowed(req)) return fail(res, 403, "forbidden");
    const id = req.query?.id;
    if (typeof id !== "string" || !/^\d{1,10}$/.test(id)) return fail(res, 400, "invalid_id");
    if (req.method === "PATCH" && req.body?.status !== "paid") return fail(res, 400, "invalid_status");
    const result = await transitionOrder(id, req.method === "PATCH" ? "paid" : "cancelled");
    if (result === "not_found") return fail(res, 404, result, "Objednávka neexistuje.");
    if (result !== "ok") return fail(res, 409, result, "Objednávka už není ve stavu, který tuto změnu dovoluje.");
    return res.status(200).json({ ok: true });
  } catch {
    return fail(res, 500, "server_error", "Objednávky se nepodařilo zpracovat.");
  }
}
