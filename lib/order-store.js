import { redis } from "./redis.js";

const KEYS = ["cards", "stock", "orders", "order_reservations"];
const run = (script, keys, ...args) => redis("EVAL", script, keys.length, ...keys, ...args);

// Redis serializes scripts. Validate every line before the first stock write.
export const CREATE_ORDER = `
local prior = redis.call('GET', KEYS[5])
if prior then
  local record = cjson.decode(prior)
  if record.fingerprint ~= ARGV[1] then return {'idempotency_conflict'} end
  local existing = redis.call('HGET', KEYS[3], record.id)
  if not existing then return {'idempotency_conflict'} end
  return {'replay', existing}
end
local req = cjson.decode(ARGV[2])
local order = req.order
order.items = {}
order.total = 0
for i, line in ipairs(req.items) do
  local raw = redis.call('HGET', KEYS[1], line.id)
  if not raw then return {'card_missing'} end
  local card = cjson.decode(raw)
  local left = tonumber(redis.call('HGET', KEYS[2], line.id))
  if not left or left < line.qty then return {'out_of_stock'} end
  if type(card.price) ~= 'number' or card.price < 1 or card.price > 1000000
      or card.price ~= math.floor(card.price) or type(card.name) ~= 'string' then
    return {'invalid_catalog'}
  end
  order.items[i] = {id=line.id, name=card.name, qty=line.qty, price=card.price}
  order.total = order.total + card.price * line.qty
end
if req.iban then
  order.payment = {account=req.account, iban=req.iban, amount=order.total, vs=order.id,
    spd='SPD*1.0*ACC:' .. req.iban .. '*AM:' .. string.format('%.2f', order.total) ..
        '*CC:CZK*X-VS:' .. order.id .. '*MSG:FOOTYCARDSCZ OBJEDNAVKA ' .. order.id}
else
  order.payment = cjson.null
end
local encoded = cjson.encode(order)
for _, item in ipairs(order.items) do
  redis.call('HINCRBY', KEYS[2], item.id, -item.qty)
end
redis.call('HSET', KEYS[3], order.id, encoded)
redis.call('ZADD', KEYS[4], order.expiresAt, order.id)
redis.call('SET', KEYS[5], cjson.encode({id=order.id, fingerprint=ARGV[1]}), 'EX', 691200)
return {'created', encoded}
`;

// These helpers run inside the same script as the state transition.
const RELEASE = `
local function release(order)
  for _, item in ipairs(order.items) do
    if redis.call('HEXISTS', KEYS[1], item.id) == 1
        and redis.call('HEXISTS', KEYS[2], item.id) == 1 then
      redis.call('HINCRBY', KEYS[2], item.id, item.qty)
    end
  end
end
local function write(order, status)
  order.status = status
  order.statusChangedAt = tonumber(ARGV[1])
  redis.call('HSET', KEYS[3], order.id, cjson.encode(order))
  redis.call('ZREM', KEYS[4], order.id)
end
`;

export const TRANSITION = RELEASE + `
local raw = redis.call('HGET', KEYS[3], ARGV[2])
if not raw then return 'not_found' end
local order = cjson.decode(raw)
if order.status == ARGV[3] then return 'ok' end
if ARGV[3] == 'paid' then
  if order.status ~= 'pending' or order.expiresAt <= tonumber(ARGV[1]) then return 'conflict' end
elseif ARGV[3] == 'cancelled' then
  if order.status and order.status ~= 'pending' then return 'conflict' end
  release(order)
else
  return 'conflict'
end
write(order, ARGV[3])
return 'ok'
`;

export const REAP = RELEASE + `
local ids = redis.call('ZRANGEBYSCORE', KEYS[4], '-inf', ARGV[1], 'LIMIT', 0, 100)
for _, id in ipairs(ids) do
  local raw = redis.call('HGET', KEYS[3], id)
  if raw then
    local order = cjson.decode(raw)
    if order.status == 'pending' then
      release(order)
      write(order, 'expired')
    end
  end
  redis.call('ZREM', KEYS[4], id)
end
return #ids
`;

export const nextOrderId = async () => String(100000 + Number(await redis("INCR", "order_seq")));
export const createOrder = (key, fingerprint, req) =>
  run(CREATE_ORDER, [...KEYS, `checkout:${key}`], fingerprint, JSON.stringify(req));
export const transitionOrder = (id, status, now = Date.now()) => run(TRANSITION, KEYS, now, id, status);
export const reapReservations = (now = Date.now()) => run(REAP, KEYS, now);
