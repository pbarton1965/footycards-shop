import { redis } from "./redis.js";

const CREATE_ORDER_LUA = `
for i = 3, #ARGV, 2 do
  local id = ARGV[i]
  local qty = tonumber(ARGV[i + 1])
  local available = tonumber(redis.call("HGET", KEYS[1], id) or "0")
  if available < qty then return {0, id, available} end
end
for i = 3, #ARGV, 2 do
  redis.call("HINCRBY", KEYS[1], ARGV[i], -tonumber(ARGV[i + 1]))
end
redis.call("HSET", KEYS[2], ARGV[1], ARGV[2])
return {1}
`;

const EXPIRE_ORDERS_LUA = `
local raw = redis.call("HGETALL", KEYS[1])
local expired = {}
local now = tonumber(ARGV[1])
for i = 1, #raw, 2 do
  local id = raw[i]
  local ok, order = pcall(cjson.decode, raw[i + 1])
  local expiresAt = ok and type(order) == "table" and (tonumber(order.expiresAt or 0) or 0) or 0
  if ok and type(order) == "table" and order.status == "pending"
    and expiresAt > 0 and expiresAt <= now then
    if order.stockReleased ~= true then
      for _, item in ipairs(order.items or {}) do
        local qty = tonumber(item.qty)
        if item.id and qty and qty > 0 and redis.call("HEXISTS", KEYS[3], item.id) == 1 then
          redis.call("HINCRBY", KEYS[2], item.id, qty)
        end
      end
    end
    order.status = "expired"
    order.stockReleased = true
    order.expiredAt = now
    redis.call("HSET", KEYS[1], id, cjson.encode(order))
    table.insert(expired, id)
  end
end
return expired
`;

const UPDATE_ORDER_STATUS_LUA = `
local raw = redis.call("HGET", KEYS[1], ARGV[1])
if not raw then return 0 end
local order = cjson.decode(raw)
local now = tonumber(ARGV[3])
local expiresAt = tonumber(order.expiresAt or 0) or 0
if order.status == "pending" and expiresAt > 0 and expiresAt <= now then
  if order.stockReleased ~= true then
    for _, item in ipairs(order.items or {}) do
      local qty = tonumber(item.qty)
      if item.id and qty and qty > 0 and redis.call("HEXISTS", KEYS[3], item.id) == 1 then
        redis.call("HINCRBY", KEYS[2], item.id, qty)
      end
    end
  end
  order.status = "expired"
  order.stockReleased = true
  order.expiredAt = now
  redis.call("HSET", KEYS[1], ARGV[1], cjson.encode(order))
  return -1
end
if order.status == "expired" or order.status == "cancelled" or order.stockReleased == true then return -1 end
if (order.status == "pending" and ARGV[2] ~= "confirmed" and ARGV[2] ~= "paid")
  or (order.status == "confirmed" and ARGV[2] ~= "paid")
  or (order.status == "paid" and ARGV[2] ~= "completed")
  or (order.status ~= "pending" and order.status ~= "confirmed" and order.status ~= "paid") then return -2 end
order.status = ARGV[2]
order.statusUpdatedAt = now
if ARGV[2] == "confirmed" then order.confirmedAt = now end
if ARGV[2] == "paid" then order.paidAt = now end
if ARGV[2] == "completed" then order.completedAt = now end
redis.call("HSET", KEYS[1], ARGV[1], cjson.encode(order))
return 1
`;

export async function createOrderWithStock(order, wanted) {
  const args = [...wanted.entries()].flatMap(([id, qty]) => [id, qty]);
  const result = await redis("EVAL", CREATE_ORDER_LUA, 2, "stock", "orders", order.id, JSON.stringify(order), ...args);
  return { ok: Number(result?.[0]) === 1, id: result?.[1] || null };
}

export async function expirePendingOrders(now = Date.now()) {
  const result = await redis("EVAL", EXPIRE_ORDERS_LUA, 3, "orders", "stock", "cards", now);
  return Array.isArray(result) ? result : [];
}

export async function updateOrderStatus(id, status, now = Date.now()) {
  return Number(await redis("EVAL", UPDATE_ORDER_STATUS_LUA, 3, "orders", "stock", "cards", id, status, now));
}

const CANCEL_ORDER_LUA = `
local raw = redis.call("HGET", KEYS[1], ARGV[1])
if not raw then return 0 end
local order = cjson.decode(raw)
if order.status == "expired" or order.status == "cancelled" then return -1 end
if order.status == "paid" or order.status == "completed" then return -2 end
local expiresAt = tonumber(order.expiresAt or 0) or 0
local now = tonumber(ARGV[2])
if order.status == "pending" and expiresAt > 0 and expiresAt <= now then
  if order.stockReleased ~= true then
    for _, item in ipairs(order.items or {}) do
      local qty = tonumber(item.qty)
      if item.id and qty and qty > 0 and redis.call("HEXISTS", KEYS[3], item.id) == 1 then
        redis.call("HINCRBY", KEYS[2], item.id, qty)
      end
    end
  end
  order.status = "expired"
  order.stockReleased = true
  order.expiredAt = now
  redis.call("HSET", KEYS[1], ARGV[1], cjson.encode(order))
  return -1
end
if order.stockReleased ~= true then
  for _, item in ipairs(order.items or {}) do
    local qty = tonumber(item.qty)
    if item.id and qty and qty > 0 and redis.call("HEXISTS", KEYS[3], item.id) == 1 then
      redis.call("HINCRBY", KEYS[2], item.id, qty)
    end
  end
end
order.status = "cancelled"
order.stockReleased = true
order.cancelledAt = tonumber(ARGV[2])
redis.call("HSET", KEYS[1], ARGV[1], cjson.encode(order))
return 1
`;

export async function cancelOrder(id, now = Date.now()) {
  return Number(await redis("EVAL", CANCEL_ORDER_LUA, 3, "orders", "stock", "cards", id, now));
}

const UPDATE_ORDER_NOTIFY_LUA = `
local raw = redis.call("HGET", KEYS[1], ARGV[1])
if not raw then return 0 end
local order = cjson.decode(raw)
order.notify = cjson.decode(ARGV[2])
redis.call("HSET", KEYS[1], ARGV[1], cjson.encode(order))
return 1
`;

export async function updateOrderNotifications(id, notify) {
  return Number(await redis("EVAL", UPDATE_ORDER_NOTIFY_LUA, 1, "orders", id, JSON.stringify(notify)));
}
