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
