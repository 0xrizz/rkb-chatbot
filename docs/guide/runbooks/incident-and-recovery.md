# Runbook: Incident Response & Recovery

> [!NOTE]
> This runbook covers **Pre-Production / Staging** (`docker-compose.preprod.yml`, `scripts/preprod.sh`). For **Production** recovery, smoke checks (`scripts/prod-smoke.sh`), and volume backups (`scripts/prod-backup.sh`), see [`production-operations.md`](production-operations.md).

Operational procedures for service restarts, Redis AOF/RDB inspection, stuck order rollback (`WF-06`), and Cloudflare Tunnel (`cloudflared`) recovery.

---

## 1. Service Health & Restart (`docker-compose.preprod.yml`)

Check container status and logs across all 6 services (`redis`, `hermes`, `n8n`, `n8n-runners`, `bot`, `cloudflared`):

```bash
./scripts/preprod.sh status
docker compose --env-file .env.preprod -f docker-compose.preprod.yml logs --tail=100 bot n8n n8n-runners hermes redis cloudflared
```

Check `rkb-bot-preprod` health directly on `rkb_internal`:

```bash
docker exec rkb-bot-preprod bun -e "fetch('http://127.0.0.1:3000/health').then((r) => r.json()).then(console.log)"
```

Restart a single unhealthy service without dropping `rkb_internal` volumes:

```bash
docker compose --env-file .env.preprod -f docker-compose.preprod.yml restart bot
docker compose --env-file .env.preprod -f docker-compose.preprod.yml restart hermes
```

---

## 2. `cloudflared` Tunnel Recovery

**Symptom:** Telegram webhooks fail to reach `bot` (`POST /webhook/tg` on `:3000`) or `WF-04` returns `502 Bad Gateway`.

1. Inspect `cloudflared` logs for QUIC (`UDP/7844`) connection drops:
   ```bash
   docker logs --tail=100 rkb-cloudflared-preprod
   ```
2. Verify tunnel info and restart `cloudflared` on `rkb_internal`:
   ```bash
   docker exec rkb-cloudflared-preprod cloudflared tunnel info || true
   docker compose --env-file .env.preprod -f docker-compose.preprod.yml restart cloudflared
   ```
3. Confirm Telegram webhook status (when `BOT_MODE=webhook`):
   ```bash
   curl -s "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getWebhookInfo" | jq .
   ```

---

## 3. Redis AOF Inspection & Memory Recovery

Redis runs with `--appendonly yes` and `--maxmemory-policy noeviction` (`128M`).

1. Check memory and keyspace counts:
   ```bash
   docker exec rkb-redis-preprod redis-cli info memory
   docker exec rkb-redis-preprod redis-cli dbsize
   ```
2. Check Hermes circuit breaker and catalogue cache state:
   ```bash
   docker exec rkb-redis-preprod redis-cli get cb:state:hermes
   docker exec rkb-redis-preprod redis-cli get cb:failures:hermes
   docker exec rkb-redis-preprod redis-cli get cb:probe:hermes
   docker exec rkb-redis-preprod redis-cli ttl cache:katalog_kopi
   ```
3. If `cache:katalog_kopi` is missing (`-2`), trigger `WF-03` immediately:
   ```bash
   curl -X POST "https://<your-tunnel-domain>/webhook/refresh_catalog"
   ```

---

## 4. Stuck Order Rollback (`WF-06`)

**Symptom:** An order stays `PENDING_PAYMENT` past its 30-minute (`1800 s`) TTL, holding `stock:{sku}` and `active_codes:{subtotal_idr}`.

1. Inspect the pending expiry ZSET:
   ```bash
   docker exec rkb-redis-preprod redis-cli zrange orders:pending_expiry 0 -1 withscores
   ```
2. Verify `WF-06` (`wf06-expiry-rollback.json`) is **Active** in the `n8n` UI and its 60-second schedule trigger is running.
3. To cancel a specific order manually via `WF-06`:
   ```bash
   curl -X POST "https://<your-tunnel-domain>/webhook/cancel-order" \
     -H "Content-Type: application/json" \
     -H "X-Internal-Secret: ${INTERNAL_WEBHOOK_SECRET}" \
     -d '{"order_id":"ORD-XXXXXXXXX","reason":"operator_manual_rollback"}'
   ```
4. Confirm `order:<id>:status` is `CANCELLED` or `EXPIRED` in Redis and `Pesanan_B2B` is updated in Google Sheets.
