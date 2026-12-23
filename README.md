# QSR Operations

QSR Operations is a modular, multi-organization, multi-location restaurant operations and food safety management platform.

## Architecture

- **Backend**: Node.js 22 LTS + Express (modular monolith)
- **Database**: PostgreSQL 16 (`pg` driver, parameterized queries, versioned SQL migrations)
- **Frontend**: Responsive HTML/CSS/JS with centralized design tokens (`public/css/tokens.css`)
- **Security**: Server-side sessions, `bcryptjs` password and PIN hashing, CSRF protection, Helmet security headers, append-only `entry_audit_log`

## Quick Start (Docker Development)

1. Copy `.env.example` to `.env` and set strong random values for `POSTGRES_PASSWORD`, `SESSION_SECRET`, and `SETUP_BOOTSTRAP_SECRET`.
2. Start the development stack (runs on `127.0.0.1:3011`):
   ```bash
   docker compose up -d --build
   ```
3. Open `http://127.0.0.1:3011/setup` and complete the one-time installation setup using your `SETUP_BOOTSTRAP_SECRET`.

## Local Testing

```bash
npm test
```

## Isolation

QSR Operations (`qsr_ops_dev` / `qsr_ops_prod`) is completely independent from any other projects and uses dedicated PostgreSQL databases, volumes, networks, and ports.

## Milestone 2: Operational Core

- **Content Groups & Versioned Templates (`/content-groups`)**: Reusable organization-level template groups with `draft`, `published`, and `archived` states. Published template versions are immutable; editing requires creating a new version.
- **Module Registry & Activation (`/settings/modules`)**: Location-level module activation via `store_modules` (`haccp_logs` and `inspector_pdf` enabled by default). Disabled modules reject new operational submissions on the server while preserving historical records.
- **HACCP Temperature Logging (`/haccp`, `/kitchen/temperatures`)**: Supports `COOKING`, `HOT_HOLDING`, `COLD_HOLDING`, `REFRIGERATION`, `FREEZER`, `SANITIZER`, and `EQUIPMENT` checks in `C` or `F`, stored with canonical Celsius values and configurable `MINIMUM`, `MAXIMUM`, `RANGE`, and `TARGET` thresholds.
- **Corrective Actions (`/corrective-actions`)**: Mandatory for any `OUT_OF_RANGE` reading; saved atomically with the log entry and tracked through `OPEN`, `IN_PROGRESS`, `RESOLVED`, and `CLOSED` with append-only `corrective_action_history`.
- **Owner-Only Amendments & Voids**: Enforced via `requireOwner()` (PIN-only sessions rejected) with mandatory reasons, `log_entry_revisions` history, and append-only `entry_audit_log` events.
- **Migrations**: Run `npm run migrate` (or restart the `app` service) to apply `004_milestone2_operational_core.sql` non-destructively.
- **Tests**: Run `npm test` (with `DATABASE_URL` set to also execute `tests/integration/postgresLive.test.js`).

## Milestone 3: Android Tablets & Offline-First Operations

- **Device Management (`/settings/devices`)**: Register `shared` or `personal` devices, generate single-use expiring pairing URLs/manual codes, view `device_activity_history`, reassign locations, and revoke devices.
- **Secure Pairing (`/pair`, `POST /api/devices/pair`)**: Single-use SHA-256 hashed pairing tokens and manual codes (`XXXX-XXXX`); issues a device credential on confirmation without embedding permanent secrets in QR codes.
- **Shared Device Mode (`/kitchen`)**: Location-bound tablet where each employee identifies themselves via 4-digit PIN (`POST /api/devices/shared/pin-auth`) with explicit **Switch Staff** support.
- **PWA & Offline Queue (`public/manifest.json`, `public/service-worker.js`, `public/offline-sync.js`)**: Installable on Android Chrome; caches static shell assets only; queues HACCP readings + mandatory corrective actions in IndexedDB (`qsr_ops_offline`) with `crypto.randomUUID()` operation IDs; syncs idempotently via `POST /api/sync/operations` with exponential backoff.
- **Android Hardware Testing Checklist**:
  1. Open `/kitchen` in Android Chrome and install as PWA (`Add to Home screen`).
  2. Pair tablet via `/pair` QR URL or manual code.
  3. Identify staff via 4-digit PIN on `/kitchen`.
  4. Disconnect Wi-Fi, submit PASS and OUT_OF_RANGE (with corrective action) readings, and confirm `SAVED ON DEVICE — PENDING SYNC`.
  5. Restart Chrome and confirm pending items persist in `/kitchen/queue`.
  6. Reconnect Wi-Fi and verify automatic sync without duplicates.
  7. Revoke device in `/settings/devices` and confirm sync is blocked (`ACTION REQUIRED`).
