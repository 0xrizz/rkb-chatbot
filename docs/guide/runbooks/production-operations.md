# Runbook: Production Operations & Recovery

Operational procedures for the production stack (`docker-compose.prod.yml`) on AWS EC2 (`/opt/rkb/app`): lifecycle control with [`scripts/prod.sh`](../../../scripts/prod.sh), non-destructive smoke verification with [`scripts/prod-smoke.sh`](../../../scripts/prod-smoke.sh), and automated volume backups with [`scripts/prod-backup.sh`](../../../scripts/prod-backup.sh).

For **Pre-Production / Staging** incident procedures, see [`incident-and-recovery.md`](incident-and-recovery.md). For initial production provisioning, see [`../production-deployment.md`](../production-deployment.md). For the `n8n` 3.6.8 external runner upgrade procedure, see [`../../runbooks/n8n-upgrade-v3.md`](../../runbooks/n8n-upgrade-v3.md).

---

## 1. Stack Lifecycle & Recovery (`scripts/prod.sh`)

Manage all 6 production services (`redis`, `hermes`, `n8n`, `n8n-runners`, `bot`, `cloudflared`) from `/opt/rkb/app`:

```bash
# Check container status and healthchecks
./scripts/prod.sh status

# Tail logs across all services or a single service (--tail=100 -f)
./scripts/prod.sh logs
./scripts/prod.sh logs bot

# Open an interactive shell inside a running container
./scripts/prod.sh shell hermes

# Run fail-closed .env.prod and router preflight without restarting containers
./scripts/prod.sh preflight

# Start or rebuild the stack (runs preflight first, then waits for healthchecks)
./scripts/prod.sh up
./scripts/prod.sh rebuild

# Stop all production containers
./scripts/prod.sh down
```

Restart a single unhealthy container without disturbing `rkb_prod_*` volumes or the other services:

```bash
docker compose --env-file .env.prod -f docker-compose.prod.yml restart bot
docker compose --env-file .env.prod -f docker-compose.prod.yml restart hermes
```

---

## 2. Production Smoke Gate (`scripts/prod-smoke.sh`)

[`scripts/prod-smoke.sh`](../../../scripts/prod-smoke.sh) runs a non-destructive, GET-only HTTP and Redis configuration check:

```bash
./scripts/prod-smoke.sh
```

It verifies five checks and exits non-zero with `OPS_SMOKE_FAILED: ...` on the first failure (or prints `OPS_SMOKE_OK: all production smoke checks passed`):

1. **Bot health:** `GET https://bot.rkb-chatbot-hobby.my.id/health` returns HTTP `200`.
2. **Hermes health:** `docker exec rkb-hermes-prod` probes `http://127.0.0.1:8642/health` for HTTP `200` (overridable via `HERMES_HEALTH_URL`).
3. **QRIS Worker:** `GET https://qris.rkb-chatbot-hobby.my.id/qris/generate` responds with HTTP `200`, `401`, `403`, or `405` (confirming edge reachability without mutating state).
4. **PDF Worker:** `GET https://pdf.rkb-chatbot-hobby.my.id/invoice/generate` responds with HTTP `200`, `401`, `403`, or `405`.
5. **Redis persistence & eviction policy:** `docker exec rkb-redis-prod redis-cli --raw CONFIG GET` confirms both `maxmemory-policy=noeviction` and `appendonly=yes`.

---

## 3. Volume Backups & Restore (`scripts/prod-backup.sh`)

### Automated Backup Behaviour

[`scripts/prod-backup.sh`](../../../scripts/prod-backup.sh) archives the three stateful Docker volume directories with `umask 077` and `chmod 0600`:

- **Default destination:** `/opt/rkb/backups/rkb-backup-YYYYMMDD-HHMMSS.tar.gz` (`BACKUP_DIR`).
- **Retention:** Prunes archives older than `7` days (`RETENTION_DAYS=7`) only after the new archive is created and verified non-empty.
- **Included volume paths (`SOURCE_DIRS`):**
  - `/var/lib/docker/volumes/rkb-prod_rkb_prod_redis_data/_data`
  - `/var/lib/docker/volumes/rkb-prod_rkb_prod_n8n_data/_data`
  - `/var/lib/docker/volumes/rkb-prod_rkb_prod_hermes_data/_data`
- **Failure alerting:** On any error, the script logs `OPS_BACKUP_FAILED: <reason>` (with `TELEGRAM_BOT_TOKEN` redacted) and sends a Telegram alert to every chat ID in `ADMIN_CHAT_ID`, reading credentials from `/opt/rkb/app/.env.prod` when not already exported.

Run a manual backup on the EC2 host (requires read access to `/var/lib/docker/volumes`):

```bash
sudo /opt/rkb/app/scripts/prod-backup.sh
```

### Restoring from a Backup Archive

1. Stop the production stack so Redis AOF, `n8n` SQLite, and `rkb_memory.db` are quiescent:
   ```bash
   cd /opt/rkb/app
   ./scripts/prod.sh down
   ```
2. Extract the chosen archive back to root (`/`) to restore `/var/lib/docker/volumes/rkb-prod_*`:
   ```bash
   sudo tar -xzf /opt/rkb/backups/rkb-backup-YYYYMMDD-HHMMSS.tar.gz -C /
   ```
3. Bring the stack back up and run the smoke gate:
   ```bash
   ./scripts/prod.sh up
   ./scripts/prod-smoke.sh
   ```
