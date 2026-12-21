// /karta/:id — vrátí stránku aplikace s náhledovými značkami (Open Graph) dané karty,
// aby se odkaz sdílený na Facebooku / Instagramu / Messengeru zobrazil s fotkou a názvem.
import { redis, dbConfigured } from "../lib/redis.js";
import { CZK } from "../lib/util.js";

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export default async function handler(req, res) {
  const id = req.query?.id;
  if (!["GET", "HEAD"].includes(req.method)) return res.status(405).end();
  const configured = process.env.SHOP_PUBLIC_ORIGIN || (process.env.VERCEL_URL && `https://${process.env.VERCEL_URL}`);
  try {
    const url = new URL(configured);
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("origin");
    const origin = url.origin;
    const page = await fetch(new URL("/index.html", origin), { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!page.ok || !page.headers.get("content-type")?.startsWith("text/html")) throw new Error("index");
    let html = await page.text();

    if (dbConfigured() && typeof id === "string" && /^[a-z0-9]{6,32}$/i.test(id)) {
      const raw = await redis("HGET", "cards", id);
      const qty = Number((await redis("HGET", "stock", id)) || 0);
      if (raw && qty > 0) {
        const c = JSON.parse(raw);
        const title = `${c.name} – ${CZK(c.price)} | FootyCardscz`;
        const desc = `${c.condition}${c.description ? ` · ${c.description}` : ""}`.slice(0, 200);
        const tags = [
          `<title>${esc(title)}</title>`,
          `<meta property="og:title" content="${esc(title)}" />`,
          `<meta property="og:description" content="${esc(desc)}" />`,
          `<meta property="og:url" content="${esc(`${origin}/karta/${id}`)}" />`,
          c.hasImage ? `<meta property="og:image" content="${esc(`${origin}/api/image?id=${id}&v=${c.imgv || 0}`)}" />` : "",
          `<meta name="twitter:card" content="summary_large_image" />`,
        ].join("\n    ");
        html = html
          .replace(/<title>.*?<\/title>/s, "")
          .replace(/<meta property="og:(title|description|url|image)"[^>]*>\s*/g, "")
          .replace("</head>", () => `    ${tags}\n  </head>`);
      }
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=300");
    res.status(200).send(html);
  } catch {
    res.setHeader("Location", "/");
    res.status(302).end();
  }
}
