-- KEYS[1]: outreach:optout:{chat_id}
-- KEYS[2]: outreach:daily:{chat_id}:{YYYYMMDD}
-- KEYS[3]: outreach:cooldown:{chat_id}:{trigger}
-- ARGV[1]: trigger ("consult" | "qris" | "dormant" | ...)
-- ARGV[2]: cooldownTtlSec (positive integer string)
-- ARGV[3]: dailyLimit (non-negative integer string)
--
-- Atomic proactive outreach guard:
--   1. Validates KEYS/ARGV counts and numeric bounds before any mutation.
--   2. Rejects opted-out users (KEYS[1] == "1") with "ERR_OPTED_OUT".
--   3. Rejects active trigger cooldown (EXISTS KEYS[3] == 1) with "ERR_COOLDOWN".
--   4. For non-"qris" triggers, enforces daily cap and atomically executes INCR + EXPIRE 86400.
--   5. Acquires per-trigger cooldown via SET NX EX and returns "OK".

if #KEYS ~= 3 or #ARGV ~= 3 then
  return { err = "ERR_INVALID_ARGS" }
end

local trigger = ARGV[1]
local cooldown_ttl = tonumber(ARGV[2])
local daily_limit = tonumber(ARGV[3])

if type(trigger) ~= "string" or trigger == "" then
  return { err = "ERR_INVALID_ARGS" }
end
if cooldown_ttl == nil or cooldown_ttl <= 0 or cooldown_ttl == math.huge or cooldown_ttl ~= math.floor(cooldown_ttl) then
  return { err = "ERR_INVALID_ARGS" }
end
if daily_limit == nil or daily_limit < 0 or daily_limit == math.huge or daily_limit ~= math.floor(daily_limit) then
  return { err = "ERR_INVALID_ARGS" }
end

if redis.call("GET", KEYS[1]) == "1" then
  return "ERR_OPTED_OUT"
end

if redis.call("EXISTS", KEYS[3]) == 1 then
  return "ERR_COOLDOWN"
end

if trigger ~= "qris" then
  local raw_daily = redis.call("GET", KEYS[2])
  local current_daily = 0
  if raw_daily ~= false then
    current_daily = tonumber(raw_daily) or 0
  end
  if current_daily >= daily_limit then
    return "ERR_DAILY_CAP"
  end

  local n = redis.call("INCR", KEYS[2])
  if n == 1 or redis.call("TTL", KEYS[2]) == -1 then
    redis.call("EXPIRE", KEYS[2], 86400)
  end
end

local acquired = redis.call("SET", KEYS[3], "1", "NX", "EX", cooldown_ttl)
if not acquired then
  return "ERR_COOLDOWN"
end

return "OK"
