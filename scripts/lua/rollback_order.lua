-- KEYS[1]: order:{order_id}:status
-- KEYS[2]: stock:{sku}
-- KEYS[3]: active_codes:{subtotal_idr}
-- KEYS[4]: (optional) orders:pending_expiry
--
-- ARGV[1]: target_status ("EXPIRED" | "CANCELLED")
-- ARGV[2]: qty_kg_str (non-negative decimal string with up to 2 decimal places)
-- ARGV[3]: unique_code_str (non-empty string)
-- ARGV[4]: (optional) order_id (non-empty string when KEYS[4] is provided)
--
-- Atomic CAS order rollback:
--   1. Validates KEYS/ARGV counts, target_status, qty_kg_str, and unique_code_str.
--   2. Guards order:{id}:status == "PENDING_PAYMENT" (PAID -> ABORTED_ALREADY_PAID; other -> ABORTED_ALREADY_TERMINAL).
--   3. Validates stock:{sku} before issuing any SET/ZREM (zero partial mutation on error).
--   4. Restores stock using integer-gram arithmetic formatted as "%.2f".
--   5. Sets order status, updates stock, removes unique_code, and optionally removes order_id from pending_expiry.

if #KEYS < 3 or #ARGV < 3 then
  return { err = "INVALID_ARGS" }
end

local function parse_non_negative_decimal(raw)
  if type(raw) ~= "string" then
    return nil
  end
  if string.match(raw, "^%d+$") == nil and string.match(raw, "^%d+%.%d%d?$") == nil then
    return nil
  end
  local num = tonumber(raw)
  if num == nil or num ~= num or num == math.huge or num < 0 then
    return nil
  end
  return num
end

local target_status = ARGV[1]
if target_status ~= "EXPIRED" and target_status ~= "CANCELLED" then
  return { err = "INVALID_ARGS" }
end

local qty_kg = parse_non_negative_decimal(ARGV[2])
if qty_kg == nil then
  return { err = "INVALID_ARGS" }
end

local unique_code = ARGV[3]
if type(unique_code) ~= "string" or unique_code == "" then
  return { err = "INVALID_ARGS" }
end

local status = redis.call("GET", KEYS[1])
if status == "PAID" then
  return { err = "ABORTED_ALREADY_PAID" }
end
if status ~= "PENDING_PAYMENT" then
  return { err = "ABORTED_ALREADY_TERMINAL" }
end

local raw_stock = redis.call("GET", KEYS[2])
if raw_stock == false then
  return { err = "INVALID_ARGS" }
end

local cur_kg = parse_non_negative_decimal(raw_stock)
if cur_kg == nil then
  return { err = "INVALID_ARGS" }
end

local cur_g = math.floor(cur_kg * 1000 + 0.5)
local qty_g = math.floor(qty_kg * 1000 + 0.5)
local next_stock = string.format("%.2f", (cur_g + qty_g) / 1000)

redis.call("SET", KEYS[1], target_status)
redis.call("SET", KEYS[2], next_stock)
redis.call("ZREM", KEYS[3], unique_code)

if KEYS[4] ~= nil and KEYS[4] ~= "" and ARGV[4] ~= nil and ARGV[4] ~= "" then
  redis.call("ZREM", KEYS[4], ARGV[4])
end

return { target_status, next_stock }
