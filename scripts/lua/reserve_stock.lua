-- KEYS[1..N]: stock:{sku_1} .. stock:{sku_N}
-- ARGV[1..N]: decimal kg strings (e.g., "0.1", "0.2", "1.0", "25.0")
--
-- Atomic all-or-nothing integer-gram CAS reservation:
--   1. Rejects empty KEYS or mismatched KEYS/ARGV counts with INVALID_NUMBER.
--   2. Validates all N keys and quantities before issuing any SET.
--   3. Tracks cumulative remaining grams per key so duplicate KEYS cannot bypass stock checks.
--   4. Rejects missing keys (raw == false) with SKU_NOT_FOUND (never coerces false to "0").
--   5. Rejects malformed, >2-decimal, non-numeric, NaN, Inf, or negative values with INVALID_NUMBER.
--   6. Rejects quantities < 100g (< 0.1 kg) with MIN_ORDER_0_1_KG.
--   7. Rejects cur_g < qty_g with INSUFFICIENT_STOCK.
--   8. Writes and returns string.format("%.2f", ...) values (zero INCRBYFLOAT, zero raw floats).

if #KEYS == 0 or #KEYS ~= #ARGV then
  return { err = "INVALID_NUMBER" }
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

local remaining_by_key = {}
local next_balances = {}

for i = 1, #KEYS do
  local key = KEYS[i]
  local qty_kg = parse_non_negative_decimal(ARGV[i])
  if qty_kg == nil then
    return { err = "INVALID_NUMBER" }
  end

  local cur_g = remaining_by_key[key]
  if cur_g == nil then
    local raw_stock = redis.call("GET", key)
    if raw_stock == false then
      return { err = "SKU_NOT_FOUND" }
    end
    local cur_kg = parse_non_negative_decimal(raw_stock)
    if cur_kg == nil then
      return { err = "INVALID_NUMBER" }
    end
    cur_g = math.floor(cur_kg * 1000 + 0.5)
  end

  local qty_g = math.floor(qty_kg * 1000 + 0.5)
  if qty_g < 100 then
    return { err = "MIN_ORDER_0_1_KG" }
  end

  if cur_g < qty_g then
    return { err = "INSUFFICIENT_STOCK" }
  end

  local new_g = cur_g - qty_g
  remaining_by_key[key] = new_g
  next_balances[i] = string.format("%.2f", new_g / 1000)
end

local results = {}
for i = 1, #KEYS do
  redis.call("SET", KEYS[i], next_balances[i])
  results[i] = next_balances[i]
end

return results
