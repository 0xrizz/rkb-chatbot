-- KEYS[1]: order:{order_id}:status
-- KEYS[2]: stock:{sku_1}
-- KEYS[3]: active_codes:{subtotal_idr}
-- KEYS[4]: (optional) orders:pending_expiry
-- KEYS[5]: (optional) pending_nominal:{total_tagihan_idr}
-- KEYS[6..N]: (optional) stock:{sku_2} .. stock:{sku_k}
--
-- ARGV[1]: target_status ("EXPIRED" | "CANCELLED")
-- ARGV[2]: qty_kg_1 (non-negative decimal string with up to 2 decimal places)
-- ARGV[3]: unique_code_str (non-empty string)
-- ARGV[4]: (optional) order_id (required non-empty string when KEYS[4] is non-empty)
-- ARGV[5]: (optional) expected_expires_at (non-negative integer Unix epoch; enables score-guarded ZREM on KEYS[3])
-- ARGV[6..N]: (optional) qty_kg_2 .. qty_kg_k (matching KEYS[6..N] when N >= 6)
--
-- Atomic CAS order rollback:
--   1. Validates KEYS/ARGV counts, non-empty KEYS[1..3], non-empty ARGV[3], KEYS[4]/ARGV[4] pairing,
--      target_status, decimal kg args, and optional expected_expires_at before any Redis read/write.
--   2. Guards order:{id}:status == "PENDING_PAYMENT" (PAID -> ABORTED_ALREADY_PAID; other -> ABORTED_ALREADY_TERMINAL).
--   3. Validates all stock:{sku} balances before issuing any SET/ZREM/DEL (zero partial mutation on error).
--   4. Restores all SKU balances using integer-gram arithmetic formatted as "%.2f".
--   5. Sets order status, updates all stock keys, performs score-guarded ZREM on active_codes & owner-safe DEL on
--      pending_nominal, and removes order_id from orders:pending_expiry.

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

if #KEYS < 3 or #ARGV < 3 then
  return { err = "INVALID_ARGS" }
end

if type(KEYS[1]) ~= "string" or KEYS[1] == "" or
   type(KEYS[2]) ~= "string" or KEYS[2] == "" or
   type(KEYS[3]) ~= "string" or KEYS[3] == "" then
  return { err = "INVALID_ARGS" }
end

local has_pending_expiry_key = type(KEYS[4]) == "string" and KEYS[4] ~= ""
if has_pending_expiry_key and (type(ARGV[4]) ~= "string" or ARGV[4] == "") then
  return { err = "INVALID_ARGS" }
end

local target_status = ARGV[1]
if target_status ~= "EXPIRED" and target_status ~= "CANCELLED" then
  return { err = "INVALID_ARGS" }
end

local unique_code = ARGV[3]
if type(unique_code) ~= "string" or unique_code == "" then
  return { err = "INVALID_ARGS" }
end

local expected_expires_at = nil
if ARGV[5] ~= nil and ARGV[5] ~= "" then
  expected_expires_at = parse_finite_int(ARGV[5])
  if expected_expires_at == nil or expected_expires_at < 0 then
    return { err = "INVALID_ARGS" }
  end
end

local stock_keys = { KEYS[2] }
local qty_grams = {}
local first_qty = parse_non_negative_decimal(ARGV[2])
if first_qty == nil then
  return { err = "INVALID_ARGS" }
end
qty_grams[1] = math.floor(first_qty * 1000 + 0.5)

if #KEYS >= 6 or #ARGV >= 6 then
  if #KEYS ~= #ARGV or #KEYS < 6 then
    return { err = "INVALID_ARGS" }
  end
  for i = 6, #KEYS do
    if type(KEYS[i]) ~= "string" or KEYS[i] == "" then
      return { err = "INVALID_ARGS" }
    end
    local q = parse_non_negative_decimal(ARGV[i])
    if q == nil then
      return { err = "INVALID_ARGS" }
    end
    local idx = #stock_keys + 1
    stock_keys[idx] = KEYS[i]
    qty_grams[idx] = math.floor(q * 1000 + 0.5)
  end
end

local status = redis.call("GET", KEYS[1])
if status == "PAID" then
  return { err = "ABORTED_ALREADY_PAID" }
end
if status ~= "PENDING_PAYMENT" then
  return { err = "ABORTED_ALREADY_TERMINAL" }
end

local cur_by_key = {}
local next_balances = {}
for i = 1, #stock_keys do
  local skey = stock_keys[i]
  local cur_g = cur_by_key[skey]
  if cur_g == nil then
    local raw_stock = redis.call("GET", skey)
    if raw_stock == false then
      return { err = "INVALID_ARGS" }
    end
    local cur_kg = parse_non_negative_decimal(raw_stock)
    if cur_kg == nil then
      return { err = "INVALID_ARGS" }
    end
    cur_g = math.floor(cur_kg * 1000 + 0.5)
  end
  local next_g = cur_g + qty_grams[i]
  cur_by_key[skey] = next_g
  next_balances[i] = string.format("%.2f", next_g / 1000)
end

redis.call("SET", KEYS[1], target_status)
for i = 1, #stock_keys do
  redis.call("SET", stock_keys[i], next_balances[i])
end

local pending_key = KEYS[5]
local has_pending_key = type(pending_key) == "string" and pending_key ~= ""
local order_id = type(ARGV[4]) == "string" and ARGV[4] ~= "" and ARGV[4] or nil

local function inspect_pending_nominal()
  if not has_pending_key then
    return false, false
  end
  local val = redis.call("GET", pending_key)
  if val == false then
    return false, false
  end
  if order_id ~= nil then
    local ok, decoded = pcall(cjson.decode, val)
    if ok and type(decoded) == "table" and type(decoded.order_id) == "string" and decoded.order_id ~= "" then
      if decoded.order_id ~= order_id then
        return false, true
      end
      return true, false
    end
  end
  return true, false
end

if expected_expires_at ~= nil then
  local score = redis.call("ZSCORE", KEYS[3], unique_code)
  local has_pending_val, owner_mismatch = inspect_pending_nominal()
  if not owner_mismatch then
    if score ~= false and tonumber(score) <= expected_expires_at then
      redis.call("ZREM", KEYS[3], unique_code)
      if has_pending_val then
        redis.call("DEL", pending_key)
      end
    elseif score == false and has_pending_val then
      redis.call("DEL", pending_key)
    end
  end
else
  local has_pending_val, owner_mismatch = inspect_pending_nominal()
  if not owner_mismatch then
    redis.call("ZREM", KEYS[3], unique_code)
    if has_pending_val then
      redis.call("DEL", pending_key)
    end
  end
end

if has_pending_expiry_key and order_id ~= nil then
  redis.call("ZREM", KEYS[4], order_id)
end

local result = { target_status }
for i = 1, #next_balances do
  result[i + 1] = next_balances[i]
end
return result
