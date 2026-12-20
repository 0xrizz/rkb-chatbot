# n8n `3.6.8` Two-Hop Upgrade & External Runners Runbook

Operational runbook for upgrading Rumah Kopi Banjarsengon (`rkb-chatbot`) from `n8nio/n8n:1.85.4` to `n8nio/n8n:3.6.8` with isolated external task runners (`n8nio/runners:3.6.8`) per `TECH-075`.

> **Critical Invariants:**
> - **No Direct `1.85.4 -> 3.6.8` Upgrade:** Direct `1.x -> 3.x` jumps skip `2.x` schema transitions and `Settings > Migration Report`. Always execute the two-hop path `1.85.4 -> 2.50.16 -> 3.6.8`.
> - **Stopped-Container Consistency:** Always run `docker compose ... stop n8n n8n-runners` (or `stop n8n` when on `1.85.4`) before archiving or restoring SQLite `.n8n` volumes (`rkb_preprod_n8n_data` / `rkb_prod_n8n_data`) so `-wal` and `-shm` files checkpoint cleanly.
> - **Encryption Key Pairing & Secret Hygiene:** Archive the matching `N8N_ENCRYPTION_KEY` alongside every `.n8n` tarball. Never print, echo, or commit `N8N_ENCRYPTION_KEY` or `N8N_RUNNERS_AUTH_TOKEN`.

## Upgrade State Machine

```text
V1Pinned (1.85.4)
  -> BackupHop1 (stop n8n + backup volume & N8N_ENCRYPTION_KEY)
  -> V2Staging (boot n8nio/n8n:2.50.16 + n8nio/runners:2.50.16)
  -> ReportVerified (Settings > Migration Report: 0 unresolved blockers)
  -> BackupHop2 (stop n8n n8n-runners + backup volume & N8N_ENCRYPTION_KEY)
  -> V3Active (boot 3.6.8 + n8n-runners:3.6.8, healthcheck + smoke green)
  | RolledBack (on Migration Report blocker or smoke failure: restore pre-hop tarball + matching N8N_ENCRYPTION_KEY + prior tag)
```

## Preconditions

1. Repo contract tests pass offline:
   ```bash
   bun test tests/prod/
   ```
2. Generate `N8N_RUNNERS_AUTH_TOKEN` (`>= 16` chars) locally on the target host without printing it to logs or terminal history:
   ```bash
   openssl rand -hex 24
   ```
   Populate `N8N_RUNNERS_AUTH_TOKEN` in `.env.preprod` and `.env.prod` (never commit `.env.*` files).
3. Verify `N8N_ENCRYPTION_KEY` is backed up in the host secret store and paired with every volume archive.
4. Confirm `n8n/n8n-task-runners.json` is present and allows `crypto,net,zlib,node:crypto,node:net,node:zlib`.

---

## Phase 1 — Preprod Two-Hop (`1.85.4 -> 2.50.16 -> 3.6.8`)

Always validate the full upgrade and external runner execution in `preprod` before touching `prod`.

1. **Stop `preprod` `n8n` and `n8n-runners` before Hop 1 backup:**
   ```bash
   docker compose --env-file .env.preprod -f docker-compose.preprod.yml stop n8n n8n-runners
   ```
2. **Back up `rkb_preprod_n8n_data` and pair `N8N_ENCRYPTION_KEY`:**
   - Archive the stopped `rkb_preprod_n8n_data` Docker volume and record its SHA-256 checksum alongside a secure reference to the `preprod` `N8N_ENCRYPTION_KEY`.
   - *Drift recovery note:* If unpinned `:latest` previously drifted `preprod` into `3.x`, run `./scripts/preprod.sh reset` to clear the drifted `rkb_preprod_n8n_data` volume, then seed `rkb_preprod_n8n_data` from a stopped-container `1.85.4` backup + matching `N8N_ENCRYPTION_KEY` if rehearsing the `1.85.4` migration.
3. **Hop 1 — Boot `2.50.16` and verify `Settings > Migration Report`:**
   - Temporarily set `n8nio/n8n:2.50.16` and start `n8n` alone on the pre-upgrade manifest, or pair `n8nio/n8n:2.50.16` + `n8nio/runners:2.50.16` if using the 6-service manifest.
   - Open the n8n UI and inspect **`Settings > Migration Report`**.
   - **Gate:** Do NOT proceed unless `Settings > Migration Report` shows **0 unresolved blockers**.
4. **Stop `preprod` `n8n` and `n8n-runners` before Hop 2 backup:**
   ```bash
   docker compose --env-file .env.preprod -f docker-compose.preprod.yml stop n8n n8n-runners
   ```
   Take a second stopped-container backup of `rkb_preprod_n8n_data` (`2.50.16` baseline) + `N8N_ENCRYPTION_KEY` pairing and verify the tarball checksum.
5. **Hop 2 — Boot `3.6.8` and run `preprod` verification:**
   - Restore the pinned `3.6.8` manifest and run:
     ```bash
     ./scripts/preprod.sh up
     ```
   - Verify all 6 services (`redis`, `hermes`, `n8n`, `n8n-runners`, `bot`, `cloudflared`) report `healthy` (including `n8n-runners` on `127.0.0.1:5680/healthz`).
   - Verify `0600` permissions on `/home/node/.n8n/config` (`N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true`).
   - Execute end-to-end verification (covering `wf01`..`wf08` Code nodes using `crypto`, `net`, `zlib`):
     ```bash
     PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts
     ```

---

## Phase 2 — Prod Two-Hop (`1.85.4 -> 2.50.16 -> 3.6.8`)

Proceed only after Phase 1 (`preprod` `3.6.8`) is completely green.

1. **Pre-flight & Hop 1 Stopped-Container Backup (`1.85.4`):**
   - Validate `.env.prod` (`N8N_RUNNERS_AUTH_TOKEN >= 16` chars, zero staging leaks):
     ```bash
     ./scripts/prod.sh preflight
     ```
   - Stop `n8n` and `n8n-runners` (if `n8n-runners` does not yet exist on the pre-upgrade `1.85.4` manifest, run `docker compose --env-file .env.prod -f docker-compose.prod.yml stop n8n` without `n8n-runners`) so `sqlite-pooled` `-wal`/`-shm` files checkpoint cleanly:
     ```bash
     docker compose --env-file .env.prod -f docker-compose.prod.yml stop n8n n8n-runners
     ```
   - Run `./scripts/prod-backup.sh` to archive `/var/lib/docker/volumes/rkb-prod_rkb_prod_n8n_data/_data` (`rkb_prod_n8n_data`), verify the tarball SHA-256 checksum, and confirm the matching `N8N_ENCRYPTION_KEY` is archived in the secure vault.
2. **Hop 1 — Boot `n8nio/n8n:2.50.16` and inspect `Settings > Migration Report`:**
   - Temporarily pin `n8nio/n8n:2.50.16` in `docker-compose.prod.yml` and boot `n8nio/n8n:2.50.16` alone on the pre-upgrade manifest, or pair `n8nio/n8n:2.50.16` + `n8nio/runners:2.50.16` if using the 6-service manifest.
   - Inspect **`Settings > Migration Report`** in the n8n admin UI.
   - **Gate:** If any unresolved blocker appears, abort immediately and follow the Rollback Procedure below.
3. **Hop 2 Stopped-Container Backup (`2.50.16`):**
   - Stop `n8n` and `n8n-runners`:
     ```bash
     docker compose --env-file .env.prod -f docker-compose.prod.yml stop n8n n8n-runners
     ```
   - Capture the second stopped-container backup via `./scripts/prod-backup.sh` (backing up `rkb_prod_n8n_data` at `2.50.16` before the one-way `3.x` DB migration) and verify its checksum.
4. **Hop 2 — Deploy `3.6.8` and run production smoke checks:**
   - Ensure `docker-compose.prod.yml` pins `n8nio/n8n:3.6.8` and `n8nio/runners:3.6.8`, then start all 6 services:
     ```bash
     ./scripts/prod.sh up
     ```
   - Verify `0600` permissions on `/home/node/.n8n/config` inside `rkb-n8n-prod` and confirm `rkb-n8n-runners-prod` reports `healthy`.
   - Run the non-destructive production smoke gate:
     ```bash
     ./scripts/prod-smoke.sh
     ```

---

## Rollback Procedure

The `2.50.16 -> 3.6.8` SQLite migration is **one-way**. Never downgrade the `n8nio/n8n` image tag against a `3.x`-migrated `.n8n` volume.

1. **Stop `n8n` and `n8n-runners` immediately:**
   ```bash
   docker compose --env-file .env.prod -f docker-compose.prod.yml stop n8n n8n-runners
   ```
   *(For `preprod`, substitute `.env.preprod`, `docker-compose.preprod.yml`, and `rkb_preprod_n8n_data`.)*
2. **Wipe the mutated `.n8n` volume contents (`rkb_prod_n8n_data`) and restore the pre-hop tarball:**
   - Clear `/var/lib/docker/volumes/rkb-prod_rkb_prod_n8n_data/_data` (removing any leftover `.sqlite`, `-wal`, and `-shm` files).
   - Extract only the `n8n` volume path from the verified pre-hop tarball (`1.85.4` or `2.50.16`); scoping avoids overwriting Redis/Hermes volumes in `scripts/prod-backup.sh` archives unless intended:
     ```bash
     tar -xzf <archive> -C / var/lib/docker/volumes/rkb-prod_rkb_prod_n8n_data/_data
     ```
3. **Verify `N8N_ENCRYPTION_KEY` pairing:**
   - Confirm `N8N_ENCRYPTION_KEY` in `.env.prod` matches the key paired with the restored tarball so stored credentials remain decryptable.
4. **Restore prior Compose manifest and boot:**
   - Check out the matching pre-hop `docker-compose.prod.yml` tag (`1.85.4` or `2.50.16`) and start the stack:
     ```bash
     docker compose --env-file .env.prod -f docker-compose.prod.yml up -d --wait
     ```
   - Re-run `./scripts/prod-smoke.sh` to confirm recovery.
