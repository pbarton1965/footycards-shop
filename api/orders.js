// /api/orders GET (seznam) | PATCH (stav) | DELETE ?id= (ruční zrušení) — jen správce
import { redis, hgetall, dbConfigured } from "../lib/redis.js";
import { isAdmin } from "../lib/auth.js";
import { fail } from "../lib/util.js";
import { expirePendingOrders, updateOrderStatus, cancelOrder } from "../lib/orders.js";

const ALLOWED_STATUSES = new Set(["confirmed", "paid", "completed"]);

export default async function handler(req, res) {
  if (!dbConfigured()) return fail(res, 503, "db_not_configured", "Databáze není připojená.");
  res.setHeader("Cache-Control", "no-store");
  try {
    if (!(await isAdmin(req))) return fail(res, 401, "unauthorized", "Nesprávné heslo správce.");

    if (req.method === "GET") {
      await expirePendingOrders();
      const raw = await hgetall("orders");
      const orders = Object.values(raw).map((s) => JSON.parse(s)).sort((a, b) => (b.date > a.date ? 1 : -1));
      return res.status(200).json({ ok: true, orders });
    }

    if (req.method === "PATCH") {
      const id = typeof req.body?.id === "string" ? req.body.id : "";
      const status = req.body?.status;
      if (!id || !ALLOWED_STATUSES.has(status))
        return fail(res, 400, "invalid_status", "Neplatný stav objednávky.");
      const result = await updateOrderStatus(id, status);
      if (result === 0) return fail(res, 404, "not_found", "Objednávka neexistuje.");
      if (result === -1) return fail(res, 409, "order_expired", "Objednávka již vypršela a karty byly vráceny do nabídky.");
      if (result === -2) return fail(res, 409, "invalid_status_transition", "Tento přechod stavu objednávky není povolen.");
      const updated = await redis("HGET", "orders", id);
      return res.status(200).json({ ok: true, order: JSON.parse(updated) });
    }

    if (req.method === "DELETE") {
      const id = req.query?.id;
      if (typeof id !== "string" || !id) return fail(res, 400, "invalid_id", "Chybí číslo objednávky.");
      const result = await cancelOrder(id);
      if (result === 0) return fail(res, 404, "not_found", "Objednávka neexistuje.");
      if (result === -1) return fail(res, 409, "order_expired", "Objednávka již vypršela nebo byla zrušena.");
      if (result === -2) return fail(res, 409, "order_not_cancellable", "Zaplacenou nebo dokončenou objednávku nelze zrušit tímto způsobem.");
      return res.status(200).json({ ok: true });
    }

    return fail(res, 405, "method_not_allowed");
  } catch (e) {
    return fail(res, 500, "server_error", String(e.message || e));
  }
}
