import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomInt } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import orderHandler from "../api/order.js";
import ordersHandler from "../api/orders.js";
import loginHandler from "../api/login.js";
import cardPage from "../api/karta.js";
import { reapReservations } from "../lib/order-store.js";

const run = promisify(execFile);
const stockId = "card123";
const unavailableId = "card456";
const checkoutKey = (n) => `11111111-2222-4333-8444-${String(n).padStart(12, "0")}`;
const response = () => ({
  headers: {}, code: 200, body: undefined,
  setHeader(k,v) { this.headers[k] = v; },
  status(code) { this.code = code; return this; },
  json(body) { this.body = body; return this; },
  send(body) { this.body = body; return this; },
  end() { return this; },
});

test("checkout, reservation lifecycle, and administrator sessions (isolated Redis)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "footycards-test-"));
  const port = String(randomInt(20000, 60000));
  const password = randomBytes(16).toString("hex");
  const server = spawn(process.env.REDIS_SERVER || "redis-server",
    ["--bind", "127.0.0.1", "--port", port, "--requirepass", password, "--save", "", "--appendonly", "no", "--dir", dir], { stdio: "ignore" });
  let spawnError;
  server.on("error", (e) => { spawnError = e; });
  const cli = async (...cmd) => {
    const { stdout } = await run(process.env.REDIS_CLI || "redis-cli", ["-h", "127.0.0.1", "-p", port, "--json", ...cmd.map(String)], { env: {...process.env, REDISCLI_AUTH:password} });
    if (stdout.startsWith("error:")) throw Error(stdout.trim());
    return JSON.parse(stdout);
  };
  const fetchReal = globalThis.fetch;
  const env = { ...process.env };
  t.after(async () => {
    globalThis.fetch = fetchReal;
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
    Object.assign(process.env, env);
    if (server.pid && server.exitCode === null && server.signalCode === null) {
      const closed = new Promise((resolve) => server.once("close", resolve));
      server.kill("SIGTERM");
      await closed;
    }
    await rm(dir, { recursive: true, force: true });
  });
  let ready = false;
  for (let i=0; i<100 && !ready; i++) {
    if (spawnError) throw spawnError;
    try { ready = await cli("PING") === "PONG"; } catch { await sleep(20); }
  }
  assert.equal(ready, true);
  Object.assign(process.env, { KV_REST_API_URL: "https://redis.test", KV_REST_API_TOKEN: "fake",
    ADMIN_PASSWORD: "test-password-not-used-elsewhere", PAYMENT_ACCOUNT: "123456789/0800" });
  for (const v of ["TELEGRAM_BOT_TOKEN","TELEGRAM_CHAT_ID","SMTP_PORT","SMTP_USER","SMTP_PASS","ORDER_RESERVATION_MINUTES","VERCEL"]) delete process.env[v];
  globalThis.fetch = async (url, opts) => {
    assert.equal(url, "https://redis.test");
    return { json: async () => ({ result: await cli(...JSON.parse(opts.body)) }) };
  };
  await cli("HSET", "cards", stockId, JSON.stringify({id:stockId,name:"Karta A",price:125}),
    unavailableId, JSON.stringify({id:unavailableId,name:"Karta B",price:20}));
  await cli("HSET", "stock", stockId, 1, unavailableId, 0);
  const place = async (n, items = [{id:stockId,qty:1}]) => {
    const res = response();
    await orderHandler({method:"POST", headers:{"idempotency-key":checkoutKey(n)},socket:{remoteAddress:`case-${n}`},
      body:{termsAccepted:true,items,buyer:{name:"Test",phone:"12345",email:"test@example.invalid"}}}, res);
    return res;
  };

  const failed = await place(1, [{id:stockId,qty:1},{id:unavailableId,qty:1}]);
  assert.equal(failed.code,409);
  assert.equal(await cli("HGET","stock",stockId),"1");
  assert.equal(await cli("HLEN","orders"),0);
  const simultaneous = await Promise.all([place(2),place(3)]);
  const winner = simultaneous.find((r) => r.code === 200);
  assert.deepEqual(simultaneous.map((r)=>r.code).sort(),[200,409]);
  assert.equal(winner.body.order.total,125);
  assert.equal(winner.body.order.buyer,undefined);
  assert.match(winner.body.order.payment.spd,/AM:125\.00/);
  const id = winner.body.order.id;
  const retry = await place(simultaneous.indexOf(winner) + 2);
  assert.equal(retry.body.order.id,id);
  assert.equal(await cli("HLEN","orders"),1);

  const authRequest = {method:"POST",headers:{"x-fc-request":"1"},socket:{remoteAddress:"admin-test"},body:{password:process.env.ADMIN_PASSWORD}};
  const signedIn = response();
  await loginHandler(authRequest, signedIn);
  assert.equal(signedIn.code,200);
  assert.match(signedIn.headers["Set-Cookie"], /Secure; HttpOnly; SameSite=Strict/);
  const cookie = signedIn.headers["Set-Cookie"].split(";")[0];
  const adminReq = {method:"DELETE", headers:{cookie,"x-fc-request":"1"}, query:{id}};
  const denied = response();
  await ordersHandler({method:"GET",headers:{}}, denied);
  assert.equal(denied.code,401);
  const cancelled = [response(),response()];
  await Promise.all(cancelled.map((r) => ordersHandler(adminReq, r)));
  assert.deepEqual(cancelled.map((r)=>r.code),[200,200]);
  assert.equal(await cli("HGET","stock",stockId),"1");
  const toExpire = (await place(4)).body.order;
  await Promise.all([reapReservations(toExpire.expiresAt),reapReservations(toExpire.expiresAt)]);
  assert.equal(await cli("HGET","stock",stockId),"1");
  assert.equal(JSON.parse(await cli("HGET","orders",toExpire.id)).status,"expired");
  const paid = (await place(5)).body.order;
  const updated = response();
  await ordersHandler({...adminReq,method:"PATCH",query:{id:paid.id},body:{status:"paid"}},updated);
  assert.equal(updated.code,200);
  await reapReservations(paid.expiresAt);
  assert.equal(await cli("HGET","stock",stockId),"0");
  assert.equal(JSON.parse(await cli("HGET","orders",paid.id)).status,"paid");
  // Existing orders from the pre-reservation format have no status or expiresAt.
  const legacyId = "900001";
  await cli("HSET", "orders", legacyId, JSON.stringify({
    id: legacyId, date: new Date().toISOString(), items: [{ id: stockId, name: "Karta A", qty: 1, price: 125 }],
    total: 125, buyer: { name: "Legacy", phone: "12345", email: "legacy@example.invalid" },
    shipping: { method: "individual" }, payment: null,
  }));
  const legacyCancel = response();
  await ordersHandler({ ...adminReq, method: "DELETE", query: { id: legacyId } }, legacyCancel);
  assert.equal(legacyCancel.code, 200);
  assert.equal(await cli("HGET", "stock", stockId), "1");
  assert.equal(JSON.parse(await cli("HGET", "orders", legacyId)).status, "cancelled");
  const duplicateLegacyCancel = response();
  await ordersHandler({ ...adminReq, method: "DELETE", query: { id: legacyId } }, duplicateLegacyCancel);
  assert.equal(duplicateLegacyCancel.code, 200);
  assert.equal(await cli("HGET", "stock", stockId), "1");

  const loggedOut = response();
  await loginHandler({...adminReq}, loggedOut);
  const stale = response();
  await ordersHandler({...adminReq,method:"GET"}, stale);
  assert.equal(stale.code,401);
});

test("share preview uses only the configured site for its HTML template", async (t) => {
  const previous = process.env.SHOP_PUBLIC_ORIGIN;
  const originalFetch = globalThis.fetch;
  process.env.SHOP_PUBLIC_ORIGIN = "https://shop.example.invalid";
  t.after(() => {
    if (previous === undefined) delete process.env.SHOP_PUBLIC_ORIGIN;
    else process.env.SHOP_PUBLIC_ORIGIN = previous;
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url),"https://shop.example.invalid/index.html");
    assert.equal(options.redirect,"error");
    return new Response("<html><head></head><body></body></html>", { headers: {"Content-Type":"text/html"} });
  };
  const res = response();
  await cardPage({method:"GET",headers:{},query:{}},res);
  assert.equal(res.code,200);
  assert.match(res.body, /<html>/);
});
