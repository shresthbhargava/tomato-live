# Todo — Tomato Live (Phase 3)

## Task 8: Simulator run
**Acceptance criteria:**
- [x] `npm run simulate` (100 riders, 200 orders) prints PASS: 0 double assignments, max load ≤ 2, all delivered
- [x] 300-order run (`ORDERS=300`) also PASS within ~2–3 min
**Verification:** simulator report JSON; p95 ready→assigned latency recorded in README
**Dependencies:** Phase 2 · **Files:** `scripts/simulate.ts` · **Scope:** S

## Task 9: Deployment + CI
**Acceptance criteria:**
- [x] `docker compose up` brings up app + Postgres + Redis; `/health` is ok
- [x] `render.yaml` blueprint and Railway instructions are present
- [x] GitHub Actions runs typecheck + tests with Postgres/Redis service containers
**Verification:** `docker compose up --build` locally, then `curl /health` and `/docs`
**Dependencies:** none · **Files:** `Dockerfile`, `docker-compose.yml`, `render.yaml`, `.github/workflows/ci.yml` · **Scope:** M

## Task 10: README.md
**Acceptance criteria:**
- [x] Setup, env table, test logins (eval hook + admin token), endpoint list, SSE usage, feature status table
- [x] AI usage log section (honest, owner fills in their own part)
**Verification:** follow README from a clean clone: tests pass
**Dependencies:** 8, 9 · **Files:** `README.md` · **Scope:** S

## Task 11: ARCHITECTURE.md
**Acceptance criteria:**
- [x] Diagram, data model, dispatch sequence, trade-offs
- [x] Explicit answers: double-assignment prevention, accept after timeout, location write scaling
**Verification:** each claim maps to code/tests
**Dependencies:** none · **Files:** `ARCHITECTURE.md` · **Scope:** S

## Task 12: Final review + local commit
**Acceptance criteria:**
- [x] Full test suite + `npm run build` green
- [x] No secrets committed (`.env` ignored); `.env.example` only
- [x] `git init` + first commit locally (no push)
**Verification:** `npx vitest run`, `npm run build`, `git status`
**Dependencies:** 8–11 · **Scope:** S

## Checkpoint: Complete
- [x] Tests, build, simulator green · [ ] Docs done · [ ] Human review before push/deploy
