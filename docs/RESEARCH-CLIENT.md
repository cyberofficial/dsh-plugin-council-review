# DSH 0.2.2-rc.3 — Web client APIs (Council Review)

Research for `src/client/parts/10-room.js` (client-room) and `20-settings.js` (client-settings).
All evidence paths are relative to
`<dsh-install>/node_modules/@deepseek-ai/` (the installed DSH packages) unless prefixed
`local reference:` (the author's other DSH plugins, used as public implementation precedents).
Read-only research; not one line of DSH package source was modified.
Legend: **USE** = the recommendation to implement. **ASSUMED** = inferred, basis stated.
**UNVERIFIED** = could not be confirmed from installed source; do not rely on it silently.
Route paths here are **relative to 00-shell `ROUTE_BASE`**; the absolute host pathname is owned by
`docs/RESEARCH-HOST.md` §1 (it must start with `/api`). Client code never hard-codes the absolute path.

Package sources exist under `<pkg>/src/...`; `<pkg>/lib/types/**/*.d.ts` is the compiled API surface.

---

## B1 — `settings.section` + `settings.section.icon`

**Contract** (`dsh-client-ui-settings/src/client/contract/slots.ts`)

- `'settings.section'`: `{ kind: 'list'; scope: 'root'; owner: SettingsSectionOwnerProps }` (:57).
- `'settings.section.icon'`: `{ kind: 'list'; scope: 'root'; inline: true; owner: SettingsSectionIconOwnerProps }` (:65).
  "The registration id must equal the target section's id; unmatched ids never render." (:59-64).
- Section owner props: `{ close: () => void }` — the shell owns modal visibility; `close` is the one
  affordance a section receives (:130-137).
- Icon owner props: `{ size: number; active: boolean }` (:139-145).
- Register options for a list slot: `name`, `id`, `order`, `label`, `inject`, `children`, optional `locale`
  (formal through the shipped registrant `dsh-client-ui-settings-models/src/client/index.ts:136-147`).
- `label` is a **string or thunk**; the shell never subscribes locale state and the registrant supplies
  fresh localized text — "the registrant re-registers with fresh text on locale change, so the shell never
  subscribes locale state" (slots.ts:47-56). Shipped pattern: `label: () => t('nav')` (models index:140).

**Snippet** (JS, our loader; `React`/`h` from 00-shell):

```js
function registerCouncilSettings(ctx) {
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'council-review',
    order: 27,
    label: 'Council Review',
    inject: function () { return { api: api, h: h, React: React } }   // one static face
  }, CouncilSettingsSection))
  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon',
    id: 'council-review',
    label: 'Council Review'
  }, CouncilSettingsIcon))   // props: { size, active }
}
```

Component signature: `function CouncilSettingsSection({ close }) { /* h(...) */ }`.
Icon: `function CouncilSettingsIcon({ size, active }) { return h('span', { 'aria-hidden': 'true' }, '⚖') }`.

**USE:** static `label` string (our bundle is not locale-driven; no `locale` service in our inject),
`order: 27`, `id: 'council-review'`, matching icon id. `close()` is available if the section ever needs to
leave Settings; the section must not render its own modal chrome — it renders inside the panel column.

---

## B2 — `tool.call.toolview` (keyed by tool name)

**Contract** (`dsh-client-ui-tool/src/client/contract/slots.ts`)

- `'tool.call.toolview'`: `{ kind: 'keyed'; scope: 'session'; owner: ToolCallOwnerProps }` (:23-27).
  "Register with `key: '<tool name>'`; a typo never renders." (:18-21).
- `ToolCallCommonProps`: `useDisclosure`, `callId`, `toolName`, `cwd?`, `home?`, `openFile(path, options?)`,
  `loadImage`, `inspect?` (:56-73). **There is no `sessionId` in the owner props.**
- Phase data: `{ phase: 'preparing'; block: PreparingToolCall }` | `{ phase: 'start'; block: StartedToolCall }`
  | `{ phase: 'result'; block: ToolResultNode }` (:76-82).
- `block.args` is a lazy `PartialArguments` (`dsh-client-ui-conversation/src/client/contract/records.ts:288-298`):
  `args.text('proposal')` is the shipped accessor (see `dsh-client-ui-tool/src/client/tool/toolviews/details-row.tsx:48-54`).
  Preparing reads grow in place — read during render, never cache by `args` identity.
- Result block: `{ kind:'tool-result', callId, name, args, call, content: ContentBlock[], isError,
  error?, meta?: unknown }` (records.ts:163-186). Host-side `output.presentationMeta` becomes
  `ToolResult.meta` (peer-verified: `dsh-tools/src/contracts.ts:153`; see `docs/RESEARCH-HOST.md`).
  Our CONTRACTS output declares only `render` (markdown) — **add `output.presentationMeta`
  returning `{ runId, status, round, maxRounds, tally }`** so the row is render-only; absent it,
  fall back to `GET /runs` (below).
- Session id arrives through `inject`, which for a session-scoped slot is called with the session id:
  `dsh-client-ui-tool/src/client/tool/toolviews/ask-question-row.tsx:375-382`
  (`inject: (sessionId) => ({ revealPanel: ... })`); same pattern `dsh-client-ui-subagent/src/client/index.ts:102`.

**Snippet** (room row; opens our modal, fetches run detail by session):

```js
ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
  name: 'tool.call.toolview', key: 'council_review',
  inject: function (sessionId) { return { sessionId: sessionId, openRoom: openRoomForSession } }
}, function CouncilToolRow({ block, phase, useDisclosure, openRoom, sessionId }) {
  const proposal = block.args.text('proposal') || ''          // works in preparing/start/result
  const pill = phase === 'result' ? (block.isError ? 'failed' : 'done') : 'running'
  const expanded = useDisclosure ? useDisclosure() : [false, function () {}]
  return h('div', { className: 'dshCouncilToolRow' }, [
    h('span', { key: 'pill', className: 'dshCouncilPill' }, pill),
    h('span', { key: 'sum', className: 'dshCouncilToolSummary' }, proposal.slice(0, 80)),
    h('button', { key: 'open', className: 'dshCouncilButton', type: 'button',
      onClick: function () { openRoom(sessionId) } }, 'Open Council Room')
  ])
}))
```

**Data path for the row:** do **not** parse the report markdown. `GET /runs` gives
`[{ runId, status, round, maxRounds, sessionId, ... }]` (local reference:`docs/CONTRACTS.md:280-284`);
filter `sessionId` from `inject`, take the newest, then `GET /runs/<runId>` for tally (CONTRACTS:284-307).
Re-render comes from that fetch + our polling (B5), not from the tool result.

**USE:** keyed view `key: 'council_review'`, `inject: (sessionId) => ...` for the session id, row fetches
`GET /runs` → newest for that session. Add buttons as ordinary `h('button', { type, onClick })`; overlays
must portal (B7).

---

## B3 — Header action slot for the Council Room button

**Contract** (`dsh-client-ui-conversation/src/client/contract/slots.ts`)

- `'conversation.session.header.actions'`: `{ kind: 'list'; scope: 'session'; owner:
  ConversationHeaderActionOwnerProps }` (:253-258) — title-adjacent actions, overflow clipped and faded
  before the utilities, "so overlays must portal".
- `'conversation.session.header.utilities'`: `{ kind: 'list'; scope: 'session'; owner:
  ConversationHeaderActionOwnerProps }` (:259-264) — right-aligned utilities.
- `ConversationHeaderActionOwnerProps = { children?: never }` (:421-424): entries receive **no owner props**.
- Shipped registrant: `dsh-client-ui-subagent/src/client/index.ts:94-107` — `name`, `id`, `order` (10,
  "between the preset label (-10) and background tasks (20)"), `locale`, `inject: (sessionId) => ...`,
  `children`. It also exposes availability to its own child list through
  `ctx.slots.entries(name).length` / `ctx.slots.subscribe(name, listener)` (:82-87).

**Snippet** (smallest correct registration; opens our own modal):

```js
ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
  name: 'conversation.session.header.utilities',
  id: 'council-room',
  order: 30,
  inject: function (sessionId) { return { sessionId: sessionId } }
}, function CouncilHeaderButton({ sessionId }) {
  const [open, setOpen] = React.useState(false)
  return h(React.Fragment, null,
    h('button', { type: 'button', className: 'dshCouncilButton',
      'aria-haspopup': 'dialog', 'aria-expanded': open ? 'true' : 'false',
      onClick: function () { setOpen(true) } }, 'Council Room'),
    open ? h(CouncilRoomModal, { sessionId: sessionId, onClose: function () { setOpen(false) } }) : null)
}))
```

**USE:** `conversation.session.header.utilities` with `order: 30` for a right-aligned Council Room button
(keeps the title row quiet); `actions` is the alternative if it should sit beside the title. Session id
comes only from the `inject` function (owner props are empty). Our modal must portal to `document.body`
(the header clips overflow).

---

## B4 — Open the native subagent chat in the right Sidebar  ← the important one

**Yes, a public client opener exists.** `ctx.sidebarRight`, exposed by
`dsh-client-ui-sidebar-right`, and the resource type `subagentchat` registered by `dsh-client-ui-subagent`.

**Exact call** (`dsh-client-ui-subagent/src/client/index.ts:59-64`):

```js
ctx.sidebarRight.openResource(subagentChatAddress(address), {
  kind: 'subagentchat',
  preferNewPane: true,
})
```

- Service face: `ISidebarRight.openResource(address: string, options?)` — "claim it, place it, reveal the
  column, record the navigation". An address outside `dsh-resource://`, or one no type will open, **throws**
  (`dsh-client-ui-sidebar-right/src/client/service.ts:216-262, 380-383`).
- Options: `kind?`, `params?`, `destination?: 'sidebar' | 'float'`, `paneId?`, `preferNewPane?`,
  `replaceTab?`, `revealIfOpened?` (service.ts:150-206).
- Inject: `sidebarRight` is a client root service — `ui-subagent` declares it in its own `inject` list
  (`index.ts:35`) and consumes it inside `ctx.inject(['resources','sidebarRightTabs'], ...)` (:52-54).

**Address contract** (`.../src/client/sidebar-chat/index.tsx`)

```js
// SUBAGENT_CHAT_ADDRESS = 'dsh-resource://subagentchat/session/'              (:21)
// subagentChatAddress():                                                     (:51-57)
new URLSearchParams({ parent: address.parentSessionId, mode: address.mode })
return `${SUBAGENT_CHAT_ADDRESS}${encodeURIComponent(address.childSessionId)}?${query}`
```

`parseSubagentChatAddress` (:64-89) requires: host `subagentchat`, path `/session/<child>`,
`parent` non-empty, and **`mode` ∈ `one-shot` | `continuable` | `unknown`**. Anything else is rejected
(returns `undefined` → `canOpen` false → `openResource` throws `sidebarRight: no registered tab type
claims "<address>"`).

**What happens if the child session is missing:** the resource provider (:102-118) calls
`sessions.retain(address, { source: 'sidebarChat', signal })`. For an address object the manager installs
the route without an existence check (`dsh-api-session-controller/src/client/sessions/manager.ts:141-153`;
the string-target branch is the one that throws `sessions.retain: unknown session <id>`). The tab then
renders `SidebarChatTab` (:152-166), which returns `null` while `useResource('subagentchat')` has no value —
i.e. the tab opens with an **empty body**, not an error card. There is **no client-side access check**:
authorization is the host's Session-history Remote, under the caller's own session credentials.
Practical preflight: `GET /runs/<runId>` already carries `seats[].sessions[].available`
(CONTRACTS.md:298-299) — disable the click when `available === false`.

**Snippet** (seat click → native read-only chat, with a guarded fallback):

```js
function openSeatChat(ctx, seat, round) {
  const s = (seat.sessions || []).find(function (x) { return x.round === round })
  if (!s || s.available === false) return false
  // 'spawn' is a HOST catalog mode; the chat resource only accepts these three (sidebar-chat:76).
  const mode = s.mode === 'one-shot' ? 'one-shot' : (s.mode === 'spawn' ? 'continuable' : 'unknown')
  const q = new URLSearchParams({ parent: s.parentSessionId, mode: mode })
  const address = 'dsh-resource://subagentchat/session/' + encodeURIComponent(s.childSessionId) + '?' + q
  try {
    ctx.sidebarRight.openResource(address, { kind: 'subagentchat', preferNewPane: true })
    return true
  } catch (error) { console.warn('[council] seat chat unavailable:', error); return false }
}
// registration: ctx.inject(['sidebarRight'], function (scope) { scope.sidebarRight; ... })
```

**Fallback when `ctx.sidebarRight` is absent (no ui-subagent composition):** render our own read-only
seat-history panel from host data we already have — `GET /runs/<runId>` carries per-round seat sessions,
per-vote `summary`/`findingsCount`, `compiler.outputPreview`, `worker.changeSummary`/`patch`
(CONTRACTS.md:287-307). A generic "read this child Session's messages read-only" client route is **not**
part of the public client surface (**UNVERIFIED**; the host side of that question belongs to
`docs/RESEARCH-HOST.md` — do not invent one).

**Mode mapping (cross-checked with `docs/RESEARCH-HOST.md` §3):** host catalog `spawn` children are
`continuable`, never `'spawn'` — `parseSubagentChatAddress` admits only the three values. If follow-ups are
irrelevant, `unknown` is equally accepted and safest. Wrong mapping is cosmetic: the tab still opens; only
the read-only-composer selection changes (`ui-subagent/src/client/index.ts:38-44`).

**USE:** `ctx.inject(['sidebarRight'], …)` + `openResource(composed address, { kind:'subagentchat',
preferNewPane:true })`, mode `continuable` for spawn children, guard with `available`, `try/catch`, and a
`GET /runs` fallback panel. Never hand-build the address without `encodeURIComponent` on the child id.

---

## B5 — Live updates (host → client)

**What exists**

- Plugin HTTP routes are request/response via the host's `ctx.connection.fetch.register`
  (local reference:`docs/CONTRACTS.md:214-218`); there is no plugin-facing push registration found.
- WebSocket upgrades are owned by the API Gateway Remote stream
  (`dsh-api-gateway/src/stream-server.ts:87-92`), not by plugin routes.
- The client connection face does expose `rpc` and `openWebSocket(path)`
  (`dsh-client-connection/src/client/index.ts:149-187`), but that requires a host-side upgrade handler we do
  not have a public registration for — **UNVERIFIED / not recommended**.
- One usable lifecycle event: `'connection/reset'` — "A connection generation was established. Wire-derived
  caches must repull" (`dsh-client-connection/src/client/index.ts:24-31`).
- Local precedent: `dsh-plugin-jev` polls only while its panel is open — `GUARD_POLL_MS = 3000`
  (local reference:`dsh-plugin-jev/src/client.template.js:65,507`); `dsh-plugin-chrome-controller` fetches once
  on mount and on explicit user action (local reference:`lib/client.js:47-70`).

**Snippet** (simplest reliable pattern: 2 s delta poll while a run is live + repull on reconnect):

```js
function useRunLive(runId, status) {
  const live = status && !/approved|changes-requested|round-limit|no-progress|blocked|cancelled/.test(status)
  const poll = usePolling(function () { return api('/runs/' + encodeURIComponent(runId)) },
    { ms: 2000, enabled: !!runId && !!live })
  React.useEffect(function () {
    const connection = ctx.get('connection')
    if (!connection) return undefined
    return connection.on ? connection.on('connection/reset', poll.reload) : undefined
  }, [])
  return poll
}
```

**USE:** poll `GET /runs/<runId>` every **2000 ms** (and `GET /progress?runId=&afterSeq=` for delta
`timeline` events, CONTRACTS.md:284-285) only while the status is non-terminal; stop on terminal status,
on unmount, and when the room is closed. Keep the last good value while a poll is in flight (00-shell
`usePolling` already does). Do not open a WebSocket; do not poll `GET /runs` from the tool row.

---

## B6 — Theme tokens (`--dsw-*`)

Definitions: `dsh-client-ui-theme/src/styles/design-platform.css` — light block starts :177, dark override
starts :329 (so every `--dsw-alias-*` flips with the theme; use those, not `--dsw-static-*`).

Verified alias tokens (line = light definition):

| Need | Token | Line |
| --- | --- | --- |
| surface 0 (page) | `--dsw-alias-bg-base` | :177 |
| surface 1 (panel/row) | `--dsw-alias-bg-layer-1` | :181 |
| surface 2 (raised/hover) | `--dsw-alias-bg-layer-2` | :182 |
| surface 3 | `--dsw-alias-bg-layer-3` | :183 |
| border hairline → strong | `--dsw-alias-border-l1`, `-l2`, `-l3`, `-l4` | :195-199 |
| text primary | `--dsw-alias-label-primary` | :259 |
| text secondary | `--dsw-alias-label-secondary` | :260 |
| text tertiary / metadata | `--dsw-alias-label-tertiary` | :262 |
| small caption | `--dsw-alias-label-caption` | (design-platform, caption block) |
| success | `--dsw-alias-state-success-primary` | :291 |
| warning | `--dsw-alias-state-warn-primary` | :295 |
| danger/error | `--dsw-alias-state-error-primary` | :288 |
| brand/accent | `--dsw-alias-brand-primary` | :203 |
| overlay backdrop | `--dsw-alias-bg-mask-2` / `-bg-overlay` | design-platform |

Non-alias tokens (`dsh-client-ui-theme/src/styles/base.css:6-34`): `--dsw-font-family`,
`--dsw-font-family-brand`, `--dsw-radius-xs|sm|md|lg|xl|panel` (:18-23),
`--ds-font-family-code` (:13,31 — the code stack), `--ds-ease-in-out` (:14),
`--ds-transition-duration| -fast | -slow` (:15-17). Shadows:
`--dsw-shadow-lv1`, `-lv1-blur`, `-lv2`, `-lv3` (`styles/gradient-shadow-text.css:5-8`).
Typography composites: `--dsw-font-xxxs-11 … --dsw-font-l-20` (+ `-font-family/-font-size/-font-weight/
-line-height` parts) in `gradient-shadow-text.css`.

**Traps:** `--dsw-alias-bg-layer-0`, `--dsw-alias-label-error`, `--dsw-font-mono` **do not exist** in
0.2.2-rc.3 (grep over all installed `src/` and `*.css`: zero definitions). 00-shell and the chrome
controller currently reference the last two with fallbacks; the fallbacks are what renders.

**Snippet** (part CSS, queued through 00-shell `css()`):

```js
css('.dshCouncilRoom{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);' +
  'border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,' + '12px);' +
  'box-shadow:var(--dsw-shadow-lv2,0 4px 12px rgba(0,0,0,.12))}')
css('.dshCouncilTallyReject{color:var(--dsw-alias-state-error-primary)}')
css('.dshCouncilMono{font-family:var(--ds-font-family-code,monospace)}')
```

**USE:** alias tokens only, with a literal fallback in every `var()` (a theme could ship a renamed alias;
the fallback keeps the room readable). `--dsw-alias-state-error-primary` for rejection, `-state-success-primary`
for approval, `-state-warn-primary` for the 75 % boundary, `-brand-primary` for the bench.

---

## B7 — Modal / overlay conventions

- **No shared Modal component is exposed to plugins.** The harness's own surfaces (Modal, Menu, StatsPills,
  ContextMeter) each portal into `document.body` (stated in local reference:`dsh-plugin-jev/src/client.template.js:22-27`);
  no client package exports a `Modal`/`Dialog` for third-party use (primitives export icons only).
- **Portal target:** `document.body` via `require('react-dom').createPortal`. It is not optional: slot content
  lives inside the conversation/header layout, which clips non-portaled overlays. 00-shell already resolves
  `createPortal` defensively (local reference:`src/client/parts/00-shell.js:23-31`).
- **z-index:** harness overlays use `1100` (`dsh-client-ui-approval/src/client/ApprovalPanel.module.css:92`,
  `dsh-client-ui-conversation/src/client/skeleton/ContextMeter.module.css:54`); observed client CSS maximum is
  `1250`; the settings panel is shell chrome. 00-shell uses `1200` (local reference:`00-shell.js:31`), jev uses
  `2147483000` (local reference:`dsh-plugin-jev/src/client.template.js:153`). Anything ≥ 1250 clears every shipped
  overlay; 00-shell's 1200 is enough for a full-screen room but keep it at/above 1250 if it must cover Settings.
- **A11y:** shipped dialog precedent `role="dialog"`, `aria-modal="true"`, `aria-label` on the dialog
  (jev template :790-813); `role="dialog"` + `aria-labelledby` on a menu surface
  (`dsh-client-ui-approval/src/client/ApprovalWarning.tsx:89`). Settings modal surfaces own `#root` inertness
  per the settings contract (`dsh-client-ui-settings/src/client/contract/slots.ts:75-85`) — **that is shell
  chrome**; a plugin modal must do its own: Escape closes, backdrop `mousedown` closes only when
  `event.target === event.currentTarget`, focus moves into the dialog, focus returns to the trigger on close,
  `aria-expanded` on the trigger.
- **UNVERIFIED:** no shipped plugin sets `inert`/`aria-hidden` on the app root for its own modal; a plugin
  modal is an overlay, not a true modal for AT. Match jev (portal + dialog semantics + Escape + focus return)
  and accept the limitation; do not claim full modality.

**Snippet** (modal shell; 00-shell primitives already provide the CSS):

```js
function CouncilRoomModal({ children, title, onClose }) {
  const ref = React.useRef(null); const last = React.useRef(null)
  React.useEffect(function () {
    last.current = document.activeElement
    if (ref.current) ref.current.focus()
    function onKey(e) { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    return function () { document.removeEventListener('keydown', onKey); if (last.current) last.current.focus() }
  }, [])
  const el = h('div', { className: 'dshCouncilModal', role: 'dialog', 'aria-modal': 'true',
    'aria-label': title, tabIndex: -1, ref: ref,
    onMouseDown: function (e) { if (e.target === e.currentTarget) onClose() } }, children)
  return createPortal ? createPortal(el, document.body) : el
}
```

**USE:** `createPortal` → `document.body`, own backdrop, `role="dialog"` + `aria-modal` + `aria-label`,
Escape + backdrop close, focus in/out. Do not try to reuse a harness Modal: none is exported to plugins.

---

## B8 — Client bundle wiring

- **Manifest:** `package.json` → `"dsh": { "client": { "platform": "web", "inject": ["@deepseek-ai/…"] } }`
  (local reference:`dsh-plugin-chrome-controller/package.json:44-52`; `dsh-client-modules/package.json` uses
  `platform: "web", inject: [], immediately: true`). `inject` = package rows whose factories must arrive
  before this row materializes, and Cordis composes the same package edges into entries
  (`dsh-client-modules/src/client/manifest.ts:44-68`). Put `@deepseek-ai/dsh-client-ui-settings` in `inject`
  for the settings part; `@deepseek-ai/dsh-client-ui-sidebar-right` and
  `@deepseek-ai/dsh-client-ui-subagent` if the room must open native chat; `@deepseek-ai/dsh-client-ui-conversation`
  and `dsh-client-ui-tool` for the header/toolview slots.
- **Entry id = package name** (local reference:`dsh-plugin-chrome-controller/package.json:2` name, loader call id at
  `lib/client.js:22-24`); one factory registration per package id. A second registration without HMR
  invalidation **throws** (`dsh-client-modules/src/client/system.ts:166-174`); a script that loads without
  registering its id fails the row with `loaded without registering "<id>" via __ModuleLoader__.load`
  (system.ts:224).
- **Loader call:** `window.__ModuleLoader__.load({ id, chunk?, factory: (require) => exports })`
  (`manifest.ts:362-374`). Executing the bundle only registers the factory; the factory runs at
  materialization, so all side effects (CSS, slot registrations) live inside the factory
  (module docs `manifest.ts:9-24`). `chunk` is only for package-local split chunks.
- **`require('react')`** resolves from the shell seed: `staticModules` is the "module-table seed:
  platform-singleton specifier → shell instance" (`manifest.ts:376-385`); `require` walks seed → memoized →
  graph row → registered factory, anything else throws loudly (`manifest.ts:18-25`). So `react` and
  `react-dom` are seeded; no other package is reachable by bare require unless it is a declared `inject`
  edge (the graph row), and `require(specifier)` is synchronous (`manifest.ts:348-360`; `require.async` for
  generated chunks; `require.asset` for asset refs).
- **Undeclared slot:** registering into a slot name the renderer never declares is inert/absent — treat
  "not declared by a loaded package" as never rendered. `ctx.slots.inject(name, () => ctx.slots.register(...))`
  is the required pair: `inject` waits for the declaration and scopes disposal to the plugin fiber — every
  shipped registrant uses exactly this pair (`chrome-controller lib/client.js:191-199`,
  `ui-subagent/src/client/index.ts:86-116`). **ASSUMED:** exact failure mode of `register` on an undeclared
  name (inert vs throw) is not observable here because `dsh-client-ui-slots` ships as types-only; use
  `inject` and there is no question.

**Snippet** (our bundle must keep this shape; build script prepends the IIFE):

```js
window.__ModuleLoader__.load({
  id: 'dsh-plugin-council-review',
  factory: function (require) {
    var React = require('react')
    var h = React.createElement
    // 00-shell … 90-boot parts are concatenated here by scripts/build-client.mjs
    return { name: 'dsh-plugin-council-review', inject: ['slots'], apply: mountCouncil }
  }
})
```

**USE:** keep `dsh.client.inject` to the packages whose services/slots we truly consume
(`dsh-client-ui-settings`, `dsh-client-ui-sidebar-right`, `dsh-client-ui-conversation`,
`dsh-client-ui-tool`, optionally `dsh-client-ui-subagent`); package id == entry id == loader id;
`inject: ['slots']` declared by the returned plugin and `ctx.inject([...])` for optional services.

---

## B9 — Traps (each with evidence)

1. **`meta` stylesheets are not consumed by this loader.** Own a `<style>` element for the plugin lifetime:
   `dsh-plugin-chrome-controller/lib/client.js:183-190` ("This loader does not consume `meta` stylesheets")
   — 00-shell already does this in `mountCouncil` (`90-boot.js:47-53`); every part must only call `css()`.
2. **Two `--dsw-*` tokens used by 00-shell do not exist**: `--dsw-alias-label-error` and `--dsw-font-mono`
   (zero definitions across installed `@deepseek-ai/**/src/**` and `*.css`). Fallbacks currently save the
   rendering; replace with `--dsw-alias-state-error-primary` and `--ds-font-family-code`.
3. **The chat resource `mode` is not the host catalog mode.** `'spawn'` fails validation
   (`sidebar-chat/index.tsx:76`), `canOpen` returns false, and `openResource` throws
   (`service.ts:380-383`). Map to `one-shot`/`continuable`/`unknown` (B4).
4. **`openResource` throws when no Session is on screen** (a global panel such as Settings fills the main
   column): `require()` in `service.ts:379-383`; "a command with no Session on screen … fails loudly". Always
   `try/catch` and degrade the seat click to a disabled state.
5. **Missing child session = blank tab, not an error**: `SidebarChatTab` renders `null` while
   `useResource('subagentchat')` has no value (`sidebar-chat/index.tsx:152-166`). Show our own
   "session unavailable" state from `seats[].sessions[].available` before opening.
6. **No `sessionId` in toolview owner props** (`tool/src/client/contract/slots.ts:56-88`). Use
   `inject: (sessionId) => …` (ask-question row :375-382). A row that needs the session cannot get it any
   other way.
7. **`preparing` args are lazy and grow in place** — read during render, never copy into state keyed by the
   `args` object identity (records.ts:288-298). `args.text('x')` is safe at every phase.
8. **Only one registrant may declare a given child slot**; a second one throws at load
   (`tool/src/client/contract/slots.ts:28-39`). If the room declares children (`children:` on register),
   keys must be unique across the whole composition.
9. **Overlays in slot content are clipped.** Tool rows/header live in clipped containers
   (`tool/src/client/contract/slots.ts:28-31`; jev template :24-27). Everything absolute/fixed goes through
   `createPortal(…, document.body)`; 00-shell's `dshCouncilModal` is already `position:fixed; inset:0`
   (`90-boot.js:31`), so it must be portaled, not rendered inline.
10. **Duplicate factory registration throws** if a bundle script executes twice without invalidation
    (`system.ts:166-174`) — do not ship two entries with the same id, do not self-inject the bundle twice.
11. **jsdom tests:** `window.matchMedia` is absent in jsdom, so 00-shell's `prefersReducedMotion()` must be
    guarded before use; `react-dom` may be absent from the test module table, so the `createPortal` probe must
    stay inside `try/catch` (`00-shell.js:23-31`, jev template :29-39). **ASSUMED:** the repository's client
    test harness stubs `window.__ModuleLoader__`; verify with `test/client.load.test.mjs` (owned by verify).

---

## Summary table

| # | Answer (USE line) |
| --- | --- |
| B1 | `settings.section` + matching-id `settings.section.icon`; registration `{name,id,order,label}`; section prop `{close}`; icon props `{size,active}` |
| B2 | keyed `tool.call.toolview` `key:'council_review'`; props `callId/toolName/phase/block/cwd/home/openFile/inspect/useDisclosure`; session via `inject(sessionId)`; data from `GET /runs` |
| B3 | `conversation.session.header.utilities`, `order:30`, owner props empty, session via `inject(sessionId)`; ours modal portaled |
| B4 | `ctx.sidebarRight.openResource('dsh-resource://subagentchat/session/'+encodeURIComponent(child)+'?parent=…&mode=continuable', {kind:'subagentchat', preferNewPane:true})`; guard `available`; fallback = `GET /runs` panel |
| B5 | 2 s `GET /runs/<id>` polling while live + `GET /progress?afterSeq=`; repull on `connection/reset`; no plugin WebSocket |
| B6 | alias tokens only (`bg-base`, `bg-layer-1/2/3`, `border-l1..l4`, `label-primary/secondary/tertiary`, `state-{success,warn,error}-primary`, `brand-primary`) + `--dsw-radius-*`, `--dsw-shadow-lv*`, `--ds-transition-duration*`, `--ds-font-family-code` |
| B7 | no shared Modal; `createPortal → document.body`, `role=dialog`, `aria-modal`, Escape/backdrop close, focus return, z ≥ 1250 |
| B8 | `dsh.client {platform:'web', inject:[…]}`, id == package name, `__ModuleLoader__.load({id, factory})`, `require` = seed→graph row; slots via `ctx.slots.inject` pair |
| B9 | 11 traps above; highest risk = chat `mode` mapping, undefined theme tokens, `openResource` throw, blank missing-session tab |

Line count: see `wc -l`. No network, no installs, no profile or browser action performed.
