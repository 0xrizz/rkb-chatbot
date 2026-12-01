-- KEYS[1]: active_codes:{subtotal_idr} (Redis 7.2 ZSET)
-- KEYS[2]: pending_nominal:{total_tagihan_idr}
-- ARGV[1]: unique_code (integer 10..999)
-- ARGV[2]: expected_expires_at (integer Unix epoch seconds >= 0)
-- ARGV[3]: order_id (non-empty string)
--
-- Score-guarded ZSET lease release & owner-checked pending_nominal cleanup:
--   1. Validates unique_code, expected_expires_at, and order_id before any mutation.
--   2. Checks ZSCORE KEYS[1] unique_code; only releases if score ~= false and score <= expected_expires_at.
--   3. Executes ZREM KEYS[1] unique_code, then reads KEYS[2] and deletes it ONLY if
--      cjson.decode succeeds and decoded.order_id == order_id.
--   4. Returns 1 when lease was released, 0 on absent code or stale sweep.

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

if #KEYS < 2 or #ARGV < 3 then
  return redis.error_reply("INVALID_ARGUMENT")
end

local zkey = KEYS[1]
local pending_key = KEYS[2]
if type(zkey) ~= "string" or zkey == "" or type(pending_key) ~= "string" or pending_key == "" then
  return redis.error_reply("INVALID_ARGUMENT")
end

local unique_code = parse_finite_int(ARGV[1])
if unique_code == nil or unique_code < 10 or unique_code > 999 then
  return redis.error_reply("INVALID_ARGUMENT")
end

local expected_expires_at = parse_finite_int(ARGV[2])
if expected_expires_at == nil or expected_expires_at < 0 then
  return redis.error_reply("INVALID_ARGUMENT")
end

local order_id = ARGV[3]
if type(order_id) ~= "string" or order_id == "" then
  return redis.error_reply("INVALID_ARGUMENT")
end

local member = tostring(unique_code)
local score = redis.call("ZSCORE", zkey, member)
if score ~= false and tonumber(score) <= expected_expires_at then
  redis.call("ZREM", zkey, member)
  local val = redis.call("GET", pending_key)
  if val ~= false then
    local ok, decoded = pcall(cjson.decode, val)
    if ok and type(decoded) == "table" and decoded.order_id == order_id then
      redis.call("DEL", pending_key)
    end
  end
  return 1
end

return 0
