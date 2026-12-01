-- KEYS[1]: active_codes:{subtotal_idr} (Redis 7.2 ZSET)
-- KEYS[2]: pending_nominal: (key prefix)
-- ARGV[1]: order_id (non-empty string)
-- ARGV[2]: subtotal_idr (integer 1000..9999999999000)
-- ARGV[3]: now (integer Unix epoch seconds >= 0)
-- ARGV[4]: ttl (integer seconds > 0)
--
-- Atomic Redis 7.2 ZSET unique payment code allocator:
--   1. Validates all inputs before any mutation (RKB_INVALID_SUBTOTAL / INVALID_ARGUMENT).
--   2. Prunes expired leases with ZREMRANGEBYSCORE KEYS[1] -inf now.
--   3. Scans k = 10..99 (primary) then 100..999 (overflow) for free ZSET slot
--      (ZSCORE Nil maps to boolean false in Lua) and absent pending_nominal:{subtotal + k}.
--   4. Writes pending_nominal:{total} NX EX ttl first and verifies OK before ZADD + EXPIRE.
--   5. Fails closed with PAYMENT_CODE_EXHAUSTED when all 990 slots are unavailable.

local function parse_finite_int(raw)
  if type(raw) ~= "string" or string.match(raw, "^%-?%d+$") == nil then
    return nil
  end
  local num = tonumber(raw)
  if num == nil or num ~= num or num == math.huge or num == -math.huge then
    return nil
  end
  if math.floor(num) ~= num then
    return nil
  end
  return num
end

if #KEYS < 2 or #ARGV < 4 then
  return redis.error_reply("INVALID_ARGUMENT")
end

local zkey = KEYS[1]
local pending_prefix = KEYS[2]
if type(zkey) ~= "string" or zkey == "" or type(pending_prefix) ~= "string" or pending_prefix == "" then
  return redis.error_reply("INVALID_ARGUMENT")
end

local order_id = ARGV[1]
if type(order_id) ~= "string" or order_id == "" then
  return redis.error_reply("INVALID_ARGUMENT")
end

local subtotal = parse_finite_int(ARGV[2])
if subtotal == nil or subtotal < 1000 or subtotal > 9999999999000 then
  return redis.error_reply("RKB_INVALID_SUBTOTAL")
end

local now = parse_finite_int(ARGV[3])
if now == nil or now < 0 then
  return redis.error_reply("INVALID_ARGUMENT")
end

local ttl = parse_finite_int(ARGV[4])
if ttl == nil or ttl <= 0 then
  return redis.error_reply("INVALID_ARGUMENT")
end

local expires_at = now + ttl

redis.call("ZREMRANGEBYSCORE", zkey, "-inf", now)

for k = 10, 999 do
  local member = tostring(k)
  local score = redis.call("ZSCORE", zkey, member)
  if score == false or tonumber(score) <= now then
    local total = subtotal + k
    local pending_key = pending_prefix .. tostring(total)
    if redis.call("EXISTS", pending_key) == 0 then
      local payload = cjson.encode({
        order_id = order_id,
        subtotal_idr = subtotal,
        unique_code = k,
        expires_at = expires_at,
      })
      local set_res = redis.call("SET", pending_key, payload, "NX", "EX", ttl)
      if type(set_res) == "table" and set_res.ok == "OK" then
        redis.call("ZADD", zkey, expires_at, member)
        if redis.call("TTL", zkey) < ttl then
          redis.call("EXPIRE", zkey, ttl)
        end
        return { k, total, expires_at }
      end
    end
  end
end

return redis.error_reply("PAYMENT_CODE_EXHAUSTED")
