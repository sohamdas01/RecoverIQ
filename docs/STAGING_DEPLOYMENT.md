# RecoverIQ — Staging Deployment Runbook

Single VM, Docker Compose, Caddy for automatic HTTPS. Files:

| File | Purpose |
|---|---|
| `docker-compose.staging.yml` | The staging stack (frontend, backend, PostgreSQL, Redis, Redpanda, Qdrant, ML service, GenAI service, Caddy) |
| `Caddyfile` | `STAGING_DOMAIN` → `frontend:3000`, `API_STAGING_DOMAIN` → `backend:4000`, automatic TLS |
| `staging.env.example` | Template for `.env.staging` (variable names only; the real file is git-ignored) |

> **Staging never uses production values.** Every secret, database, Firebase project setting, Razorpay
> key and Brevo key in `.env.staging` is created for staging only. Razorpay is **Test Mode only**
> (`rzp_test_…`); the backend refuses `rzp_live_…` keys. Never copy values from `backend/.env`,
> a developer machine or production.

---

## 1. Architecture and exposure

```
Internet ──80/443──► caddy ─┬─► frontend:3000        (network: edge)
                            └─► backend:4000          (networks: edge, egress, data)
data network (internal: no internet, no host ports):
    postgres:5432  redis:6379  redpanda:9092  qdrant:6333  ml-service:8000  genai-service:8001
egress network (outbound only): backend (Firebase, Razorpay test API, Brevo), genai-service (optional LLM)
```

- Only Caddy publishes ports (80, 443, 443/udp). No other service has a `ports:` entry.
- Exactly **one backend replica**. It runs the API plus the recovery consumer, outcome consumer,
  outbox relay and lease sweeper. The delayed retry scheduler is **off** (`RETRY_SCHEDULER_ENABLED=false`).
- Email delivery (Brevo) is **off** by default: recovery links are created, nothing is sent.
- Start-up order is enforced by health checks: the backend starts only after PostgreSQL, Redis,
  Redpanda (`rpk cluster health` reports healthy), Qdrant (`GET /readyz` returns 200), the ML service
  and the GenAI service are healthy; Caddy starts after the backend and frontend are healthy.
- Redpanda starts in production mode (`rpk redpanda mode production` runs before `rpk redpanda start`),
  so `developer_mode` is false: fsync is not bypassed and write caching is off. Verify after start with
  `docker compose --env-file .env.staging -f docker-compose.staging.yml exec redpanda curl -s localhost:9644/v1/node_config`
  (`"developer_mode":false`).
- Kafka must stay self-hosted (Redpanda in this stack): the backend's Kafka client has no SASL/TLS
  support, so managed Kafka services cannot be used without a code change.

Recommended VM: 4 vCPU, 8 GB RAM, 50 GB SSD, Ubuntu LTS with Docker Engine + Compose v2.
Firewall: allow inbound 22 (restricted to your IP), 80 and 443 only.

---

## 2. One-time external setup

### 2.1 DNS
Create two records pointing at the VM's public IP **before** the first start (Caddy needs them to
obtain certificates):

| Type | Name | Value |
|---|---|---|
| A (and AAAA if IPv6) | `staging.<your-domain>` | VM public IP |
| A (and AAAA if IPv6) | `api-staging.<your-domain>` | VM public IP |

Put the same hostnames in `.env.staging` as `STAGING_DOMAIN` and `API_STAGING_DOMAIN`.

### 2.2 Browser origin, recovery links and proxy (set by the compose file)
Derived from the domains, nothing extra to type:

| Backend variable | Value | Why |
|---|---|---|
| `FRONTEND_URL` | `https://${STAGING_DOMAIN}` | Base of every customer recovery link |
| `CORS_ORIGINS` | `https://${STAGING_DOMAIN}` | Only browser origin allowed to call the API (`*` is rejected in production mode) |
| `TRUST_PROXY` | `1` | Exactly one proxy hop (Caddy); login rate limits see the real client IP |

### 2.3 Frontend build-time configuration
`NEXT_PUBLIC_*` values are compiled into the frontend bundle **at image build time**:

- `NEXT_PUBLIC_BACKEND_URL` is set by the compose file to `https://${API_STAGING_DOMAIN}/api`.
- `NEXT_PUBLIC_FIREBASE_*` come from `.env.staging`.
- After changing any of them, rebuild the frontend image:
  `docker compose --env-file .env.staging -f docker-compose.staging.yml up -d --build frontend`

### 2.4 Firebase (Google sign-in, optional)
Without these values the Google button is hidden and email/password sign-in still works.

1. Use a Firebase project intended for staging (not the production one).
2. Firebase Console → Authentication → Sign-in method → enable **Google**.
3. Firebase Console → Authentication → Settings → **Authorized domains** → add `staging.<your-domain>`.
4. Put the web-app config in `NEXT_PUBLIC_FIREBASE_API_KEY`, `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`,
   `NEXT_PUBLIC_FIREBASE_PROJECT_ID`, `NEXT_PUBLIC_FIREBASE_APP_ID`, and the same project ID in
   `FIREBASE_PROJECT_ID` (backend).
5. A Google account can sign in only if a matching dashboard user already exists (created with
   `merchant:create`, §4.2). There is no self-service sign-up.

### 2.5 Razorpay (Test Mode only, optional)
1. Razorpay Dashboard → switch to **Test Mode** → API Keys → generate a test key pair →
   `RAZORPAY_KEY_ID` (`rzp_test_…`) and `RAZORPAY_KEY_SECRET`.
2. Test Mode → Webhooks → add webhook:
   - URL: `https://api-staging.<your-domain>/api/webhooks/razorpay-checkout`
   - Events: `payment.captured`, `order.paid`, `payment.failed`
   - Secret: a new random value → `RAZORPAY_WEBHOOK_SECRET`
3. Leave all three empty to run staging without checkout (the recovery page reports checkout as unavailable).
4. Never enter live keys. Only use Razorpay's documented test cards / UPI IDs.

---

## 3. Prepare the VM

```bash
git clone <repository-url> recoveriq && cd recoveriq
git checkout <release-commit>

cp staging.env.example .env.staging
chmod 600 .env.staging
# Fill in .env.staging. Generate each secret separately:
openssl rand -hex 32
```

Rules for `.env.staging`:
- Use hex values (as above) for `POSTGRES_PASSWORD` and `REDIS_PASSWORD`; they are embedded in connection URLs.
- `JWT_SECRET` must be at least 32 characters; all secrets must differ from each other.
- `ML_INTERNAL_TOKEN` / `GENAI_INTERNAL_TOKEN` are passed to both the backend and the matching service
  by the compose file, so they always match.
- Never commit `.env.staging` (git-ignored by `.env.*`).

**Always pass `--env-file .env.staging`.** Without it, Compose would read a `.env` file in the project
directory instead. Optional shortcut for the session:

```bash
alias dcs='docker compose --env-file .env.staging -f docker-compose.staging.yml'
```

Validate before starting (prints nothing on success; names any missing required variable):

```bash
docker compose --env-file .env.staging -f docker-compose.staging.yml config --quiet
```

---

## 4. First deployment

### 4.1 Start PostgreSQL and apply the migrations
Migrations are applied with `psql` exactly like CI (`.github/workflows/ci-cd.yml`: each SQL file in
order, `-v ON_ERROR_STOP=1 -q`). PostgreSQL has no published port, so `psql` runs inside its container
and uses the container's own credentials (nothing typed on the command line).

```bash
docker compose --env-file .env.staging -f docker-compose.staging.yml up -d postgres
# wait until "healthy"
docker compose --env-file .env.staging -f docker-compose.staging.yml ps postgres
```

Apply all 8 files **once, on the empty database, in this exact order**:

| # | File | Content |
|---|---|---|
| 1 | `drizzle/migrations/0000_salty_luminals.sql` | Base schema |
| 2 | `drizzle/migrations/0001_merchant_auth.sql` | Merchants, users, tenancy |
| 3 | `drizzle/migrations/0002_recovery_guardrails.sql` | Recovery guardrails |
| 4 | `drizzle/migrations/0003_delayed_retry_scheduler.sql` | Scheduled retry jobs |
| 5 | `drizzle/migrations/0004_razorpay_test_checkout.sql` | Razorpay test checkout orders |
| 6 | `drizzle/migrations/0005_durable_event_idempotency.sql` | Durable event idempotency |
| 7 | `drizzle/migrations/0006_event_lease_recovery.sql` | Event lease recovery |
| 8 | `drizzle/migrations/0007_durable_ingestion_outbox.sql` | Ingestion outbox |

```bash
for f in \
  drizzle/migrations/0000_salty_luminals.sql \
  drizzle/migrations/0001_merchant_auth.sql \
  drizzle/migrations/0002_recovery_guardrails.sql \
  drizzle/migrations/0003_delayed_retry_scheduler.sql \
  drizzle/migrations/0004_razorpay_test_checkout.sql \
  drizzle/migrations/0005_durable_event_idempotency.sql \
  drizzle/migrations/0006_event_lease_recovery.sql \
  drizzle/migrations/0007_durable_ingestion_outbox.sql
do
  echo "Applying $f"
  docker compose --env-file .env.staging -f docker-compose.staging.yml exec -T postgres \
    sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -q' < "$f" || { echo "FAILED: $f"; break; }
done
```

- Stop at the first failure; do not re-run files that already succeeded (they are not idempotent).
- Keep a record of the last applied file. Later releases apply **only the new** files, in order, the same way.
- Use one method consistently: `psql` does not write drizzle-kit's migration journal, so do not mix
  in `drizzle-kit migrate` against this database.

### 4.2 Start the full stack

```bash
docker compose --env-file .env.staging -f docker-compose.staging.yml up -d --build
docker compose --env-file .env.staging -f docker-compose.staging.yml ps
```

All services should become `healthy`. The backend refuses to start (and logs the variable names) if a
required secret is missing, too short or a known development default.

### 4.3 Create the first merchant and admin login (one time)
There is no sign-up page. Create the merchant from the running backend container. The password is
read from your shell's environment, so it never appears in the command line, shell history or `ps`:

```bash
read -rs -p "Admin password (min 12 chars): " MERCHANT_PASSWORD; echo
export MERCHANT_PASSWORD
docker compose --env-file .env.staging -f docker-compose.staging.yml exec -e MERCHANT_PASSWORD backend \
  npm run merchant:create -- --merchant "<Merchant name>" --email <admin-email> --role admin
unset MERCHANT_PASSWORD
```

Additional users for the same merchant: same command with `--merchant-id <merchant uuid>` instead of
`--merchant`, and `--role viewer|reviewer|admin`.

#### Handling the merchant webhook secret
When a merchant is created, the command prints its **Razorpay webhook URL and secret once**
(`/api/webhooks/razorpay/<merchantId>`). It is not shown again and is not retrievable from the UI.

- Run the command in a plain interactive SSH session: not inside CI, a recorded terminal, `script`, `tee`
  or any log collector, and never redirect its output to a file.
- Copy the secret directly into its destination (the merchant's Razorpay Test Mode webhook for
  `https://api-staging.<your-domain>/api/webhooks/razorpay/<merchantId>`) and/or the team's password manager.
- Never paste it into chat, tickets, docs, commits or `.env.staging`.
- Clear the terminal scrollback afterwards (`clear && printf '\e[3J'`).
- There is no rotation command yet. If the secret is exposed, treat that staging merchant as compromised:
  create a new merchant and stop using the old webhook.

### 4.4 Smoke checks (read-only)

```bash
curl -fsS https://api-staging.<your-domain>/health/live
curl -fsS https://api-staging.<your-domain>/health/ready     # postgres, redis, kafka all "ok"
curl -fsSI https://staging.<your-domain>/login | head -1      # HTTP/2 200
```

Then sign in at `https://staging.<your-domain>/login` with the admin created in §4.3.

---

## 5. Operations

| Task | Command (prefix with `docker compose --env-file .env.staging -f docker-compose.staging.yml`) |
|---|---|
| Status | `ps` |
| Logs (one service) | `logs -f --tail=200 backend` |
| Deploy a new commit | `git pull` → apply new migrations (§4.1) → `up -d --build` |
| Restart backend only | `restart backend` |
| Stop (keep data) | `down` |

- Logs rotate at 10 MB × 5 files per container.
- Customer recovery links (JWTs and `/recover/<token>` URLs) are redacted from application logs.
  Still treat logs as sensitive: they contain case and transaction IDs.
- `down -v` **deletes all volumes** (database, Kafka, Qdrant, certificates). Never use it on staging
  unless you intend to wipe it.
- Back up PostgreSQL regularly, e.g.
  `exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > backup-$(date +%F).dump`
  and store the dump with the same care as the database.

---

## 6. Pre-launch checklist

- [ ] DNS A/AAAA records for both hostnames point at the VM.
- [ ] Firewall: only 22 (restricted), 80, 443 inbound.
- [ ] `.env.staging` created from the template, `chmod 600`, staging-only values, never committed.
- [ ] `config --quiet` passes.
- [ ] 8 migrations applied in order on the empty database.
- [ ] All services `healthy`; `/health/ready` returns 200.
- [ ] First merchant created; webhook secret stored securely; scrollback cleared.
- [ ] Firebase Authorized domains include the staging hostname (if Google sign-in is used).
- [ ] Razorpay in **Test Mode** only; webhook points at `/api/webhooks/razorpay-checkout`.
- [ ] `RETRY_SCHEDULER_ENABLED=false`, `BREVO_EMAIL_ENABLED=false` (default) unless deliberately changed.
