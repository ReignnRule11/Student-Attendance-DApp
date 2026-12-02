# Backend Architecture Consolidation Plan

**Status:** Proposed — documentation only  
**Baseline revision:** `5029222e8a3dcd0b807c9c819d8b39ffdc7e0727` (`main`, 2026-12-02)  
**Scope:** Backend architecture, API compatibility, persistence, authentication, blockchain indexing, and deployment provenance.

## 1. Purpose

This document records the current backend architecture, identifies the incompatibilities that prevent either backend implementation from being substituted for the other without a migration, and defines a safe consolidation sequence.

It is an architecture decision and implementation plan, not evidence that the proposed target has been deployed. This change does not modify application code, runtime configuration, database state, Railway/Vercel settings, smart contracts, or secrets.

## 2. Executive decision

### Interim production compatibility baseline

Retain the **TypeScript/Hono API** as the compatibility baseline while the consolidation is designed and verified.

Reasons:

- The Next.js client in `apps/web/src/lib/api/client.ts` calls the Hono-style `/api/*` endpoints.
- The client expects a bearer token returned by wallet authentication and sends it in the `Authorization` header.
- The deployed Railway health endpoint was observed during the backend audit to expose Sepolia chain metadata consistent with the Hono service. Protected `/api/*` requests returned HTTP 401 when called without credentials; that response confirms authentication is required, not that the routes are broken.
- The Python/FastAPI implementation exposes a different route and authentication contract. It is not a drop-in replacement for the currently integrated client.

This is a compatibility decision only. It is not a conclusion that the current Hono persistence or deployment arrangement is already production-safe.

### Proposed long-term direction

Evaluate a single authoritative API and PostgreSQL-backed persistence architecture. The Hono implementation should remain the serving API unless a separately reviewed migration establishes that the Python implementation provides a materially better target and includes a complete frontend/API compatibility plan.

Do not operate two independent writable sources of truth for roster, sessions, attendance reports, or indexer checkpoints.

## 3. Current-state inventory

### 3.1 TypeScript/Hono implementation

Primary files:

- `apps/api/src/index.ts`
- `apps/api/src/app.ts`
- `apps/api/src/auth.ts`
- `apps/api/src/db.ts`
- `apps/api/src/indexer.ts`
- `apps/api/src/rate-limit.ts`
- `apps/web/src/lib/api/client.ts`

Observed responsibilities:

- Hono HTTP API and server startup.
- Wallet nonce/signature authentication and bearer-token authorization.
- Roster management and session/attendance reporting endpoints.
- SQLite-backed API state.
- Sepolia contract event synchronization, including session and attendance events.
- Periodic indexer execution when enabled.

Frontend contract currently includes:

| Method | Path | Client expectation |
|---|---|---|
| POST | `/api/auth/nonce` | Returns nonce, sign-in message and expiry |
| POST | `/api/auth/verify` | Returns bearer token, address, role and expiry |
| GET | `/api/roster` | Returns roster students |
| PUT | `/api/roster/:walletAddress` | Creates or updates a student profile |
| GET | `/api/sessions` | Returns indexed session summaries |
| GET | `/api/sessions/:sessionId/attendance` | Returns attendance report rows |
| GET | `/api/sessions/:sessionId/export.csv` | Downloads a CSV report |
| POST | `/api/sync` | Triggers authenticated backend synchronization |

The client stores the returned bearer token in browser `sessionStorage` and sends it as an Authorization header. Any authentication redesign must account for this existing behavior and its XSS exposure.

The SQLite database path defaults to `/data/attendance.db`. The API uses SQLite and WAL mode. The repository configuration alone does not prove that the deployed Railway service has a persistent volume attached.

### 3.2 Python/FastAPI implementation

Primary files:

- `apps/api/app/main.py`
- `apps/api/app/settings.py`
- `apps/api/app/database.py`
- `apps/api/app/auth.py`
- `apps/api/app/organizations.py`
- `apps/api/app/attendance_sessions.py`
- `apps/api/migrations/`

Observed responsibilities and design:

- FastAPI application with health and database-readiness endpoints.
- PostgreSQL-oriented persistence and migrations.
- Wallet authentication using an HTTP-only cookie/CSRF-oriented design.
- Organization membership and role-based workspace authorization.
- Organization and attendance-session routes.

The route names, request/response shapes, and session transport differ from the frontend's current Hono client contract. The Python implementation therefore requires an explicit adapter or coordinated frontend migration before it can replace Hono.

The presence of migrations and PostgreSQL code does not establish that production PostgreSQL is provisioned, migrated, populated, or used by the live Railway service.

### 3.3 Smart contract and chain

The documented live integration target is:

| Property | Value |
|---|---|
| Network | Ethereum Sepolia |
| Chain ID | `11155111` |
| Contract | `0x66d5E20AFEA78C97BefC47FaCd462D93b888C703` |

The Hono indexer is the current repository implementation responsible for synchronizing contract events into API-readable data. The contract remains the on-chain authority for attendance state. Backend database rows are an indexed/reporting representation and must be recoverable from chain history where the event model permits.

The repository's Phase 16 live runtime acceptance document records the two-wallet acceptance procedure as **NOT RUN** until observed evidence is filled in. CI or a health response must not be described as proof that the complete two-wallet attendance journey passed.

## 4. Confirmed incompatibilities and risks

| Area | Evidence | Impact | Required treatment |
|---|---|---|---|
| API route contract | Hono client uses `/api/*`; FastAPI routers expose a different route structure | Python cannot replace Hono without client changes or an adapter | Freeze and document canonical API contract first |
| Authentication transport | Hono client stores and sends bearer token; FastAPI uses cookie/CSRF-oriented flow | Login and protected calls will not interoperate as-is | Select one session model and specify migration |
| Persistence | Hono uses SQLite at `/data/attendance.db`; Python uses PostgreSQL migrations | Data ownership and migration path are unresolved | Define authoritative store, mapping, backfill and rollback |
| Deployment image | `apps/api/Dockerfile` contains a Node stage followed by a Python stage | Docker's default final stage is Python; runtime depends on build target/overrides | Make deployment target explicit and verify actual provider settings |
| Runtime provenance | Audit observed Railway health metadata consistent with Hono while committed Dockerfile defaults to its final Python stage | Public repository alone cannot explain the deployed build path | Inspect Railway build/start settings before any deployment change |
| SQLite durability | Repository defaults to `/data/attendance.db`; no persistent volume is declared in the checked repository configuration | Without an attached persistent volume, instance replacement/redeploy can lose local state | Verify volume attachment and perform restore/redeploy test |
| Indexer recovery | Hono performs event synchronization; production checkpoint/start-block and reorg recovery need explicit verification | Missed history or reorganized blocks can make reports incomplete or inconsistent | Design replay, confirmations, idempotency and reorg handling |
| Authorization freshness | Hono token includes a role claim; request-time role refresh/revocation behavior requires verification | Role changes may not take effect until token expiry if claims are trusted unchanged | Define revocation and role-refresh semantics |
| Rate limiting | Hono limiter is process-local | Limits are not shared across instances and reset on restart | Select shared/distributed rate-limit storage or edge protection |
| CI coverage | Existing workflow coverage differs between Python and TypeScript backend paths; API dependency audit step has previously failed | Green CI may not represent the live backend's full quality gate | Make selected backend checks required and diagnose audit failure |

### Deployment clarification

The Dockerfile's final stage is `python:3.12-slim`, so a default Docker build selects the Python stage. The first stage contains the Node/Hono runtime. This is a repository-level fact.

The live Railway endpoint was observed to behave consistently with the Hono service. This does **not** prove which Docker target, start command, cached image, or provider override Railway used. Do not change the Dockerfile or redeploy until the actual Railway configuration and current running image are inspected.

## 5. Target logical architecture

The target is one public API and one authoritative persistence layer, with blockchain synchronization treated as a separately observable workload.

```text
Next.js PWA
    |
    | canonical HTTPS API contract
    v
Single authoritative API
    |-- wallet authentication
    |-- organization / role authorization
    |-- roster and session operations
    |-- attendance reports and exports
    |-- audit logging
    |
    +------ PostgreSQL (authoritative off-chain application state)
    |
    +------ blockchain sync worker
                |-- Sepolia event ingestion
                |-- confirmation/finality policy
                |-- idempotent event processing
                |-- durable checkpoints
                |-- reorganization recovery
                |
                +------ StudentAttendance contract
```

The contract remains authoritative for on-chain attendance facts. PostgreSQL stores application metadata, access-control state, audit history, and derived/indexed chain data. Derived data must be reproducible or reconcilable against the chain.

The diagram describes a target, not the current deployed topology.

## 6. Architecture decisions to resolve

These decisions must be recorded before code migration:

1. **API framework:** Keep Hono as the interim serving API. Decide whether it remains the long-term API or whether FastAPI is selected only after a compatibility proof.
2. **Canonical API:** Define versioning, paths, schemas, error envelope, pagination, CSV behavior, authentication and authorization semantics.
3. **Authentication:** Select either a bearer-token model or a cookie-based model. Specify nonce lifecycle, token/session TTL, revocation, role refresh, CSRF/CORS implications and frontend storage changes.
4. **Authorization:** Resolve current organization membership and role permissions for every protected request. Define how on-chain instructor/admin revocation affects off-chain access.
5. **Database:** Evaluate PostgreSQL as the target source of truth. Define tables, constraints, tenant isolation, migration/backfill, reconciliation and rollback. Do not assume the current production data can be discarded.
6. **Indexer ownership:** Decide whether the worker is a separate process or an explicitly isolated API process. Only one logical worker may own a given checkpoint stream at a time.
7. **Chain consistency:** Specify confirmation depth, event identity, duplicate handling, block-hash tracking, reorg rollback/replay, start-block selection and historical backfill.
8. **Deployment:** Separate API and worker build/runtime definitions. Provider build target, start command, health/readiness probes, volumes and environment variables must match committed configuration.
9. **Observability:** Define structured logs, request IDs, sync lag, last successful indexed block, failed event count, database readiness and alert thresholds.
10. **CI/CD:** Require tests, type checks, migration checks and dependency audits for the chosen backend. Document any accepted exceptions.

## 7. Phased implementation plan

### Phase 1A — Contract and ownership documentation

- Inventory every frontend API call and server route.
- Publish canonical request/response and error schemas.
- Map Hono and FastAPI capabilities route by route.
- Mark each capability as implemented, partial, absent, or unverified.
- Identify the authoritative owner of each data entity and operation.

**Exit gate:** No undocumented frontend-facing API dependency; route parity gaps are explicit.

### Phase 1B — Deployment provenance and durability verification

- Inspect Railway service build method, Docker target, start command and current deployment revision.
- Verify whether `/data` is backed by a persistent volume.
- Verify database path, backups, restore procedure and redeploy persistence.
- Inspect production environment variable names without exposing secret values.
- Reconcile live runtime with committed deployment configuration.

**Exit gate:** Runtime and persistence topology are documented from provider evidence, not inferred from repository files.

### Phase 1C — Data and authentication migration design

- Map SQLite tables and records to the proposed PostgreSQL schema.
- Map existing Python migrations and identify gaps.
- Define idempotent backfill, row-count/checksum validation, cutover, rollback and retention.
- Define one auth/session contract and a safe transition for existing users.
- Define tenant isolation and role revocation acceptance tests.

**Exit gate:** Migration can be tested against a disposable copy and rolled back without data loss.

### Phase 1D — Indexer reliability design

- Identify deployed contract deployment block and verify it from trusted chain evidence.
- Define the canonical event identity and unique constraints.
- Define durable checkpoint and block-hash storage.
- Define confirmation/finality and reorg replay policy.
- Define backfill and recovery procedures and operational metrics.

**Exit gate:** Deterministic replay and reorg tests demonstrate that derived attendance data converges to chain state.

### Phase 1E — Compatibility and production acceptance

- Add contract tests for every frontend-used endpoint.
- Add wallet login and expired/revoked-session tests.
- Add tenant-isolation and authorization tests.
- Add persistence-across-restart and backup/restore tests.
- Add indexer replay, duplicate-event and reorg tests.
- Run the documented live Sepolia two-wallet acceptance procedure.
- Require successful checks before deployment.

**Exit gate:** Evidence-backed acceptance report is complete; no CI-only claim substitutes for live wallet acceptance.

## 8. Non-negotiable safety constraints

Until the relevant migration PRs have passed review and acceptance:

- Do not delete either backend implementation.
- Do not change the live API URL or frontend API contract.
- Do not switch Railway's Docker target or start command.
- Do not replace, reset, or migrate production database state.
- Do not remove or recreate volumes.
- Do not rotate production authentication secrets without a coordinated session plan.
- Do not redeploy the API or worker as part of documentation work.
- Do not redeploy or modify the Sepolia smart contract.
- Do not claim the full live attendance flow passed without recorded two-wallet evidence.

## 9. Evidence and source map

Repository sources inspected for this plan:

- Frontend API contract: `apps/web/src/lib/api/client.ts`
- Hono startup and indexer scheduling: `apps/api/src/index.ts`
- Hono routes/auth/database/indexer: `apps/api/src/app.ts`, `apps/api/src/auth.ts`, `apps/api/src/db.ts`, `apps/api/src/indexer.ts`
- Python API entrypoint: `apps/api/app/main.py`
- Python auth, organization and session routers: `apps/api/app/auth.py`, `apps/api/app/organizations.py`, `apps/api/app/attendance_sessions.py`
- Docker stages: `apps/api/Dockerfile`
- Live acceptance procedure and status: `docs/PHASE-16-LIVE-RUNTIME-ACCEPTANCE.md`
- Deployment documentation: `docs/DEPLOYMENT.md`, `docs/RENDER-DEPLOYMENT.md`

Live observations from the read-only audit:

- Railway health endpoint returned Sepolia chain metadata and the documented contract address.
- Unauthenticated requests to protected `/api/*` endpoints returned HTTP 401.
- `/docs`, `/openapi.json`, and `/redoc` returned HTTP 404 on the observed Railway service.
- These observations are point-in-time checks and do not reveal provider configuration, database volume attachment, secrets, or authenticated business-flow correctness.

## 10. Change and verification record

This document-only change is intended to have no runtime effect.

- Application code changed: **No**
- API behavior changed: **No**
- Database schema/data changed: **No**
- Railway/Vercel settings changed: **No**
- Secrets changed: **No**
- Smart contract changed: **No**
- Live wallet acceptance performed by this documentation change: **No**

The next implementation PR must be separately scoped, reviewed, tested, and accepted. Documentation approval does not authorize a production migration.
