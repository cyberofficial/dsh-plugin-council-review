/*
 * Real-Cordis mount contract (Lead-owned regression test).
 *
 * Why this file exists: DSH mounts a profile plugin through Cordis. Cordis
 * treats a plugin `apply()` result as a disposer — a Promise resolving to an
 * object throws `TypeError: Invalid effect` and fails activation, whichDsh
 * Web surfaces as "Problem: Invalid effect" in the plugin inventory. The stub
 * Context used by the other suites does not reproduce that path, so this file
 * mounts the real plugin into the REAL Cordis runtime from the installed DSH
 * packages and awaits the fiber.
 *
 * It also validates every JSON Schema this plugin hands to the real DSH
 * validators (`assertSupportedJsonSchema` for the tool output,
 * `assertObjectJsonSchema` for the structured child output) — a stub
 * `tools.register` would otherwise never enforce the supported subset.
 *
 * Everything is in-process; no profile is installed, started, or restarted,
 * no model is called, and no network request is made.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const testDir = dirname(fileURLToPath(import.meta.url))
const root = dirname(testDir)

/** Restrict every plugin store to a throwaway home. */
const fakeHome = mkdtempSync(join(tmpdir(), 'council-cordis-mount-'))
process.env.HOME = fakeHome
process.env.DSH_HOME = fakeHome
process.on('exit', () => {
  try { rmSync(fakeHome, { recursive: true, force: true }) } catch { /* ignore */ }
})

/**
 * Resolve one `@deepseek-ai/<name>` entry point from the installed DSH
 * packages. `DSH_INSTALL_DIR` points at `…/@deepseek-ai/dsh`, so its sibling
 * directory is the scope root; an npx cache scan covers plain shells.
 * @param {string} name - unscoped package name under the @deepseek-ai scope.
 * @returns {string | undefined} absolute entry file, when installed.
 */
function resolveDshEntry(name) {
  const candidates = []
  const install = process.env.DSH_INSTALL_DIR
  if (typeof install === 'string' && install !== '') {
    candidates.push(join(dirname(install), name, 'lib', 'index.js'))
  }
  const npxRoot = join(homedir(), '.npm', '_npx')
  try {
    for (const entry of readdirSync(npxRoot)) {
      candidates.push(join(npxRoot, entry, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js'))
    }
  } catch { /* no npx cache */ }
  return candidates.find(candidate => existsSync(candidate))
}

/** Import a resolved DSH entry through a file URL. */
async function importDsh(name) {
  const entry = resolveDshEntry(name)
  if (entry === undefined) return undefined
  return import(pathToFileURL(entry).href)
}

/** Services a plugin fiber injects, stubbed just enough to become active. */
function provideStubServices(ctx) {
  const noop = () => () => {}
  ctx.provide('skills', { register: noop })
  ctx.provide('tools', { register: noop })
  ctx.provide('subagents', { startActivation: async () => { throw new Error('mount test never activates children') } })
  ctx.provide('llm', { listProviders: () => [] })
  ctx.provide('subagentModelSelection', { allowedRoutes: () => undefined })
  ctx.provide('connection', { fetch: { register: noop } })
}

test('real Cordis: apply() activates without "Invalid effect" and disposes cleanly', async t => {
  const cordis = await importDsh('cordis')
  if (cordis === undefined) {
    t.skip('installed @deepseek-ai/cordis not found (set DSH_INSTALL_DIR to run this check)')
    return
  }
  const mod = await import(pathToFileURL(join(root, 'lib', 'index.js')).href)
  const ctx = new cordis.Context()
  provideStubServices(ctx)
  const fiber = ctx.plugin(mod.default ?? mod)
  await assert.doesNotReject(fiber.await(), 'plugin activation must not throw (a non-disposer apply() result raises "Invalid effect")')
  assert.equal(fiber.state, 2, 'fiber must be active after apply()')
  await assert.doesNotReject(fiber.dispose(), 'fiber disposal must not throw')
})

test('Cordis contract: a non-disposer apply() result raises "Invalid effect" (regression guard)', async t => {
  const cordis = await importDsh('cordis')
  if (cordis === undefined) {
    t.skip('installed @deepseek-ai/cordis not found')
    return
  }
  const ctx = new cordis.Context()
  const fiber = ctx.plugin({ name: 'probe-invalid-effect', apply: async () => ({ tool: true, routes: 3 }) })
  await assert.rejects(fiber.await(), /Invalid effect/u)
  await fiber.dispose()
})

test('real DSH validators accept this tool\'s schemas', async t => {
  const tools = await importDsh('dsh-tools')
  if (tools === undefined) {
    t.skip('installed @deepseek-ai/dsh-tools not found')
    return
  }
  const mod = await import(pathToFileURL(join(root, 'lib', 'index.js')).href)
  assert.doesNotThrow(() => tools.assertSupportedJsonSchema(mod.TOOL_PARAMETERS), 'tool parameters schema is outside the supported subset')
  assert.doesNotThrow(() => tools.assertSupportedJsonSchema(mod.TOOL_OUTPUT_SCHEMA), 'tool output schema is outside the supported subset')
})

test('real DSH validators accept every structured child output schema', async t => {
  const tools = await importDsh('dsh-tools')
  if (tools === undefined) {
    t.skip('installed @deepseek-ai/dsh-tools not found')
    return
  }
  const run = await import(pathToFileURL(join(root, 'lib', 'host', 'run.js')).href)
  for (const name of ['LEAD_OUTPUT_SCHEMA', 'VOTE_OUTPUT_SCHEMA', 'COMPILER_OUTPUT_SCHEMA', 'WORKER_OUTPUT_SCHEMA']) {
    assert.ok(run[name] !== undefined, `${name} must be exported for this check`)
    assert.doesNotThrow(() => tools.assertObjectJsonSchema(run[name]), `${name} is outside the enforced ObjectJsonSchema subset`)
  }
})
