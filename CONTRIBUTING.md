# Contributing & Module Development Contract

All contributors and future modules MUST adhere to these mandatory engineering, security, and design rules.

## Mandatory Module Rules

Every module MUST:

1. **Reuse `public/css/tokens.css`** — Do not hardcode colors, fonts, spacing, or radii.
2. **Reuse shared UI components** (`public/css/components.css`, `public/css/layout.css`, `public/js/app.js`).
3. **Use centralized authentication** (`src/middleware/auth.js`: `loadAuthContext`, `requireAuth`, `authPin()`).
4. **Use centralized authorization** (`requireOwner()`, `requireRole()`, `requireOrgAccess()`, `requireLocationAccess()`).
5. **Enforce organization isolation** on every database query and API endpoint via `organization_id`.
6. **Enforce location permissions** on every location-scoped query and endpoint via `location_id`.
7. **Use approved SQL migrations** in `src/migrations/` — never alter schema ad-hoc.
8. **Use centralized audit services** (`src/services/auditService.js`: `recordAuditEvent()`, `submitLogEntrySafe()`, `entry_audit_log`).
9. **Use the shared offline synchronization framework** (`public/offline-sync.js` and `sync_operations` idempotency).
10. **Include automated unit, integration, and security tests** under `tests/`.
11. **Avoid hardcoded organizations** — zero default organizations.
12. **Avoid hardcoded locations** — zero default locations.
13. **Avoid hardcoded users** — zero default owners or staff.
14. **Avoid hard deletion of finalized records** — use owner-only void/amend workflows with mandatory reasons.
15. **Preserve existing functionality** and passing tests.
16. **Avoid modifying or accessing TrueLedger** (code, databases, containers, volumes, networks, or credentials).

## Centralized Services & Middleware

Do not duplicate these implementations across modules:

- `authPin()` — `src/middleware/auth.js`
- `requireOwner()` — `src/middleware/auth.js`
- `entry_audit_log` / `recordAuditEvent()` — `src/services/auditService.js`
- `submitLogEntrySafe()` — `src/services/auditService.js`

## Mandatory Design System Rules

- **Palette**: Background `#F8FAFC`, Cards `#FFFFFF`, Borders `#E2E8F0`, Primary Text `#0F172A`, Secondary Text `#475569`, Accent `#DC2626`.
- **Typography**: `Inter` for UI/headings; `JetBrains Mono` with `tabular-nums` for temperatures, timestamps, PINs, IDs, and counts.
- **Sizing**: Minimum `16px` body text; minimum `44px x 44px` touch targets (`56px` on kitchen tablets).
- **Geometry**: `8px` radius on buttons/inputs, `12px–16px` on cards/modals, subtle shadows only.

## Milestone 2 Operational Core Contracts

- **Module Enforcement**: All module-specific submission routes MUST use `requireModuleEnabled(moduleKey)` from `src/services/moduleService.js`.
- **Template Immutability**: Never mutate a published `template_versions` row; create a new version via `createNewTemplateVersion()`.
- **Owner Amendments & Voids**: Never hard-delete `log_entries` or `corrective_actions`. Use `amendLogEntry()` and `voidLogEntry()` in `src/services/haccpService.js` guarded by `requireOwner()`.
- **Strict CSP**: Never use inline `onclick=` attributes; use delegated event listeners in external `/public/js/*.js` files.

## Milestone 3 Offline & Device Contracts

- **Idempotency**: Every offline operation MUST use `crypto.randomUUID()` as `operationId` and synchronize through `POST /api/sync/operations` backed by `sync_operations` and `log_entries.sync_operation_id`.
- **No Sensitive Caching**: `public/service-worker.js` MUST NOT cache `/api/*` responses or delete IndexedDB data during cache updates.
