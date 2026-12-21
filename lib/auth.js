import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { redis } from "./redis.js";

const COOKIE = "__Host-fc-admin";
const SESSION_SECONDS = 3600;
const TOKEN_RE = /^[a-f0-9]{64}$/;
const ip = (req) => String(
  (process.env.VERCEL === "1" ? req.headers["x-vercel-forwarded-for"] : req.socket?.remoteAddress) ||
  (process.env.VERCEL === "1" ? req.headers["x-forwarded-for"] : "") || "unknown"
).split(",")[0].trim();
const hash = (s) => createHash("sha256").update(s).digest();
const sessionKey = (token) => `admin:session:${hash(token).toString("hex")}`;
const epoch = () => process.env.ADMIN_SESSION_EPOCH || "1";

const sessionToken = (req) => {
  const values = String(req.headers.cookie || "").split(";").map((part) => part.trim())
    .filter((part) => part.startsWith(`${COOKIE}=`));
  if (values.length !== 1) return null;
  const token = values[0].slice(COOKIE.length + 1);
  return TOKEN_RE.test(token) ? token : null;
};

const cookie = (value, age) => `${COOKIE}=${value}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Strict`;

// Browser cross-site requests cannot add this header without a CORS preflight.
// The API does not provide cross-origin write permission.
export const mutationAllowed = (req) => req.headers["x-fc-request"] === "1" &&
  !["cross-site", "same-site"].includes(req.headers["sec-fetch-site"]);

export async function isAdmin(req) {
  const token = sessionToken(req);
  return Boolean(token && process.env.ADMIN_PASSWORD && await redis("GET", sessionKey(token)) === epoch());
}

export async function logout(req, res) {
  const token = sessionToken(req);
  if (token) await redis("DEL", sessionKey(token));
  res.setHeader("Set-Cookie", cookie("", 0));
}

const COUNT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return n
`;

export async function rateLimited(req, name, max, seconds) {
  const key = `rl:${name}:${hash(ip(req)).toString("hex")}`;
  return Number(await redis("EVAL", COUNT, 1, key, seconds)) > max;
}

export async function login(req, res, given) {
  if (await rateLimited(req, "admin-login", 10, 900)) return "limited";
  const real = process.env.ADMIN_PASSWORD;
  if (!real || typeof given !== "string" || !given || given.length > 512 ||
      !timingSafeEqual(hash(given), hash(real))) return "unauthorized";
  const old = sessionToken(req);
  if (old) await redis("DEL", sessionKey(old));
  const token = randomBytes(32).toString("hex");
  await redis("SET", sessionKey(token), epoch(), "EX", SESSION_SECONDS);
  res.setHeader("Set-Cookie", cookie(token, SESSION_SECONDS));
  return "ok";
}
