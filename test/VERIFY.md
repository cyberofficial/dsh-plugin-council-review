# Council Review — independent verification (task-7)

Verifier: teammate `verify`. Scope: cross-cutting tests only — `test/integration.council.test.mjs`,
`test/integration.models.test.mjs`, `test/plugin-load.test.mjs`, `test/client.load.test.mjs`.
Method: **mock models only** — every child activation is a scripted fake; no provider package is
imported, no network call is made, and every store is isolated to a throwaway `$DSH_HOME`.

## Commands and results

```
cd dsh-plugin-council-review
npm test
```

Result on 2026-11-30 (final run): `check:build` PASS (`lib/client.js` up to date, 4 parts);
`node --test` **95 tests, 95 pass, 0 fail, 0 skipped** in **12.4 s** (95 includes the Lead-added real-Cordis mount and room render regressions) (observed range 10–14 s;
limit 120 s).

Per-file counts (`node --test test/<file>`):

| File | Pass | Owner coverage |
| --- | --- | --- |
| test/client.load.test.mjs | 1 | bundle load, slots, tool-row render, room data path |
| test/engine.council.test.mjs | 15 | vote math, council plan, progress |
| test/engine.models.test.mjs | 14 | route helpers / validation / snapshot |
| test/engine.prompts.test.mjs | 17 | prompt content + parsers |
| test/engine.report.test.mjs | 15 | 9-section report |
| test/host.routes.test.mjs | 6 | API route payloads |
| test/host.run.test.mjs | 8 | orchestrator invariants |
| test/host.tool.test.mjs | 8 | tool execute + pre-activation validation |
| test/integration.council.test.mjs | 4 | full runs through `tool.execute` |
| test/integration.models.test.mjs | 1 | model routing through `tool.execute` |
| test/plugin-load.test.mjs | 1 | `apply(ctx)` surface + `/config` settings |

Zero real calls: `grep -rn "import .*@deepseek\|https\?://" test/*.test.mjs` → no provider imports and
no non-localhost URLs. Harnesses stub `ctx.subagents.startActivation`; `fetch` is only replaced by a
fake `Response` producer inside the client test.

## Hard-requirement checklist

Status legend: **PASS** = asserted by the named test and green in the final run.

| # | Requirement | Status | Evidence |
| --- | --- | --- | --- |
| 1 | Approval lock is exactly `approvedWeight*4 > totalWeight*3` | PASS | engine.council `assertLock`/tally cases; integration.council round tallies (`round-1 3/4` false, `round-2 4/4` true) |
| 2 | Exactly 75% is NOT approved | PASS | engine.council "exactly 75% never approves across council sizes"; integration.council asserts `tally.approved === false` at 3 of 4 weight |
| 3 | Security seat: exactly one, weight 2, total weight 4 for 3 seats | PASS | engine.council planCouncil cases; integration.council `council.seats` (one `kind:'security'`, weight 2, sum 4, threshold 0.75) |
| 4 | 3 reviewers / total weight 4: 3 approve fails, 4 passes | PASS | engine.council explicit case; integration.council round-1 3/4 → changes-requested, round-2 4/4 → approved |
| 5 | Failed reviewer keeps denominator weight (missing vote ≠ shrink) | PASS | integration.council "failed reviewer keeps its seat weight": `totalWeight 4`, `missingWeight 1`, `approvedWeight 3`, seat `status:'failed'`; engine.council missing-invalid case |
| 6 | Stale (old revision) and duplicate votes ignored | PASS | engine.council "invalid, stale, duplicate, and unknown-seat votes are ignored but tracked"; host.run tests; integration.council round 2 votes only on `rev-2` (`voteRounds[].revisionId` distinct, round-1 votes not reused) |
| 7 | Odd council size inside min 3 / max 7 (default ceiling 7) | PASS | engine.council size bounds/odd cases; plugin-load `/config` defaults `minSeats 3`, `maxSeats 7`; integration.council planned size 3 is odd |
| 8 | Round limit default 3; round-limit ends with a report | PASS | integration.council "default round limit": `rounds === 3`, `status 'round-limit'`, 3 persisted vote rounds, report matches /round-limit/; plugin-load defaults `maxRounds 3` |
| 9 | Cancellation aborts the run, disposes children, returns a cancelled report | PASS | integration.council "cancellation": `status 'cancelled'`, report matches /cancel/, every started activation `disposed === true` |
| 10 | Default code review is read-only (returns a patch; no file edits) | PASS | integration.council: `codeMode 'patch'`, empty `authorizedPaths`, worker prompt requests a patch, run returns `worker.patch` diff; no `appliedPaths`; `defaults.codeReviewDefault 'patch'` |
| 11 | Models: all 5 roles inherit the calling session's active route | PASS | integration.models inheritance: run record `models.lead/reviewer/security/compiler/worker` = parent route; `models.inherited === true`; every activation `agentOptions` carries it |
| 12 | Models: per-role catalog override changes only that role | PASS | integration.models override: `models.reviewer = other/alt-1 (max)`, other four stay `mock/parent-1`, `models.inherited false` |
| 13 | Models: catalog-present but unauthorized route rejected BEFORE activation | PASS | integration.models: filter reviewer→`mock/reviewer-x` over an allowlist that omits it → rejection naming role+provider+model, `activations.length === 0` |
| 14 | Models: unknown provider/model/effort rejected, message names role+provider+model | PASS | integration.models three negative cases (message matches `/nope/`, `/ghost/`, `/max/` and the role) with zero activations |
| 15 | Parent model change mid-run does not change captured run models | PASS | integration.models: parent route mutated after the first activation; persisted run models and later activations keep the captured route |
| 16 | `apply(ctx)` registers exactly one `council_review` tool + API routes | PASS | plugin-load: one `tools.register`; routes exactly under `/api/plugins/dsh-plugin-council-review` for `/config` (GET+POST), `/runs`, `/progress`; no path params; `requestBody:'buffered'`; `apply` summary `{tool:true, routes:3}` |
| 17 | Tool schema rejects missing proposal/outcome; provider+model pairing enforced | PASS | plugin-load: `required:['proposal','outcome']`, closed object, each role route `required:['provider','model']`, `additionalProperties:false`; integration.models pairing rejections |
| 18 | `lib/client.js` builds from parts and loads via `window.__ModuleLoader__` | PASS | client.load: `build-client --check` exit 0; captured module id; factory requires only `react`/`react-dom`; plugin `inject === ['slots']`; no import/export tokens; parts 00/10/20/90 present |
| 19 | Client registers tool row, header action, settings section + icon | PASS | client.load: `tool.call.toolview` key `council_review` with `inject(sessionId)` + component function; `conversation.session.header.utilities` id `council-review-room-button` with `inject`; `settings.section` id `council-review` order 27; `settings.section.icon`; styles injected through `ctx.effect` and disposed |
| 20 | Tool row renders from a completed tool block and consumes the room API | PASS | client.load: real-React `renderToStaticMarkup` output contains proposal text + "Open Council Room"; jsdom mount effect fetches `<base>/runs?…` from the fake `fetch` and renders the returned run summary (`approved · round 2`) |
| 21 | Client and host agree on the API base | PASS | client.load asserts `plugin.ROUTE_BASE === '/api/plugins/dsh-plugin-council-review'`, matching the host route paths (earlier contract `/plugins/.../api` delta resolved) |
| 22 | Run report has status, revision, models, roster, round-by-round, changes, unresolved findings, recommendation, metadata | PASS | integration.council asserts all section patterns on the returned markdown + `status approved`; engine.report 15 cases |
| 23 | Persisted run record reload gives identical seats/sessions/tally | PASS | integration.council: file record re-read equal; **GET `/runs?runId=`** payload `council`/`seats`/`voteRounds` deep-equal the persisted record |
| 24 | Seat session addresses persisted per round (parent + child id, mode continuable) | PASS | integration.council: 3 seats × 2 round sessions, each `parentSessionId 'session-parent'`, non-empty `childSessionId`, `revisionId` per round, `mode 'continuable'` |
| 25 | Settings defaults + editability; securityWeight bounded [2,3]; lock not configurable | PASS | plugin-load `/config`: defaults `minSeats 3, maxSeats 7, securityWeight 2, maxRounds 3, concurrency 3, defaultMode 'auto', codeReviewDefault 'patch', requireAuthorizedPaths true`; `POST /config` rejects `securityWeight 1` (400), accepts 2 and 3; no threshold/approval key in defaults |
| 26 | Progress polling: strictly increasing seq, `afterSeq` returns only later events | PASS | integration.council: `GET /progress?runId=&afterSeq=0` events monotonic; `afterSeq=<last>` returns only later events |
| 27 | Docs exist with install/usage content | PASS | `README.md` (289 lines), `docs/INSTALL.md` (126), `docs/DETAIL.md` (236), `docs/VOTES.md` (217), `docs/CONTRACTS.md`, `docs/RESEARCH-HOST.md`, `docs/RESEARCH-CLIENT.md`; README + INSTALL mention `council_review`; VOTES covers 75%/security |
| 28 | Suite runs end to end under 120 s with zero real calls | PASS | `npm test` → 102/102 (mock-only, plus the real-Cordis mount and room render regressions); mock-only harnesses, no provider imports |

## Defects found and resolved during verification

1. **`lib/index.js:14` wrong import path** — `'../engine/prompts.js'` resolved outside `lib/`
   (`ERR_MODULE_NOT_FOUND` from `plugin-load`). Reported to host; fixed to `'./engine/prompts.js'`.
2. **`package.json` test script** — `node --test test/` is interpreted as a module path on Node
   v24.22.2 (`Cannot find module '.../test'`). Reported to Lead; fixed to `node --test`.
3. **Compiler prompt evidence** — the orchestrator initially passed compact vote summaries
   (`findingsCount` only) to `buildCompilerPrompt`; the compiler could not preserve evidence or
   minority findings. Host updated the call to pass full reviewer votes; integration.council now
   proves every finding's evidence + seat attribution + the minority (approving) seat's finding are
   present in the compiler prompt.

## Gaps (not overclaimed)

- **No live model or real DSH profile run**: by task design all models are mocked; provider
  adapter/env differences (auth, quotas, real structured output) are out of this suite.
- **No real-browser E2E**: the Council Room visuals (courtroom layout, modal transitions,
  reduced-motion, keyboard list view) are verified structurally (slot registration, tool-row server
  render, jsdom data-path mount), not by pixel/interaction testing. A user-run browser check is the
  remaining confidence step.
- **Route auth fence**: same-origin/browser authentication of `connection.fetch` routes is a DSH
  runtime behavior; the stub context exercises handlers directly, not the fence.
- **Hung-child cancellation**: cancellation is proven with an abort signal mid-round; a provider
  child that ignores abort is outside the mock.
- **Run retention (50)** and live-run cache eviction are not exercised end to end.
