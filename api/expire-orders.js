import { fail } from "../lib/util.js";
import { expirePendingOrders } from "../lib/orders.js";

export default async function handler(req, res) {
  if (req.method !== "GET") return fail(res, 405, "method_not_allowed");
  const secret = process.env.CRON_SECRET;
  if (!secret) return fail(res, 503, "cron_secret_missing");
  if (req.headers.authorization !== `Bearer ${secret}`) return fail(res, 401, "unauthorized");
  try {
    const expired = await expirePendingOrders();
    return res.status(200).json({ ok: true, expired: expired.length });
  } catch {
    return fail(res, 500, "expiry_failed", "Expiraci objednávek se nepodařila.");
  }
}
