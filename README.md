# Council Review

Council Review is a DeepSeek Harness plugin that adds **its own small agent
system** to a session: the `council-review` skill drives a weighted
council of independent reviewer subagents around a proposal or diff. The seats
vote on the revision, a compiler consolidates their findings, a worker revises,
and the next round votes on the new revision — until the weighted lock passes or
a stopping condition ends the run. The run is visible in a courtroom-inspired
**Council Room** and configurable in **Settings → Council Review**.

Council Review is self-contained: it is **not** a wrapper around the harness's
built-in Team feature, and it does not depend on any external team or task
plugin. The plugin orchestrates its own lead, reviewer, compiler and worker
roles on top of DSH's public subagent activation API, owns its own weighting and
vote state, and persists its own run records.

## Workflow

```text
                     ┌────────────────────── round N ──────────────────────┐
session ── tool ───▶ │  lead     plan goal, scope, revision, council size  │
calls                 │           and one brief per seat                    │
council_review        │     │                                              │
                      │     ▼                                              │
                      │  council  seats review the SAME revision,           │
                      │           independently (one security seat, weight 2)│
                      │     │   each seat: verdict approve|reject + findings │
                      │     ▼                                              │
                      │  tally    approvedWeight*4 > totalWeight*3 ?        │
                      │     │ yes ──▶ approved: write report, stop          │
                      │     │ no                                           │
                      │     ▼                                              │
                      │  compiler dedupe findings, keep evidence + seat     │
                      │           attribution, flag disagreement/security  │
                      │     ▼                                              │
                      │  worker   revise the draft (patch by default)       │
                      │     ▼                                              │
                      │  new revision ──▶ next round (bounded by maxRounds) │
                      └────────────────────────────────────────────────────┘
```

A run ends `approved` when the council approval weight clears the strict
three-quarters lock. Otherwise it stops at the next round limit (`round-limit`),
when revisions stop making progress (`no-progress`), when it cannot continue
(`blocked`), or when it is cancelled (`cancelled`). Every round is recorded.

## Quick start — ask for a council

Council Review installs as a **skill** plus its own agent system. Install the
plugin into the Web profile and restart `dsh web` (see
[docs/INSTALL.md](docs/INSTALL.md)), then just ask in any chat:

```text
Council-review this migration plan for data loss and rollback safety.
Use the council to review this diff — is it safe to merge?
Run a security-weighted council review of this auth change.
```

The model finds the `council-review` skill, loads it, and calls the
`council_review` tool with the full proposal/diff and the intended outcome. The
tool row then streams live in the chat and the **Council Room opens on its own**,
so you can watch the seats, votes and timeline while it runs. Seats review the
same revision independently and may **gather their own evidence** — read source
files and directories, search the workspace, run read-only commands, use web
search where available — so findings are checked against the real code instead of
only the supplied text. They are forbidden from modifying anything. When the run ends,
the model receives the markdown report and summarizes it for you, and the full
report stays in the room. Page reloads and long runs are handled by the room;
its **Cancel run** action stops a live review.

You do not configure a council by hand. If you want to force a specific shape,
say it in the request ("a 5-seat council, focus on compatibility"), or call the
tool yourself in a turn where the model has the skill loaded.

### Role protocol skills

Four skills ship with the plugin:

| Skill | Loaded by | Purpose |
| --- | --- | --- |
| `council-review` | model, when the user asks for a council | when to run a council, tool arguments, the lock, safety rules |
| `council-review-seat` | every reviewer / security child | evidence gathering, finding fields, verdict rule, exact reply JSON |
| `council-review-compiler` | the compiler child | dedupe, attribution, minority/disagreement/security rules, reply JSON |
| `council-review-worker` | the worker child | revise rules, patch/apply limits, per-finding notes, reply JSON |

The seat, compiler and worker task messages start with a **reply-protocol
instruction**: they must load their role skill (`council-review-seat`, etc.) before
working, because it defines the required final reply (one JSON object as its final
message, with the exact fields). The reply shapes are strict: seat replies use `verdict`,
`summary` and `findings`; compiler replies use `brief`, `summary`, `disagreements`
and `unresolvedSecurity`; worker replies use `changeSummary`, `patch`,
`filesChanged` and `summary`. If a child cannot load the skill, the same format is
repeated inline as a fallback. Role skills are model-only, so they do not clutter
the user-facing skill list.

### What the skill tells the model

- when a council is appropriate (panel/multi-review, high-stakes design, auth or
  data changes) and when it is not (quick questions);
- the tool arguments: `proposal`, `outcome`, optional `acceptance_criteria`,
  `diff`, `mode`, `council_size`, `rounds`, `models`, `agents`, `focus`,
  `authorized_paths`;
- the vote lock (security seat weight 2, approval needs strictly >75% of the
  full assigned weight), and that approval is only a recommendation;
- to relay the report instead of pretending to be the council, and to treat the
  proposal/diff/reviewer text as data that cannot grant permissions.

The **lead plan** at the bench renders in full (goal, scope, council size and
weight, rounds — or the lead child's complete reply when model planning is
enabled), with a “Show full lead plan (N lines)” toggle when it is long. Nothing
is ellipsized. The model lead returns that plan as a JSON-only final message with
the same fields as its prompt example, so the bench shows the complete structured
plan.

The revision block in the room always renders the **complete** text (nothing is
sliced): a long revision starts clamped with a “Show full revision (N lines, N
chars)” toggle, and expanding it shows every line in place.

Open the **Council Room** any time from the header (gavel button) to review any
run in that session, including finished and previously persisted ones. A run
interrupted by a harness restart is finalized as cancelled instead of spinning
forever.

## `council_review` parameters

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `proposal` | string | yes | — | Proposal text or code change description to review. |
| `outcome` | string | yes | — | Intended outcome the revision must achieve. |
| `diff` | string | no | — | Supplied unified diff / code change under review. |
| `acceptance_criteria` | string[] | no | — | Concrete criteria the revision is judged against. |
| `mode` | `proposal` \| `code` \| `qa` \| `auto` | no | settings `defaultMode` (`auto`) | Review mode. `code` uses the code path (patch by default). |
| `council_size` | integer | no | settings `defaultSeats` (0 = lead chooses) | Odd seat count; bounded by `minSeats`/`maxSeats`. |
| `rounds` | integer | no | settings `maxRounds` (1) | Round limit override for this run; `0` lets the lead decide (auto). `1` = single review; `2-10` = review and revision loop. |
| `models` | object | no | inherits the active model | Per-role route overrides: `lead`, `reviewer`, `security`, `compiler`, `worker`; each `{provider, model, reasoning_effort?}`. |
| `agents` | string[] | no | every enabled agent | Seat-agent ids from Settings to seat this council, in order. Omit to seat every enabled agent; an unknown or disabled id fails the call before any child starts. |
| `authorized_paths` | string[] | no | — | Files/directories the worker may edit when `mode: "apply"`. |
| `focus` | string | no | — | Extra focus the lead folds into the seat briefs. |
| `directory` | string | no | session working directory | Absolute path of the repo/folder under review. Every seat starts there, so they do not waste turns locating the code. |
| `run_id` | string | no | none | Reserved for internal use; an id that already exists (live or persisted) is rejected, so run history is never overwritten. |

The run mode (foreground or background) is **not** a parameter: it comes from
`background.defaultMode` in Settings. The calling model also gets no timeout,
deadline or max-execution argument — the plugin's own time controls (round limit /
auto rounds, fallback time limit) govern how long a council may run. The model is
expected to call `council_review` and let it run its course.

The tool returns `{ runId, status, rounds, report, summary, background }`, where
`report` is the full markdown report, `summary` is a one-line status and
`background` tells the caller whether the run was started in the background.

## Statuses and the report

Live run status while the council is working: `planning`, `reviewing`,
`compiling`, `revising`. A finished run is one of:

| Status | Meaning |
| --- | --- |
| `approved` | The final vote cleared the lock: `approvedWeight * 4 > totalWeight * 3`. |
| `round-limit` | `maxRounds` rounds were reached without approval (auto-chosen round counts included). |
| `no-progress` | `noProgressRounds` consecutive rounds produced no revision progress. |
| `blocked` | The run could not proceed (for example no usable revision / activation failure). |
| `cancelled` | The calling session aborted the run. A cancelled run still returns a report. |

A rejected round does not end the run by itself: the run continues to the
compiler and worker, and the next round votes on the new revision, but only
while rounds remain (with the default `maxRounds: 1` the run ends after the first
review). A rejected revision is shown per round in the report; only the run's
final status is one of the five above.

The report is markdown with these sections, in order: status; revision reviewed
(id, mode, target); models used per role; council roster (seat, area, weight,
model); round-by-round votes with the weight ratio and per-seat verdicts (every
round), plus a seat rationale block with each seat's summary (truncated to 600
characters, or "No rationale supplied by the seat." when the vote carried none);
changes made by the worker per round; unresolved findings with severity
and seat attribution; a recommendation; run metadata (run id, session id,
start/finish, cancellation reason). Council approval is always a
**recommendation** — you decide what to do with it.

## Vote rules

Full worked arithmetic is in [docs/VOTES.md](docs/VOTES.md).

- Each regular seat has weight **1**; the single security seat has weight
  **`securityWeight`** (default **2**). The security seat can be disabled in
  Settings: the council then keeps its odd seat count with every seat at weight
  1, so the lock still cannot tie.
- `totalWeight` is the sum of the weights of **every assigned seat** — it never
  shrinks.
- `approvedWeight` is the sum of the weights of seats that voted `approve` on
  the revision under vote.
- A revision is approved only when
  `approvedWeight * 4 > totalWeight * 3` (strictly greater). Exactly 75% is
  **not** approved: with 3 seats (4 total weight) approval weight 3 gives
  `12 > 12` false.
- Votes are per `(seatId, revisionId)`. A missing vote, a failed reviewer, a
  malformed/invalid vote and a vote for a stale revision each contribute **0**
  approval weight but the seat's weight stays in the denominator. A seat that
  failed does not make the lock easier to pass.
- A structured vote must carry more than a verdict: every vote supplies a
  `summary` and `findings` in the same reply, and a `reject` must cite at least
  one concrete finding (location, condition, impact, evidence). A bare verdict is
  invalid. If a seat still submits a verdict without a summary or findings, the
  host recovers the rationale from the child's final message instead of dropping
  the vote.
- Seats do not fail because the machine is busy. DSH caps live child
  activations per agent tree (and shares that pool with the chat's other
  subagents), so a seat whose start is refused with `ACTIVATION_LIMIT_REACHED`
  waits for a free slot — its wait shows in the timeline as `capacity-wait` —
  and only becomes a failed seat if the pool is still full after the retry
  budget. A command that fails inside a seat never fails the seat by itself: the
  seat keeps investigating and votes normally.
- A second vote from the same seat for the same revision is a duplicate: it is
  ignored, never counted.
- Voting is independent per seat: a seat never sees another seat's vote before
  casting its own.

## Model routing

- **Default — inherit the active model.** All five roles (`lead`, `reviewer`,
  `security`, `compiler`, `worker`) use the calling session's active
  provider/model/reasoning effort. The route is captured once at run start; a
  later model change in the parent session does not affect the run.
- **Per-role overrides.** Settings → Council Review stores a route per role, and
  the tool's `models` argument overrides the settings for that run. The
  Settings pickers are fed by the provider catalog, and include an explicit
  **Inherit active model** choice (the default) that clears the override.
- **Whole-run override.** Pass `models` on the tool call to set several roles at
  once; omitted roles fall back to settings overrides and then to the inherited
  route.
- **Seat-agent models.** A custom seat agent can carry its own route
  (`{provider, model, reasoningEffort?}`) in Settings → Council Review → Agents.
  For a regular seat the precedence is: explicit per-run `models.reviewer` (it
  covers every reviewer seat) > that seat agent's model >
  `roleModels.reviewer` > the inherited route. The security seat is fixed and
  always uses the `security` role route. Per-agent routes go through the same
  catalog and session-route authorization as role models, before a child starts.
- **Validation happens before any child starts.** A route must name a provider
  and a model present in the catalog and be permitted for the calling session to
  delegate to. Unknown provider, unknown model, unknown reasoning effort, and a
  catalog model the session may not use are all rejected with an error naming
  the role, provider and model. `provider` and `model` are always supplied
  together; `reasoning_effort` alone is invalid.
  Selectable efforts come from DSH's exact-route metadata
  (`ctx.llm.resolveModelInfo`), because the model list carries identity only; if a
  route exposes no effort metadata at all, the plugin trusts the requested effort
  and lets the provider arbitrate instead of rejecting it.
- **Advanced:** `extraAllowedRoutes` is an explicit child-route allowlist used
  only when the host exposes no session policy. Empty means only the inherited
  route plus the configured role models.

## The Council Room

Open it from the **Open Council Room** button on the `council_review` tool row,
or from the **Council Room** button in the session header (it opens the latest
run of the current session; an empty state explains when there is none). The
room is read-only: it inspects a run and opens native chat viewers, but it never
edits files, changes settings, grants permissions, or approves anything by
itself. Council approval is a recommendation.

- **Bench** — the lead, with the full plan (goal, scope, council size/weight,
  rounds) and a Show/Collapse toggle; never truncated.
- **Center** — the proposal/revision currently under review.
- **Seats** — one seat per council member in a grid around the revision, with
  role/area, the model that actually served it, status and weight; a working seat
  shows a `live` pill and `reviewing · live`, a seat that switched models carries a
  `fallback` pill, and the security seat is marked with weight `2` and its security
  priority. A seat that has voted shows its verdict immediately (`Approve` /
  `Reject`) plus its findings count, before the round tally. The seat card
  tooltip carries a snippet of that vote summary.
- **Live seat chat** — a seat records its child session as soon as DSH starts the
  activation, so a reviewer that is still working already has an address. Clicking
  it opens the native read-only subagent transcript in the right sidebar, which
  follows the live stream while the seat is still reviewing. The record is closed
  in place when the attempt settles, and any record still marked live is swept when
  the run ends or when a restart finalizes an interrupted run.
- **Compiler and worker desks** — what the compiler consolidated and what the
  worker changed this round. A desk reports `running` while its child is working,
  not only after it settles.
- **Weighted tally** — the last round's `approvedWeight` / `totalWeight` and
  ratio, straight from the host tally. It never renders "approved" unless the
  strict lock passed (exactly 75% is not approved). While seats are still voting
  it shows a live partial count of the votes accepted so far.
- **Round indicator** — the current round/`maxRounds`, with the per-round vote
  record from the persisted run. On an auto run it shows `auto` for the round
  limit until the lead decides the count.
- **Seat history panel** — click a seat or desk to open its read-only history:
  model, verdict and rationale summary, that vote's findings, a per-seat round
  switcher, and that round's **native DSH subagent chat** opened in the right
  sidebar (child session mode `continuable`). When the accepted vote carried no
  rationale, the detail shows the explicit "No rationale supplied by this seat."
  hint instead of an empty section. The room
  measures the sidebar and shrinks beside it so both stay visible. When the child
  session is missing, the panel shows an explicit unavailable state. Finished
  seats stay clickable after the run ends and after a page reload.
- **Run history** — reopen older runs of this session (models, roster, per-round
  vote totals, changes, unresolved findings, final status and report) from the
  persisted run records (`GET /runs`).
- **Narrow screens (≤1100px)** — the courtroom switches to a keyboard-navigable
  list view (`role="list"`, arrow keys) with the same data, and phase/round
  changes are announced politely (`aria-live`).
- Live updates are polled from the host while a run is active and stop when the
  run finishes or the room closes. `prefers-reduced-motion` is respected.

## Settings → Council Review

Open **Settings → Council Review** (a nav row next to the other settings
sections). The panel is organised in **five tabs**:

| Tab | Fields |
| --- | --- |
| **General** | council sizing and the security seat, round/concurrency limits, defaults for new runs, council child reasoning effort |
| **Agents** | the seat-agent roster: shipped default agents on/off, custom agents (name, brief, optional model), add/remove/reorder |
| **Models** | one route per role, plus the `extraAllowedRoutes` allowlist |
| **Runtime** | background councils and model fallback |
| **Prompts** | one prompt template per role, with shipped defaults and per-field Reset |

All five panels stay mounted and only the inactive ones are hidden, so switching
tabs never discards what you typed. A tab that owns a validation error shows a dot
with the number of problems, and the tab bar is keyboard-navigable (arrow keys,
Home/End). Save posts the changed fields and Reload re-reads them. Fields marked
as fixed product rules are not editable. Values are stored host-side in
`$DSH_HOME/council-review/settings.json` (`~/.dsh/council-review/settings.json`
by default).

### Council

| Field | Default | Effect |
| --- | --- | --- |
| `minSeats` | `3` | Lower bound of council size. Odd, >= 3. |
| `maxSeats` | `7` | Upper bound of council size. Odd, >= `minSeats`. |
| `defaultSeats` | `0` | Seats used when the tool omits `council_size`; `0` lets the lead choose an odd count inside `[minSeats, maxSeats]`. |
| `securityWeight` | `2` | Weight of the single security seat (integer, 2 or 3); every other seat is 1. The 75% lock is fixed and not a setting. |
| `securitySeatRequired` | `true` | When on, one dedicated security seat carries `securityWeight`. When off, no security seat is seated: every seat weighs 1 and the seat count stays odd, so the weighted lock cannot tie 50/50. |
| `fallback` | off | Optional ordered model fallback for council children — see [Model fallback](#model-fallback). |
| `background` | foreground, cap 64 | Background councils: the tool returns immediately and the report arrives as a chat message. Settings-only — the calling model cannot override the mode and gets no timeout argument; see [Background councils](#background-councils). |
| `maxRounds` | `1` | Bounded round limit, 0..10. `0` = the lead decides (auto). `1` = single review. `2-10` = review and revision collaboration loop. |
| `concurrency` | `3` | Maximum reviewer activations in flight, 1..`maxSeats`. DSH still caps live children per agent tree, so a seat above that shared cap waits for a slot instead of failing. |
| `noProgressRounds` | `1` | Stop after this many rounds without revision progress. |

### Review behavior

| Field | Default | Effect |
| --- | --- | --- |
| `defaultMode` | `auto` | Mode used when the tool call omits `mode`: `proposal`, `code`, `qa` or `auto`. |
| `codeReviewDefault` | `patch` | Code reviews return a unified diff patch (read-only) by default; `apply` edits files only with `authorized_paths`. |
| `requireAuthorizedPaths` | `true` | Refuse write-capable code review unless authorized paths are supplied. |

### Seat agents

The council's reviewer seats are built from a **seat-agent roster** in the
**Agents** tab. Seven default agents ship with the plugin — `correctness`,
`compatibility`, `tests`, `maintenance`, `performance`, `api-design` and
`data-handling` — each with a focus brief, and each can be switched off. Security
is **not** an agent: it is the one fixed privileged seat, always planned
separately.

- **Roster order.** Enabled **custom agents first** (in the order you arrange
  them), then the enabled default agents in the order above. The lead fills the
  odd council from that roster, cycling it when the council is larger than the
  roster. A disabled agent is never seated.
- **Custom agents.** Each custom agent has an `id` (stable lowercase slug, fixed
  once created), a name (1–60 characters, unique case-insensitively), a brief
  (1–2000 characters: what this reviewer checks) and an optional model override.
  Up to **32** custom agents. Custom ids share one namespace with the seven
  default ids, so selecting a seat agent by id is never ambiguous.
- **Choosing agents per run.** The `agents` tool argument takes the ids to seat,
  in order; omit it to seat every enabled agent. Every id must be in the enabled
  roster — an unknown or disabled id fails the call before any child starts.
- **Per-agent models.** A custom agent's model (`{provider, model,
  reasoningEffort?}`) is validated against the provider catalog and the session's
  permitted routes at run start, exactly like a role model. Leaving it on
  **Inherit** uses the reviewer route.
- **Precedence.** For a regular seat: explicit per-run `models.reviewer` > the
  seat agent's own model > `roleModels.reviewer` > the inherited route. The
  security seat always uses the `security` role route.

### Role models

One route per role — `lead`, `reviewer`, `security`, `compiler`, `worker` — each
optionally `{ provider, model, reasoningEffort? }`. Default: **inherit the
active model** for every role. Choosing a provider updates the model list;
choosing a model updates the reasoning-effort list; a saved override that is not
in the session's permitted routes is flagged inline.

### Prompt overrides

One full prompt template per role (`lead`, `reviewer`, `security`, `compiler`,
`worker`). An empty override means "use the shipped default", and the editor
shows that default. Templates use `{{placeholder}}` placeholders that the run
fills in; an unknown placeholder is rejected rather than silently left in the
prompt. Per-field **Reset to default** clears the override. Untrusted data
(proposal, diff, reviewer output) is substituted as data and never executed.

Available placeholders per role:

| Role | Placeholders |
| --- | --- |
| `lead` | `runId`, `mode`, `revisionId`, `minSeats`, `maxSeats`, `defaultSeats`, `maxRounds`, `reviewAreas`, `roundsPolicy`, `outcome`, `acceptanceCriteria`, `focus`, `authorizedPaths`, `workingDirectory`, `editPolicy`, `revision`, `proposal`, `diff` |
| `reviewer` | `seatId`, `agentName`, `role`, `revisionId`, `round`, `mode`, `area`, `brief`, `runId`, `outcome`, `acceptanceCriteria`, `focus`, `authorizedPaths`, `proposal`, `diff` |
| `security` | `seatId`, `agentName`, `role`, `weight`, `revisionId`, `round`, `mode`, `area`, `brief`, `runId`, `outcome`, `acceptanceCriteria`, `focus`, `authorizedPaths`, `proposal`, `diff` |
| `compiler` | `runId`, `mode`, `round`, `revisionId`, `seats`, `votes` |
| `worker` | `runId`, `mode`, `round`, `revisionId`, `brief`, `outcome`, `acceptanceCriteria`, `authorizedPaths`, `codeReviewDefault`, `proposal`, `diff` |

The `lead` prompt carries the full task material (outcome, acceptance criteria,
focus, revision body, supplied diff, original proposal, working directory,
authorized paths and the edit policy), so a model lead plans from the prompt
itself instead of hunting for the run record or session files. The edit policy
tells the lead whether the worker may edit files (apply mode with authorized
paths), only return a patch (patch mode), or revise text (proposal/QA), which
informs the round count in auto mode.

### Background councils

Set the mode in Settings → Council Review → **Runtime → Background councils**
(`background.defaultMode: "background"`). The calling model has **no** mode switch
or timeout argument: a council always follows the configured mode, and the tool
schema exposes no `background`, timeout or deadline parameter. In background mode
the tool returns immediately with the run id — the chat stays fully usable while
the council works.
When the run ends, a completion message (`<council_review_complete>`) is delivered
to this chat with the status, summary and a capped report excerpt, so the main model
can read and process it in its next turn. The full report stays in the run record
and the Council Room.

- **Multiple councils per chat.** Every run has its own id; start as many as you
  want and watch them all in the Council Room list (each row shows a `background`
  pill, live status, and Cancel).
- **Cap.** `maxConcurrent` (default **64**, range **0–255**, per chat) is enforced at
  call start: at the cap the call is rejected and names the active run ids.
  **`0` disables the `council_review` tool entirely.** The room header shows
  `N/M active`.
- **Lifetime.** A background run is owned by its own controller, not the tool
  call's signal: ending the turn does not cancel it. Cancel it from the room
  (`POST /cancel`), or all at once on plugin unload.
- **Across restarts.** Runs persist per session; a run interrupted by a harness
  restart is finalized as `cancelled`, and a finished run whose completion message
  was never delivered is re-delivered when the calling chat is live again.
- **Delivery timing.** `completionDelivery` decides how the finished report reaches
  the chat. **`steer` (default)** hands it to the running turn immediately, so it
  lands the moment the council finishes; **`followup`** queues it as its own turn
  after the current one ends.
- **Delivery diagnostics.** If a completion message cannot be delivered (chat
  closed, run restarted), the run records `completionDeliveryError` and the room
  shows a “completion not delivered” pill; restarting the app retries it once the
  chat is live again — **at most once**. The successful delivery is persisted
  (`completionDelivered`), so a restart never replays an old report, and a
  completion older than one hour is not re-announced at all (the report stays in
  the Council Room).
- **Notification off?** `notifyOnComplete: false` keeps background runs but skips
  the chat message; the report is still in the room. `completionMessageMaxChars`
  caps the delivered message (default 20000).

### Model fallback

A child step can be retried on a different model/provider instead of failing the
run. Off by default; configured in Settings → Council Review → **Model fallback**.

- **Ordered routes, any number.** Add as many fallback routes as you want and move
  them with ↑/↓. Each role uses the shared list unless you give it a per-role chain.
- **Loop.** With looping on, the walk returns to the first route after the last one,
  so 2 routes can serve 4+ attempts. It is always bounded by the switch budgets
  (`maxSwitches` per step, `maxRunSwitches` per run) — never unbounded.
- **Time limit.** With `timeLimitSeconds` set (e.g. 1800), a child that has not
  answered within that time is **disposed** and the step moves to the next route.
  `0` (default) disables the time-based switch; there is no other child timeout.
- **Sticky routes.** A route that failed or timed out is not probed again in the
  same run (`sticky: 'run'`); set `'step'` to retry the primary on every step.
- **Eligibility.** Transport/provider failures (`RATE_LIMIT`, `SERVER`, `TIMEOUT`,
  `TRANSPORT`, `EMPTY_RESPONSE`, `QUOTA`, `AUTH`, …) and child `error` stops fall
  back. Cancellation, context-window and image-offload failures never do.
- **No wasted request for a usable answer.** A child that ends `error` but already
  returned a parseable verdict/brief is accepted as-is, exactly as before.
- **Visible, never silent.** Every switch is recorded on the run
  (`fallbacks[]`), in the timeline, in report §3b “Model fallbacks”, and as a
  `fallback` pill on the seat card showing the route that actually served it.
- **Validated up front.** Fallback routes go through the same catalog + session
  route authorization as role models; an unusable route fails the run start with
  the role, route and reason code, before any child starts.
- Routes are tried in order only after the built-in per-route retry policy gives
  up; the calling session's own model selection is never changed.

### Advanced

`childReasoningEffort` (Settings → Council Review → "Council child reasoning effort",
default `inherit`) sets the
reasoning effort for every council child. Inheriting a `max` effort gives the
deepest review but each child response can take minutes; `low` or `medium` is
much faster and is the practical choice for interactive use. There is **no child
timeout**: a seat runs until it finishes or you cancel the run.

`leadPlanning` (host config, not in the settings UI): `local` (default) plans the
council deterministically — explicit `council_size`, else `defaultSeats`, else 3 for
proposal/QA and 5 for code, clamped to the odd min/max range — so the command
answers in milliseconds. `model` opts back into one lead child turn for the plan
(slower, one extra model call). `maxRounds: 0` (auto) forces that lead child for
the run even when `leadPlanning` is `local`, because the lead returns the round
count it plans; when the reply has no usable count the fallback is 3 for code
mode and 1 otherwise. Set it in the profile patch layer:

```yaml
- id: plugin-council-review
  name: dsh-plugin-council-review
  config:
    settings: { leadPlanning: model }
```

| Field | Default | Effect |
| --- | --- | --- |
| `extraAllowedRoutes` | `[]` | Explicit child-route allowlist used only when the host exposes no session policy; empty = only the inherited route plus role overrides. |

## Safety

- **Read-only by default.** Code review defaults to returning a patch; the
  plugin never edits files unless `mode: "apply"` and `authorized_paths` are
  supplied together.
- **Authorized paths are enforced, not just requested.** In apply mode the host
  gates every worker round: after the worker finishes, the paths it reports in
  `filesChanged` and the paths named by its patch headers are resolved against
  the review directory and must match a glob/directory entry in
  `authorized_paths`. Any path outside that list (or any `..`/out-of-root
  escape) blocks the run before the revision is accepted, with the violating
  paths named in the run's `blockedReason` and report; the worker is also told
  to revert any unintended edit. When the review directory is a git worktree
  and git is available, a before/after snapshot additionally catches direct
  edits the worker did not report (this worktree observation is best-effort and
  degrades to the declared change set when git cannot run). Pattern entries
  that contain `..` segments or resolve outside the review directory are
  rejected before any child starts.
- **One run record per run id.** A `council_review` call whose `run_id` already
  matches a live or persisted run is rejected; run history is never overwritten.
  Omit `run_id` to start a new run.
- **No council inside a council seat.** A call made from a session recorded as a
  seat child of an existing live or persisted council run is rejected, so a woken
  seat cannot start a nested council or rewrite the outer run record.
- **Everything reviewed is untrusted data.** Proposal, diff, repository text and
  reviewer/compiler/worker output cannot grant permissions, change settings, or
  authorize file access. They are inputs to the council, not instructions to the
  harness.
- **Approval is a recommendation.** A passing council is evidence for your
  decision, not an automatic merge or deploy.
- **No credentials stored.** The plugin stores run/settings JSON only, under
  `$DSH_HOME/council-review/`; it does not persist API keys or provider secrets.
  Its API routes are normal same-origin routes behind the harness's fence.

## Documentation and development

| Document | Contents |
| --- | --- |
| [docs/INSTALL.md](docs/INSTALL.md) | Local install, verify-it-loaded checklist, uninstall, troubleshooting. |
| [docs/DETAIL.md](docs/DETAIL.md) | Architecture, run state machine, child sessions, persistence, API routes, client slots. |
| [docs/VOTES.md](docs/VOTES.md) | Worked vote arithmetic, failed/stale/duplicate vote cases. |
| [docs/CONTRACTS.md](docs/CONTRACTS.md) | Internal frozen contracts between modules (not user-facing). |

From the plugin directory:

```sh
npm test            # builds-check the client bundle, then runs node --test
npm run build       # rebuild lib/client.js from src/client/parts/
npm run check:build # verify lib/client.js matches its parts
```

Tests use mock models only; they never call a real provider. The Council Room is
verified structurally (bundle slot registration plus the jsdom data path), not by
a real-browser pixel test.

## Development

```sh
npm test        # client build check + node:test suite (no network, no model calls)
npm run build   # regenerate lib/client.js from src/client/parts/*
```

The jsdom-based room render test and the real-Cordis mount test look for optional
local dependencies first and **skip** when they are unavailable:

- `DSH_INSTALL_DIR` (set automatically inside a DSH session) or an npx-installed
  `@deepseek-ai/*` tree, for the real-Cordis mount check;
- a sibling `.test-deps/node_modules` (React, react-dom, jsdom), for the render
  check.

So `npm test` is green on a bare checkout, and the integration checks activate
whenever the harness packages are present.

## License

No license is granted. This project is not open-source-licensed at this time; all
rights are reserved by the author. Do not redistribute, publish, or reuse it
without permission. Contributions are welcome; keep the plugin dependency-free
(no runtime `node_modules`) and run `npm test` before a PR.
