# Phase 8 — staging deployment preparation

## Status

The frontend remains in `frontend` and the API Docker build context is
`backend`. The Docker image now starts Uvicorn on the platform's `PORT`
variable, defaulting to 8000 locally. Compose still overrides the command for
development. The frontend includes a Cloudflare Pages SPA fallback.

No provider resources were created and no deployment or migration was run.
Database pooling is bounded and a read-only preflight checks the database
revision and bucket availability. Live provider connectivity remains unverified.

## Provider settings

Create a Cloudflare Pages project connected to the repository. Select the
intended staging branch, set the root directory to `frontend`, build command
to `npm run build` and output directory to `dist`. Configure
`VITE_API_URL` with the HTTPS API origin, `VITE_WS_URL` with the WSS API
origin, and `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` with
the project’s public browser settings. Changes require a new Pages build.
Use the Pages deployment history to restore a previous successful deployment.

Create a Render Web Service using Docker, select the staging branch, set the
Dockerfile path to `backend/Dockerfile` and Docker build context to
`backend`. Select Free if available. Set the health check path to
`/health/`. Render provides `PORT`. Configure the backend environment
before starting the service. Changes require a service restart or redeploy.
Render Free spins down after inactivity and can take about a minute to wake.
Do not use keep-alive pings. WebSocket connections may reconnect after a
restart. Free instances have ephemeral filesystems and usage limits.

## Backend environment inventory

Set these in Render's environment settings. The values below are placeholders.

| Variable | Classification | Example |
|---|---|---|
| `APP_ENV` | Public configuration | `staging` |
| `DEBUG` | Public configuration | `false` |
| `SEED_DEMO_ACCOUNTS`, `ENABLE_TEST_ROUTES` | Public configuration | `false` |
| `CORS_ORIGINS` | Public configuration | JSON array of Pages HTTPS origin and local development origin |
| `JWT_SECRET` | Backend secret | Generated application signing value |
| `DATABASE_URL` | Backend secret | Supabase PostgreSQL URL using the asyncpg driver |
| `DATABASE_POOL_SIZE`, `DATABASE_MAX_OVERFLOW` | Backend configuration | `3`, `2` |
| `REDIS_URL` | Backend secret | Native Redis connection URL |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` | Public project settings | Project URL and publishable key |
| `STORAGE_BACKEND` | Public configuration | `supabase` |
| `SUPABASE_STORAGE_ENDPOINT`, `SUPABASE_STORAGE_REGION` | Backend configuration | Project S3 endpoint and dashboard region |
| `SUPABASE_STORAGE_ACCESS_KEY`, `SUPABASE_STORAGE_SECRET_KEY` | Backend secrets | S3 key pair from Storage settings |
| `MEDIA_BUCKET` | Backend configuration | Private bucket name |
| `WEBRTC_STUN_URLS`, `WEBRTC_TURN_URL`, `WEBRTC_TURN_USERNAME`, `WEBRTC_TURN_CREDENTIAL` | Backend configuration, credential secret | Optional relay settings |

Supabase direct database connections generally require IPv6. The session
pooler on port 5432 is an alternative for IPv4 networks. Copy the connection
details from the dashboard and use TLS. This deployment preparation has not
verified connectivity or transaction pooler compatibility.
Use `postgresql+asyncpg://` with the dashboard's session pooler host and
TLS settings supported by the asyncpg driver. Prefer session mode for this
long-running container. Transaction mode requires a separately verified
prepared-statement configuration and is outside this preparation.

The SQLAlchemy pool defaults to three connections and two overflow connections
per process. Adjust these values to the database connection budget. Connections
are checked before reuse and disposed on shutdown.

Redis must support the native protocol and Pub/Sub. Existing staging settings
require Redis. The development in-memory fallback is limited to one process
and loses state on restart. A free Redis-compatible provider must be verified
against the application's commands before use.

## Preflight

From `backend`, with the intended staging environment loaded in a trusted
terminal, run `python scripts/deployment_preflight.py`. It checks database
reachability, the recorded Alembic head, required tables and the configured
bucket without changing them. A nonzero exit means the check failed.
Run migrations separately after reviewing the target and backup. Run the
preflight again after migration. The script does not check provider billing,
OAuth redirects, browser connectivity or actual object transfers.

Use `/health/readiness` to check database and Redis availability after startup.
It returns 503 on failure. Use `/health/` for the basic Render health check.

## Manual setup and verification

1. Create a Supabase project. Configure Google in Authentication providers.
   In Google Cloud, use the Supabase Auth callback shown by the dashboard.
   In Supabase Auth, set the Pages site URL and allowlist the exact local and
   staging application redirect URLs.
2. Create a private Storage bucket. Enable S3 access and copy the endpoint,
   region and generated server credentials into Render's environment.
3. Copy the database connection details from the Supabase Connect panel.
   Review the target database and take a backup before applying migrations.
   Run `alembic upgrade head` once from a trusted environment with the staging
   database configuration. Review the current revision first.
4. Configure Render and Pages using the settings above. Confirm the HTTPS
   health endpoint and browser WSS connection, sign in with Google and test
   an encrypted attachment between two staging accounts.
5. If a deployment fails, inspect provider logs with secrets redacted.
   Restore a prior Pages deployment and review backend compatibility before
   rolling back application code. Database rollback requires a separately
   reviewed plan.

The dashboard steps require the project owner's credentials and confirmations.
Check provider usage limits and billing before creating resources.

## Provider references

- [Cloudflare build configuration](https://developers.cloudflare.com/pages/configuration/build-configuration/)
- [Render web services](https://render.com/docs/web-services)
- [Render WebSockets](https://render.com/docs/websocket)
- [Render free services](https://render.com/docs/free)
- [Supabase database connections](https://supabase.com/docs/guides/database/connecting-to-postgres)
- [Supabase S3 authentication](https://supabase.com/docs/guides/storage/s3/authentication)

## Automated checks

Frontend build, lint and 278 tests passed. Backend import, compilation,
165 tests and the migration/model comparison passed. Compose example
configuration passed. Tests used local mocks and did not contact live providers.
The staging browser URL configuration, provider connectivity, billing limits,
OAuth callbacks, TLS connection settings and WebSocket traversal still need
verification before deployment. Security configuration review remains outstanding.
