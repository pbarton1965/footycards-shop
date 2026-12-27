// /api/order POST — vytvoří objednávku, odečte sklad a odešle oznámení
import { redis, dbConfigured } from "../lib/redis.js";
import { rateLimited } from "../lib/auth.js";
import { notifyAll, sendCustomerEmail } from "../lib/notify.js";
import { buildSpd, czAccountToIban } from "../lib/payment.js";
import { str, int, CZK, fail } from "../lib/util.js";
import { createOrderWithStock, expirePendingOrders, updateOrderNotifications } from "../lib/orders.js";

export default async function handler(req, res) {
  if (req.method !== "POST") return fail(res, 405, "method_not_allowed");
  if (!dbConfigured()) return fail(res, 503, "db_not_configured", "Obchod je dočasně nedostupný.");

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
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(buyer.email))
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
    wanted.set(it.id, (wanted.get(it.id) || 0) + qty);
  }

  try {
    if (await rateLimited(req, "order", 5, 3600))
      return fail(res, 429, "rate_limited", "Příliš mnoho objednávek, zkus to později.");

    await expirePendingOrders();
    const ids = [...wanted.keys()];
    const raws = await redis("HMGET", "cards", ...ids);
    const cards = raws.map((r) => (r ? JSON.parse(r) : null));
    const missing = cards.findIndex((c) => !c);
    if (missing !== -1)
      return fail(res, 409, "card_missing", "Některá karta už v nabídce není. Obnov stránku.");

    const items = cards.map((c) => ({
      id: c.id,
      name: c.name,
      qty: wanted.get(c.id),
      price: c.price,
    }));
    const total = items.reduce((s, i) => s + i.price * i.qty, 0);
    const vs = String(100000 + Number(await redis("INCR", "order_seq")));
    const createdAt = Date.now();
    const date = new Date(createdAt).toISOString();
    const expiresAt = createdAt + 24 * 60 * 60 * 1000;

    const account = process.env.PAYMENT_ACCOUNT || "";
    const spd = buildSpd({
      account,
      amount: total,
      vs,
      message: `FootyCardscz objednavka ${vs}`,
    });
    const payment = spd
      ? { account, iban: czAccountToIban(account), amount: total, vs, spd }
      : null;

    const order = {
      id: vs, date, items, total, buyer, shipping, payment, notify: {},
      status: "pending", expiresAt, stockReleased: false,
    };
    const reservation = await createOrderWithStock(order, wanted);
    if (!reservation.ok) {
      const index = ids.indexOf(reservation.id);
      const cardName = index >= 0 ? cards[index].name : "Vybraná karta";
      return fail(res, 409, "out_of_stock", `„${cardName}“ už není skladem v požadovaném množství.`);
    }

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
      `Rezervace karet platí do ${new Date(expiresAt).toLocaleString("cs-CZ")}.`,
      "",
      "Karty:",
      ...items.map((i) => `- ${i.qty}× ${i.name} — ${CZK(i.price * i.qty)}`),
      "",
      `Celkem: ${CZK(total)}`,
      payment
        ? `Číslo účtu: ${account}\nČástka: ${CZK(total)}\nVariabilní symbol: ${vs}`
        : "Platbu domluv s kupujícím.",
    ].filter((l) => l !== null);

    // Oznámení pro prodejce a Telegram
    let notify = { telegram: { ok: false }, email: { ok: false } };
    try { notify = await notifyAll(subject, lines.join("\n")); } catch {}

    // Samostatné potvrzení zákazníkovi
    const customerLines = [
      `Dobrý den, ${buyer.name},`,
      "",
      `Vaši objednávku jsme přijali a předali prodávajícímu k vyřízení.`,
      `Tento e-mail potvrzuje přijetí objednávky systémem, nikoli její přijetí prodávajícím.`,
      `Kupní smlouva vznikne až samostatným potvrzením objednávky prodávajícím.`,
      `Číslo objednávky: #${vs}`,
      `Karty jsou rezervovány 24 hodin, do ${new Date(expiresAt).toLocaleString("cs-CZ")}.`,
      "Pokud objednávka nebude do té doby potvrzena nebo zaplacena, rezervace vyprší a karty se vrátí do nabídky.", 
      "",
      "Objednané kartičky:",
      ...items.map((i) => `- ${i.qty}× ${i.name} — ${CZK(i.price * i.qty)}`),
      "",
      `Mezisoučet karet: ${CZK(total)}`,
      "Cena dopravy bude potvrzena před uzavřením smlouvy.",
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

    let customerEmail = { attempted: false, ok: false };
    if (buyer.email) {
      try {
        customerEmail = await sendCustomerEmail(
          buyer.email,
          `Přijetí objednávky #${vs} – FootyCardscz`,
          customerLines.join("\n")
        );
      } catch {}
    }

    order.notify = {
      telegram: Boolean(notify.telegram.ok),
      email: Boolean(notify.email.ok),
      customerEmail: Boolean(customerEmail.ok),
    };
    try { await updateOrderNotifications(vs, order.notify); } catch {}
    return res.status(200).json({ ok: true, order });
  } catch (e) {
    return fail(res, 500, "server_error", "Objednávku se nepodařilo uložit, zkus to znovu.");
  }
}
