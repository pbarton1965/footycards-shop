// /api/order POST — vytvoří objednávku, odečte sklad a odešle oznámení
import { createHash } from "node:crypto";
import { redis, dbConfigured } from "../lib/redis.js";
import { rateLimited } from "../lib/auth.js";
import { notifyAll, sendCustomerEmail } from "../lib/notify.js";
import { createOrder, nextOrderId, reapReservations } from "../lib/order-store.js";
import { czAccountToIban } from "../lib/payment.js";
import { str, int, CZK, fail } from "../lib/util.js";

export default async function handler(req, res) {
  if (req.method !== "POST") return fail(res, 405, "method_not_allowed");
  if (!dbConfigured()) return fail(res, 503, "db_not_configured", "Obchod je dočasně nedostupný.");

  res.setHeader("Cache-Control", "no-store");
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(key))
    return fail(res, 400, "invalid_checkout_key", "Obnov stránku a zkus to znovu.");
  const b = req.body || {};
  const buyer = {
    name: str(b.buyer?.name, 100),
    phone: str(b.buyer?.phone, 40),
    email: str(b.buyer?.email, 100),
    address: str(b.buyer?.address, 200),
    note: str(b.buyer?.note, 500),
  };

  if (!buyer.name || buyer.phone.length < 3)
    return fail(res, 400, "invalid_buyer", "Vyplň jméno a telefon.");
  if (typeof b.buyer?.email !== "string" || b.buyer.email.trim().length > 100 || !/^[A-Za-z0-9_+%-]+(?:\.[A-Za-z0-9_+%-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(buyer.email))
    return fail(res, 400, "invalid_email", "Zadej platný e-mail.");
  const rawPoint = b.shipping?.pickupPoint || {};
  const pickupPoint = {
    id: str(rawPoint.id, 80),
    name: str(rawPoint.name, 120),
    street: str(rawPoint.street, 120),
    city: str(rawPoint.city, 100),
    zip: str(rawPoint.zip, 20),
    country: str(rawPoint.country, 8),
  };
  // Support existing checkout tabs while new orders arrange delivery individually.
  const shipping = b.shipping?.method === "packeta" && pickupPoint.id && pickupPoint.name
    ? { method: "packeta", pickupPoint }
    : { method: "individual" };

  if (b.termsAccepted !== true)
    return fail(res, 400, "terms_not_accepted", "Je potřeba potvrdit obchodní podmínky.");
  if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > 30)
    return fail(res, 400, "invalid_items", "Košík je prázdný.");

  const wanted = new Map();
  for (const it of b.items) {
    const qty = int(it?.qty, 1, 99);
    if (typeof it?.id !== "string" || !/^[a-z0-9]{6,32}$/i.test(it.id) || qty === null)
      return fail(res, 400, "invalid_items", "Neplatná položka v košíku.");
    const combined = (wanted.get(it.id) || 0) + qty;
    if (combined > 99) return fail(res, 400, "invalid_items", "Příliš mnoho kusů jedné karty.");
    wanted.set(it.id, combined);
  }

  const requested = [...wanted.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([id, qty]) => ({ id, qty }));
  const fingerprint = createHash("sha256").update(JSON.stringify({ requested, buyer, shipping })).digest("hex");
  const receipt = ({ id, date, items, total, payment, status, expiresAt }) =>
    ({ id, date, items, total, payment: status === "pending" && expiresAt > Date.now() ? payment : null, status, expiresAt });
  try {
    if (await rateLimited(req, "order", 5, 3600))
      return fail(res, 429, "rate_limited", "Příliš mnoho objednávek, zkus to později.");
    await reapReservations();
    const now = Date.now();
    const vs = await nextOrderId();
    const account = process.env.PAYMENT_ACCOUNT || "";
    const minutes = int(process.env.ORDER_RESERVATION_MINUTES ?? 1440, 30, 10080);
    if (minutes === null) return fail(res, 503, "configuration_error", "Objednávky jsou dočasně nedostupné.");
    const [result, record] = await createOrder(key.toLowerCase(), fingerprint, {
      items: requested, account, iban: czAccountToIban(account) || undefined,
      order: { id: vs, date: new Date(now).toISOString(), buyer, shipping, status: "pending", expiresAt: now + minutes * 60_000 },
    });
    if (result === "idempotency_conflict")
      return fail(res, 409, result, "Tento požadavek už patří jiné objednávce.");
    if (result === "out_of_stock" || result === "card_missing")
      return fail(res, 409, result, "Některá položka už není skladem v požadovaném množství.");
    if (result !== "created" && result !== "replay")
      return fail(res, 503, "catalog_error", "Nabídka je dočasně nedostupná.");
    const order = JSON.parse(record);
    if (result === "replay") return res.status(200).json({ ok: true, order: receipt(order) });
    const { items, total, payment } = order;

    // Notifications never undo a committed order and do not rewrite its state.
    try {
      const subject = `Nová objednávka #${vs}`;
      const lines = [
        "Údaje kupujícího:",
        `Jméno: ${buyer.name}`,
        `Telefon: ${buyer.phone}`,
        buyer.email ? `E-mail: ${buyer.email}` : null,
        buyer.address ? `Adresa: ${buyer.address}` : null,
        buyer.note ? `Poznámka: ${buyer.note}` : null,
        shipping.method === "packeta"
          ? `Doprava: Zásilkovna – ${pickupPoint.name}${pickupPoint.street ? `, ${pickupPoint.street}` : ""}${pickupPoint.city ? `, ${pickupPoint.city}` : ""}${pickupPoint.zip ? ` ${pickupPoint.zip}` : ""} (ID ${pickupPoint.id})`
          : "Doprava: způsob a cena se domluví individuálně.",
        "Cena dopravy bude potvrzena před uzavřením smlouvy.",
        `Rezervace do: ${new Date(order.expiresAt).toISOString()}. Po tomto termínu neposílejte platbu bez potvrzení prodejce.`,
        "",
        "Karty:",
        ...items.map((i) => `- ${i.qty}× ${i.name} — ${CZK(i.price * i.qty)}`),
        "",
        `Celkem: ${CZK(total)}`,
        payment
          ? `Číslo účtu: ${account}\nČástka: ${CZK(total)}\nVariabilní symbol: ${vs}`
          : "Platbu domluv s kupujícím.",
      ].filter((l) => l !== null);

      // Samostatné potvrzení zákazníkovi
      const customerLines = [
        `Dobrý den, ${buyer.name},`,
        "",
        `Vaši objednávku jsme přijali a předali prodávajícímu k vyřízení.`,
        `Tento e-mail potvrzuje přijetí objednávky systémem, nikoli její přijetí prodávajícím.`,
        `Kupní smlouva vznikne až samostatným potvrzením objednávky prodávajícím.`,
        `Číslo objednávky: #${vs}`,
        "",
        "Objednané kartičky:",
        ...items.map((i) => `- ${i.qty}× ${i.name} — ${CZK(i.price * i.qty)}`),
        "",
        `Mezisoučet karet: ${CZK(total)}`,
        "Cena dopravy bude potvrzena před uzavřením smlouvy.",
        `Rezervace do: ${new Date(order.expiresAt).toISOString()}. Po tomto termínu neposílejte platbu bez potvrzení prodejce.`,
        "",
        payment ? "Platební údaje:" : "Způsob platby bude domluven individuálně.",
        ...(payment
          ? [
              `Číslo účtu: ${account}`,
              `Částka: ${CZK(total)}`,
              `Variabilní symbol: ${vs}`,
            ]
          : []),
        "",
        ...(shipping.method === "packeta"
          ? [`Výdejní místo Zásilkovny: ${pickupPoint.name}${pickupPoint.street ? `, ${pickupPoint.street}` : ""}${pickupPoint.city ? `, ${pickupPoint.city}` : ""}${pickupPoint.zip ? ` ${pickupPoint.zip}` : ""} (ID ${pickupPoint.id})`]
          : ["Způsob a cena dopravy se domluví individuálně."]),
        buyer.address ? `Dodací adresa: ${buyer.address}` : null,
        "",
        "Děkujeme za důvěru.",
        "FootyCardscz",
      ].filter((l) => l !== null);

      const [notify, customer] = await Promise.all([
        notifyAll(subject, lines.join("\n")),
        sendCustomerEmail(buyer.email, `Přijetí objednávky #${vs} – FootyCardscz`, customerLines.join("\n")),
      ]);
      await redis("HSET", "order_notifications", vs, JSON.stringify({
        telegram: Boolean(notify.telegram.ok), email: Boolean(notify.email.ok), customerEmail: Boolean(customer.ok),
      }));

    } catch { console.warn("Order notification failed"); }
    return res.status(200).json({ ok: true, order: receipt(order) });
  } catch {
    return fail(res, 500, "server_error", "Stav objednávky se nepodařilo ověřit. Zkus odeslat znovu bez změny košíku.");
  }
}
