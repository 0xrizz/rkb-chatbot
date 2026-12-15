import type { GrindSize } from "./clients";

export interface RedisStore {
  get(key: string): Promise<string | null>;
  setNxEx(key: string, value: string, ttlSeconds: number): Promise<string | null>;
  setEx(key: string, ttlSeconds: number, value: string): Promise<string | null>;
  set(key: string, value: string): Promise<string | null>;
  hget(key: string, field: string): Promise<string | null>;
  incr(key: string): Promise<number>;
  del(key: string): Promise<number>;
  expire(key: string, ttlSeconds: number): Promise<number>;
}

export class BunRedisStore implements RedisStore {
  private readonly client: Bun.RedisClient;

  constructor(redisUrl: string) {
    this.client = new Bun.RedisClient(redisUrl);
  }

  async get(key: string): Promise<string | null> {
    return await this.client.get(key);
  }

  async setNxEx(key: string, value: string, ttlSeconds: number): Promise<string | null> {
    const res = await this.client.send("SET", [key, value, "NX", "EX", String(ttlSeconds)]);
    return typeof res === "string" ? res : null;
  }

  async setEx(key: string, ttlSeconds: number, value: string): Promise<string | null> {
    const res = await this.client.send("SET", [key, value, "EX", String(ttlSeconds)]);
    return typeof res === "string" ? res : null;
  }

  async set(key: string, value: string): Promise<string | null> {
    const res = await this.client.set(key, value);
    return typeof res === "string" ? res : null;
  }

  async hget(key: string, field: string): Promise<string | null> {
    return await this.client.hget(key, field);
  }

  async incr(key: string): Promise<number> {
    return await this.client.incr(key);
  }

  async del(key: string): Promise<number> {
    return await this.client.del(key);
  }

  async expire(key: string, ttlSeconds: number): Promise<number> {
    return Number(await this.client.send("EXPIRE", [key, String(ttlSeconds)]));
  }
}

export async function acquireUpdateIdempotency(
  redis: RedisStore,
  updateId: number,
): Promise<boolean> {
  const result = await redis.setNxEx(`idemp:tg:${updateId}`, "1", 900);
  return result === "OK";
}

export interface CatalogItem {
  sku: string;
  nama_produk: string;
  harga_100g?: number;
  harga_200g?: number;
  harga_1kg?: number;
  status_aktif: boolean;
}

export async function loadActiveCatalog(redis: RedisStore): Promise<CatalogItem[]> {
  const raw = await redis.get("cache:katalog_kopi");
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { items?: CatalogItem[] } | CatalogItem[];
    const items = Array.isArray(parsed) ? parsed : (parsed.items ?? []);
    return items.filter((item) => Boolean(item?.status_aktif));
  } catch {
    return [];
  }
}

export interface OrderStatusSnapshot {
  orderId: string | null;
  status: string | null;
  meta: Record<string, unknown> | null;
}

export async function readOrderStatus(
  redis: RedisStore,
  chatId: number,
  explicitOrderId?: string,
): Promise<OrderStatusSnapshot> {
  const orderId = explicitOrderId || (await redis.hget(`session:${chatId}`, "order_id"));
  if (!orderId) {
    return { orderId: null, status: null, meta: null };
  }
  const [status, rawMeta] = await Promise.all([
    redis.get(`order:${orderId}:status`),
    redis.get(`order:${orderId}:meta`),
  ]);
  let meta: Record<string, unknown> | null = null;
  if (rawMeta) {
    try {
      meta = JSON.parse(rawMeta) as Record<string, unknown>;
    } catch {
      meta = null;
    }
  }
  return { orderId, status, meta };
}

function asPositiveFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

export async function resolveOrderNominal(
  redis: RedisStore,
  orderId: string,
): Promise<number | null> {
  const rawMeta = await redis.get(`order:${orderId}:meta`);
  if (!rawMeta) return null;
  try {
    const meta = JSON.parse(rawMeta) as {
      total_tagihan_idr?: unknown;
      nominal_unik?: unknown;
    };
    return (
      asPositiveFiniteNumber(meta.total_tagihan_idr) ??
      asPositiveFiniteNumber(meta.nominal_unik)
    );
  } catch {
    return null;
  }
}

export interface CheckoutItem {
  sku: string;
  qty_kg: number;
  grind_size?: GrindSize | null;
}

const VALID_REORDER_GRIND_SIZES = new Set<GrindSize>([
  "Whole Bean",
  "Giling Kasar",
  "Giling Sedang",
  "Giling Halus",
]);

export async function resolveReorderItems(
  redis: RedisStore,
  orderId: string,
): Promise<CheckoutItem[]> {
  const rawMeta = await redis.get(`order:${orderId}:meta`);
  if (!rawMeta) return [];
  try {
    const meta = JSON.parse(rawMeta) as { items?: CheckoutItem[] };
    if (!Array.isArray(meta.items)) return [];
    return meta.items.map((it) => {
      const grind =
        typeof it.grind_size === "string" && VALID_REORDER_GRIND_SIZES.has(it.grind_size as GrindSize)
          ? (it.grind_size as GrindSize)
          : undefined;
      return {
        sku: it.sku,
        qty_kg: it.qty_kg,
        ...(grind ? { grind_size: grind } : {}),
      };
    });
  } catch {
    return [];
  }
}

export type BreakerCheckResult =
  | { allowed: true; isProbe: boolean }
  | { allowed: false; isProbe: false };

export async function checkHermesBreaker(redis: RedisStore): Promise<BreakerCheckResult> {
  const state = await redis.get("cb:state:hermes");
  if (state === "OPEN") {
    return { allowed: false, isProbe: false };
  }
  if (state === "HALF_OPEN") {
    const probe = await redis.setNxEx("cb:probe:hermes", "1", 30);
    if (probe === "OK") {
      return { allowed: true, isProbe: true };
    }
    return { allowed: false, isProbe: false };
  }
  return { allowed: true, isProbe: false };
}

export type HermesOutcome = "SUCCESS" | "DOMAIN_REJECTED" | "TRANSIENT_FAILURE";

export async function recordHermesOutcome(
  redis: RedisStore,
  outcome: HermesOutcome,
  isProbe: boolean,
): Promise<void> {
  if (outcome === "SUCCESS" || outcome === "DOMAIN_REJECTED") {
    await redis.set("cb:failures:hermes", "0");
    await redis.del("cb:state:hermes");
    await redis.del("cb:probe:hermes");
    return;
  }

  if (isProbe) {
    await redis.setEx("cb:state:hermes", 120, "OPEN");
    return;
  }

  const failures = await redis.incr("cb:failures:hermes");
  await redis.expire("cb:failures:hermes", 300);
  if (failures >= 3) {
    await redis.setEx("cb:state:hermes", 60, "OPEN");
  }
}

export const IDLE_SESSION_TTL_MS = 86_400_000;
export const LAST_ACTIVE_TTL_SECONDS = 604_800;

export async function rotateIdleSessionEpoch(
  redis: RedisStore,
  chatId: number,
  nowMs = Date.now(),
): Promise<number> {
  const lastActiveKey = `rkb:last_active:${chatId}`;
  const epochKey = `rkb:epoch:${chatId}`;
  const rawLastActive = await redis.get(lastActiveKey);
  if (rawLastActive !== null && rawLastActive.trim() !== "") {
    const lastActiveMs = Number(rawLastActive);
    if (Number.isFinite(lastActiveMs) && nowMs - lastActiveMs > IDLE_SESSION_TTL_MS) {
      await redis.incr(epochKey);
    }
  }
  await redis.setEx(lastActiveKey, LAST_ACTIVE_TTL_SECONDS, String(nowMs));
  return Number(await redis.get(epochKey)) || 0;
}
