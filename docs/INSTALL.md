# Install Council Review

This plugin installs into a DSH **profile** like any other local plugin bundle.
The steps below install into the `web` profile, which is the profile behind the
Web GUI shown at `http://127.0.0.1:3080` by default. Nothing here changes a
running profile until you run the install command yourself: building and testing
the plugin is read-only.

Target harness version: DSH **0.4.0-rc.1** (the version this plugin's host and
client halves are written against). The Web GUI is required for the Council Room
and the Settings section; the `council_review` tool itself works in any session
profile that loads the plugin.

## Prerequisites

- `dsh` on `PATH` (the harness CLI; a typical install comes from the npx
  install under `~/.npm/_npx/…/node_modules/.bin/dsh`).
- `pnpm` on `PATH` — `dsh plugin` forwards its arguments to pnpm in the profile
  directory. If `pnpm` is missing: `corepack enable pnpm`.
- A `web` profile (created on first use by `--profile web`).

## 1. Build-check and test (no profile changes)

```sh
cd dsh-plugin-council-review
npm test
```

`npm test` needs no `npm install`; the render test picks up a local React/jsdom
checkout from `DSH_TEST_DEPS` (a directory containing `node_modules`) or a sibling
`.test-deps/` and skips when neither exists. It then runs `npm run check:build` first (it fails if `lib/client.js` is
stale relative to `src/client/parts/`), then `node --test`. The test suite
uses mock models only — it never calls a real provider and spends no credits, and
it does not install into or start a profile; the restart and checklist below are
how an installation itself is verified.
`npm run build` regenerates `lib/client.js` from the parts if the build check
complains.

## 2. Install into the `web` profile

Only run this when you want to install. It adds the dependency and the profile
patch layer (`cordis.patch.yml`) that mounts both halves of the plugin.

```sh
cd dsh-plugin-council-review
dsh plugin --profile web install "link:$PWD"
```

`link:` keeps the workspace directory symlinked into the profile, so later edits
in this checkout are what the harness loads on its next start. Use `file:$PWD`
instead to install a frozen copy.

## 3. Restart and reload

A plugin contributes only at harness startup:

1. Stop the running `dsh web` process (Ctrl+C in its terminal, or stop the
   supervisor that owns it).
2. Start it again with the same profile: `dsh web`.
3. Hard-reload the Web GUI at `http://127.0.0.1:3080`.

## Use it

Ask for a council in any chat — the model loads the `council-review` skill and
calls the tool for you:

```text
Council-review this plan for correctness and rollback safety.
Use the council to review this diff.
Run a security-weighted council review of the auth change.
```

The **Council Room opens automatically** and streams the seats, votes and
timeline; the final report stays there and the model summarizes it in chat. The
room has a Cancel action while a run is live. You can also open it later from
the **Council Room** button in the session header. See the
[README](../README.md#quick-start--ask-for-a-council) for details.

## Where to find it

- **Settings → Council Review** — a first-class settings section (order 27) next
  to the harness's own sections. It loads the provider catalog and lets you edit
  council sizing, round/concurrency limits, review defaults, per-role model
  overrides (including **Inherit active model**) and per-role prompt overrides.
- **`council_review` tool** — offered to the model in sessions after the restart.
  Ask for a council review, or call the tool directly with `proposal` and
  `outcome`.
- **Council Room** — it opens by itself when a council run starts. You can also
  open it from the **Council Room** action in the session header (works for any
  run in that session), or from the **Open Council Room** button on a live
  `council_review` tool row. It shows the bench, the revision under review, the seats, the
  compiler/worker desks, the weighted tally and the per-seat history panel.

A review with the default settings uses the **active model of the session that
called the tool** for every role — no model configuration is required for the
first run.

## Verify it loaded

Run these checks after the restart, in order:

| # | Check | Expected |
| --- | --- | --- |
| 1 | `dsh plugin --profile web why dsh-plugin-council-review` | Prints the plugin as a dependency with a `link:` path (the package is wired into the profile). |
| 2 | Start `dsh web` and watch its output | No startup/plugin-load error mentioning `dsh-plugin-council-review`. |
| 3 | Open a session and inspect the tool list / ask the model to use `council_review` | The `council_review` tool is available. |
| 4 | **Settings** | A **Council Review** nav row exists and its panel loads the form (a failed `/config` fetch shows an inline error with Retry instead of a blank panel). |
| 5 | Ask: `Council-review this plan for correctness` | The model loads the council-review skill, the tool row streams live, the Council Room opens by itself, and the chat gets a report summary. |
| 6 | Browser devtools → Network, open Settings → Council Review | `GET /api/plugins/dsh-plugin-council-review/config` returns 200 JSON. |

If checks 3–6 fail while 1–2 pass, the harness was not restarted after the
install (or the page was not reloaded).

## Uninstall

```sh
cd dsh-plugin-council-review
dsh plugin --profile web remove dsh-plugin-council-review
```

Then stop and restart `dsh web` and reload the page. Removing the package
removes both halves: the tool, the Council Room surfaces and the Settings
section.

Uninstalling does **not** delete saved data. It stays under
`$DSH_HOME/council-review/` (`~/.dsh/council-review/` by default):
`settings.json` plus `runs/<runId>.json` for the 50 most recent runs. Deleting
that directory is permanent and unnecessary unless you want a clean slate.

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Plugin not loading; `council_review` missing | Wrong profile, package not installed, or harness not restarted | Check step 1 above; re-run the install command from the plugin directory; restart `dsh web`. |
| `dsh plugin` fails immediately | `pnpm` not on `PATH` | `corepack enable pnpm`, then retry. |
| Install succeeded but nothing changed in the GUI | Plugins load only at startup | Stop and restart `dsh web`, then hard-reload the page. |
| Settings nav row missing, or browser console shows a module-load error | Client bundle not served (stale install / page cached) | Restart the harness, hard-reload; confirm `npm test`'s build check passes. |
| Plugin API route 404s (Settings panel or room shows a 404 error) | Older/stale install, or the plugin half is not loaded | Re-run the install command, restart, reload. A route 404 with a working tool usually means the profile was updated but the harness was not restarted. |
| Settings → Council Review loads but there are no models to pick | The active provider has no catalog/models configured or authenticated in DSH | Configure the provider first. The default **Inherit active model** mode still works without any catalog model selection. |
| Model validation error naming a role/provider/model | The chosen route is not in the catalog, its reasoning effort is unknown, or the session may not delegate to it | Pick the route from the Settings pickers (fed by the live catalog), or clear the override to inherit the active model. |
| Child activation / concurrency errors | Too many reviewer children in flight for the harness/provider limits | Lower `concurrency` (and/or `maxSeats`) in Settings → Council Review; retry the run. |
| Run ends `cancelled` | The calling session aborted the tool call | Expected: children are disposed and a cancelled report is still returned/persisted. Start a new run to continue. |
| Plugin inventory shows **Reason: Invalid effect** (0.1.0 only) | The Cordis plugin `apply()` resolved to a value; Cordis treats the result as a disposer | Fixed in 0.1.1 and later (`apply()` resolves to `undefined`); current version 0.10.5. |
| Run ends `blocked` | The run could not proceed (for example an activation failed for the chosen model) | Check the reported error/model route; fix the model selection or settings and rerun. |
| Run ends `blocked` with "Worker changed files outside the run's authorized_paths" | In apply mode the worker edited or reported a path not covered by `authorized_paths` (`..`/out-of-root paths are always rejected) | Revert the edits outside the authorized paths (tracked files: `git checkout -- <file>`; delete newly created files), then either rerun with the correct `authorized_paths` or widen them in the tool call. See `run.authorization` and the report's Apply-mode authorization bullet for the violating paths. |
| A real review is slow or costs tokens | Each seat and round is a real child model call | That is the design: prefer 3 seats, `maxRounds: 3`, and a cheaper reviewer model via role overrides for exploratory reviews. |
| Child replies mention or wait for `structured_output` after upgrading | Saved custom prompt overrides predate the JSON-only final-message protocol | Reset the affected role prompt to its shipped default in **Settings → Council Review**, or remove the override in `$DSH_HOME/council-review/settings.json`, then restart the harness. |

The plugin stores no credentials: settings and run records are plain JSON under
`$DSH_HOME/council-review/`. Model calls are made by the harness under the
routes you select.
