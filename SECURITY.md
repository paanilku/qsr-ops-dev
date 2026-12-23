# Security Policy & Recovery Procedures

## Security Controls

- **First-Time Setup (`/setup`)**: Protected by `SETUP_BOOTSTRAP_SECRET` (timing-safe comparison), PostgreSQL advisory lock (`pg_advisory_xact_lock`), and `system_settings` lock. Repeat setup attempts return HTTP `403`.
- **Passwords**: Minimum 12 characters with uppercase, lowercase, number, and symbol; hashed with `bcryptjs`.
- **4-Digit Staff PINs**: Hashed with `bcryptjs`, bound to an active registered `device_id`, rate-limited with temporary lockouts (`auth_rate_limits`), and explicitly blocked from authorizing remote administrative actions (`requireOwner()`).
- **CSRF & Headers**: Synchronizer CSRF token (`X-CSRF-Token`) on all state-changing requests; Helmet security headers; `httpOnly` + `sameSite=lax` session cookies.
- **Audit Trail**: `entry_audit_log` is protected by PostgreSQL triggers (`003_audit_immutability.sql`) against `UPDATE` and `DELETE`.

## Secure Recovery Process

If an Owner account is locked out or credentials are lost:

1. Connect to the host server with administrative SSH access.
2. Rotate `SESSION_SECRET` in `.env` if session compromise is suspected.
3. Use a verified PostgreSQL administrative session inside the `qsr_ops_dev` / `qsr_ops_prod` container to reset the owner's `password_hash` (generated with `bcryptjs`) or clear `auth_rate_limits`, and record a manual recovery note.
4. Never re-open `/setup` on an initialized production database.

## Milestone 3 Offline & Device Security

- **Pairing Tokens**: Stored as SHA-256 hashes in `device_pairing_tokens`; single-use, time-bounded, rate-limited, and revocable.
- **Offline Identity Limitations**: Plaintext PINs, password hashes, and privileged Owner credentials are NEVER stored in IndexedDB or `localStorage`. Offline submissions rely on the paired device credential and previously selected staff identity, and are revalidated server-side upon sync (unrecognized or revoked identities are marked `ACTION REQUIRED` without discarding data).
- **Device Revocation**: Revoking a device clears `device_token_hash`, blocks future sync (`403 DEVICE_REVOKED`), and preserves pending offline records on the tablet for administrative review.
