/**
 * Persisted Council Review settings (§1 of docs/CONTRACTS.md).
 *
 * One flat JSON document at `$DSH_HOME/council-review/settings.json`
 * (default `~/.dsh/council-review/settings.json`). The document is validated
 * before it is returned or saved; a missing or corrupt file falls back to the
 * shipped defaults so a bad file can never break plugin load.
 *
 * No Cordis context is required: tests point the store at a temp home by
 * setting `process.env.DSH_HOME` (or passing `{ home }` explicitly).
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { DEFAULT_AGENTS } from '../engine/council.js'
import { FALLBACK_DEFAULTS, normalizeFallbackConfig } from '../engine/fallback.js'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** Roles that can carry a model override. */
export const ROLES = Object.freeze(['lead', 'reviewer', 'security', 'compiler', 'worker'])

/** Shipped default seat-agent ids, in roster order. */
export const DEFAULT_AGENT_IDS = Object.freeze(DEFAULT_AGENTS.map(agent => agent.id))

/** Custom seat-agent id shape the settings UI generates (stable slug). */
export const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

/** Maximum custom seat agents kept in one settings document. */
export const MAX_CUSTOM_AGENTS = 32

/** @param {unknown} value @returns {boolean} */
function isDefaultAgentId(value) {
  return typeof value === 'string' && DEFAULT_AGENT_IDS.includes(value)
}

/** Review modes accepted by the tool and the settings document. */
export const REVIEW_MODES = Object.freeze(['proposal', 'code', 'qa', 'auto'])

/** Code review output modes. */
export const CODE_REVIEW_MODES = Object.freeze(['patch', 'apply'])

/** Settings file schema version, written for forward compatibility. */
export const SETTINGS_VERSION = 1

/** @param {unknown} value @returns {boolean} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value @returns {string} */
function readString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Resolve the DeepSeek Harness home directory.
 * @returns {string} absolute `$DSH_HOME`, else `~/.dsh`
 */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return resolve(fromEnv.trim())
  return join(homedir(), '.dsh')
}

/**
 * Council Review data directory under one DSH home.
 * @param {string} [home] - DSH home; defaults to {@link dshHome}
 * @returns {string} absolute path
 */
export function councilReviewDir(home = dshHome()) {
  return join(home, 'council-review')
}

/**
 * Settings document path under one DSH home.
 * @param {string} [home] - DSH home; defaults to {@link dshHome}
 * @returns {string} absolute path
 */
export function settingsFile(home = dshHome()) {
  return join(councilReviewDir(home), 'settings.json')
}

/** Shipped defaults (§1). Returned as a fresh mutable clone. */
export function defaultSettings() {
  return {
    minSeats: 3,
    maxSeats: 7,
    defaultSeats: 0,
    securityWeight: 2,
    securitySeatRequired: true,
    maxRounds: 1,
    concurrency: 3,
    noProgressRounds: 1,
    defaultMode: 'auto',
    codeReviewDefault: 'patch',
    // 'local' = deterministic lead plan (fast); 'model' = one lead child turn.
    leadPlanning: 'local',
    // Reasoning effort for council children: 'inherit' uses the resolved route,
    // otherwise an explicit effort id (lower = much faster, coarser reviews).
    childReasoningEffort: 'inherit',
    requireAuthorizedPaths: true,
    roleModels: {
      lead: null, reviewer: null, security: null, compiler: null, worker: null,
    },
    prompts: {
      lead: null, reviewer: null, security: null, compiler: null, worker: null,
    },
    extraAllowedRoutes: [],
    // Seat agents: the shipped 7 default agents can be toggled, and users can add
    // custom agents (id/name/brief/optional model) that become council seat roles.
    agents: {
      defaults: Object.fromEntries(DEFAULT_AGENTS.map(agent => [agent.id, true])),
      custom: [],
    },
    // Optional ordered/loopable model fallback for council children. Off by
    // default; see docs/CONTRACTS.md §1 and lib/engine/fallback.js.
    fallback: structuredClone(FALLBACK_DEFAULTS),
    // Background councils: the tool may return immediately and deliver the
    // report to the calling chat when the run ends. 0 concurrent councils
    // disables the tool entirely.
    background: {
      defaultMode: 'foreground',
      maxConcurrent: 64,
      notifyOnComplete: true,
      completionMessageMaxChars: 20_000,
      // How the completion message reaches the chat:
      //   'steer'    = handed to the agent's current turn at its next step
      //                boundary, so a busy chat sees it right away (default);
      //   'followup' = queued as an ordinary message and starts its own turn.
      completionDelivery: 'steer',
    },
  }
}

/**
 * Deep merge one settings patch over a base document. Nested objects merge
 * per key; arrays (including `extraAllowedRoutes`) are replaced wholesale;
 * `null` is a meaningful value (role model/prompt inherit markers).
 * @param {Record<string, unknown>} base - resolved base document
 * @param {Record<string, unknown>} patch - partial document
 * @returns {Record<string, unknown>} merged clone
 */
export function mergeSettings(base, patch) {
  const merged = structuredClone(base)
  if (!isPlainObject(patch)) return merged
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    const current = merged[key]
    merged[key] = isPlainObject(value) && isPlainObject(current)
      ? mergeSettings(current, value)
      : structuredClone(value)
  }
  return merged
}

/** @param {unknown} value @returns {string[]} */
function routeFields(value, path, errors) {
  if (value === null || value === undefined) return
  if (!isPlainObject(value)) {
    errors.push({ path, message: 'must be null or an object with provider and model' })
    return
  }
  const provider = readString(value.provider)
  const model = readString(value.model)
  if (!provider) errors.push({ path: `${path}.provider`, message: 'provider must be a non-empty string' })
  if (!model) errors.push({ path: `${path}.model`, message: 'model must be a non-empty string' })
  const effort = value.reasoningEffort
  if (effort !== undefined && effort !== null && (typeof effort !== 'string' || effort.trim() === '')) {
    errors.push({ path: `${path}.reasoningEffort`, message: 'reasoningEffort must be a non-empty string or null' })
  }
  const allowed = new Set(['provider', 'model', 'reasoningEffort'])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) errors.push({ path: `${path}.${key}`, message: 'unknown route field' })
  }
}

/**
 * Validate and normalize the `agents` settings block (seat-agent roster).
 *
 * `defaults` toggles the shipped agents by id; `custom` is the ordered user
 * roster. Ids are stable slugs the UI generates once and then freezes, so a
 * rename never re-keys a saved selection. A document without the block is
 * normalized by the deep merge to "every default enabled, no custom agents".
 *
 * @param {unknown} rawAgents - merged agents value
 * @param {{ path: string, message: string }[]} errors - error sink
 * @returns {{ defaults: Record<string, boolean>, custom: object[] }} normalized block
 */
function validateAgentsBlock(rawAgents, errors) {
  const defaults = Object.fromEntries(DEFAULT_AGENTS.map(agent => [agent.id, true]))
  /** @type {object[]} */
  const custom = []
  if (!isPlainObject(rawAgents)) {
    errors.push({ path: 'agents', message: 'must be an object with defaults and custom' })
    return { defaults, custom }
  }
  for (const key of Object.keys(rawAgents)) {
    if (key !== 'defaults' && key !== 'custom') {
      errors.push({ path: `agents.${key}`, message: 'unknown agents field' })
    }
  }
  const rawDefaults = rawAgents.defaults
  if (rawDefaults !== undefined && !isPlainObject(rawDefaults)) {
    errors.push({ path: 'agents.defaults', message: 'must be an object keyed by default agent id' })
  } else if (isPlainObject(rawDefaults)) {
    for (const [id, value] of Object.entries(rawDefaults)) {
      if (!isDefaultAgentId(id)) {
        errors.push({ path: `agents.defaults.${id}`, message: 'unknown default agent id' })
        continue
      }
      if (typeof value !== 'boolean') {
        errors.push({ path: `agents.defaults.${id}`, message: 'must be a boolean' })
        continue
      }
      defaults[id] = value
    }
  }
  const rawCustom = rawAgents.custom
  if (rawCustom !== undefined && !Array.isArray(rawCustom)) {
    errors.push({ path: 'agents.custom', message: 'must be an array of agent objects' })
  } else if (Array.isArray(rawCustom)) {
    if (rawCustom.length > MAX_CUSTOM_AGENTS) {
      errors.push({ path: 'agents.custom', message: `must contain at most ${MAX_CUSTOM_AGENTS} agents` })
    }
    // A custom id shares one namespace with the shipped default ids: selecting a
    // seat agent by id must never be ambiguous.
    const seenIds = new Set(DEFAULT_AGENT_IDS)
    const seenNames = new Set()
    rawCustom.forEach((entry, index) => {
      const path = `agents.custom[${index}]`
      if (!isPlainObject(entry)) {
        errors.push({ path, message: 'must be an object with id, name and brief' })
        return
      }
      const id = readString(entry.id)
      const name = readString(entry.name)
      const brief = readString(entry.brief)
      let usable = true
      if (!AGENT_ID_PATTERN.test(id)) {
        errors.push({ path: `${path}.id`, message: 'must be a lowercase slug (a-z, 0-9, "-")' })
        usable = false
      } else if (seenIds.has(id)) {
        errors.push({ path: `${path}.id`, message: `duplicate agent id "${id}"` })
        usable = false
      }
      if (name === '' || name.length > 60) {
        errors.push({ path: `${path}.name`, message: 'must be a non-empty string of at most 60 characters' })
        usable = false
      } else if (seenNames.has(name.toLowerCase())) {
        errors.push({ path: `${path}.name`, message: `duplicate agent name "${name}"` })
        usable = false
      }
      if (brief === '' || brief.length > 2000) {
        errors.push({ path: `${path}.brief`, message: 'must be a non-empty string of at most 2000 characters' })
        usable = false
      }
      let enabled = true
      if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
        errors.push({ path: `${path}.enabled`, message: 'must be a boolean' })
        usable = false
      } else if (entry.enabled === false) {
        enabled = false
      }
      const model = entry.model === undefined ? null : entry.model
      routeFields(model, `${path}.model`, errors)
      if (model !== null && !isPlainObject(model)) usable = false
      if (!usable) return
      seenIds.add(id)
      seenNames.add(name.toLowerCase())
      custom.push({ id, name, brief, enabled, model })
    })
  }
  return { defaults, custom }
}

/**
 * Validate a complete (already merged) settings document.
 * @param {unknown} candidate - resolved settings document
 * @returns {{ ok: true, settings: Record<string, unknown> } | { ok: false, errors: { path: string, message: string }[] }}
 */
export function validateConfig(candidate) {
  const defaults = defaultSettings()
  const merged = mergeSettings(defaults, isPlainObject(candidate) ? candidate : {})
  /** @type {{ path: string, message: string }[]} */
  const errors = []
  const integer = (key, min, max) => {
    const value = merged[key]
    if (!Number.isInteger(value) || value < min || value > max) {
      errors.push({ path: key, message: `must be an integer in [${min}, ${max}]` })
      return false
    }
    return true
  }
  const boolean = (key) => {
    if (typeof merged[key] !== 'boolean') errors.push({ path: key, message: 'must be a boolean' })
  }

  if (integer('minSeats', 3, 99)) {
    if (merged.minSeats % 2 === 0) errors.push({ path: 'minSeats', message: 'must be odd' })
  }
  if (integer('maxSeats', 3, 99)) {
    if (merged.maxSeats % 2 === 0) errors.push({ path: 'maxSeats', message: 'must be odd' })
    if (Number.isInteger(merged.minSeats) && merged.maxSeats < merged.minSeats) {
      errors.push({ path: 'maxSeats', message: 'must be >= minSeats' })
    }
  }
  if (integer('defaultSeats', 0, 99)) {
    if (merged.defaultSeats !== 0) {
      if (merged.defaultSeats % 2 === 0) errors.push({ path: 'defaultSeats', message: 'must be 0 or odd' })
      if (Number.isInteger(merged.minSeats) && merged.defaultSeats < merged.minSeats) {
        errors.push({ path: 'defaultSeats', message: 'must be 0 or >= minSeats' })
      }
      if (Number.isInteger(merged.maxSeats) && merged.defaultSeats > merged.maxSeats) {
        errors.push({ path: 'defaultSeats', message: 'must be 0 or <= maxSeats' })
      }
    }
  }
  // 0 = auto: the lead planning child chooses the round limit (1..10).
  integer('maxRounds', 0, 10)
  integer('concurrency', 1, 99)
  if (Number.isInteger(merged.concurrency) && Number.isInteger(merged.maxSeats)
    && merged.concurrency > merged.maxSeats) {
    errors.push({ path: 'concurrency', message: 'must be <= maxSeats' })
  }
  integer('noProgressRounds', 0, 99)
  if (Number.isInteger(merged.noProgressRounds) && Number.isInteger(merged.maxRounds)
    && merged.maxRounds !== 0
    && merged.noProgressRounds > merged.maxRounds) {
    errors.push({ path: 'noProgressRounds', message: 'must be <= maxRounds' })
  }
  const childEfforts = ['inherit', 'off', 'low', 'medium', 'high', 'xhigh', 'max']
  if (!childEfforts.includes(merged.childReasoningEffort)) {
    errors.push({ path: 'childReasoningEffort', message: `must be one of ${childEfforts.join(', ')}` })
  }
  if (merged.leadPlanning !== 'local' && merged.leadPlanning !== 'model') {
    errors.push({ path: 'leadPlanning', message: "must be 'local' or 'model'" })
  }
  if (!Number.isInteger(merged.securityWeight) || merged.securityWeight < 2 || merged.securityWeight > 3) {
    errors.push({ path: 'securityWeight', message: 'must be an integer in [2, 3]' })
  }
  boolean('securitySeatRequired')
  boolean('requireAuthorizedPaths')
  if (!REVIEW_MODES.includes(merged.defaultMode)) {
    errors.push({ path: 'defaultMode', message: `must be one of ${REVIEW_MODES.join(', ')}` })
  }
  if (!CODE_REVIEW_MODES.includes(merged.codeReviewDefault)) {
    errors.push({ path: 'codeReviewDefault', message: `must be one of ${CODE_REVIEW_MODES.join(', ')}` })
  }
  if (!isPlainObject(merged.roleModels)) {
    errors.push({ path: 'roleModels', message: 'must be an object' })
  } else {
    for (const role of ROLES) routeFields(merged.roleModels[role], `roleModels.${role}`, errors)
    for (const key of Object.keys(merged.roleModels)) {
      if (!ROLES.includes(key)) errors.push({ path: `roleModels.${key}`, message: 'unknown role' })
    }
  }
  if (!isPlainObject(merged.prompts)) {
    errors.push({ path: 'prompts', message: 'must be an object' })
  } else {
    for (const role of ROLES) {
      const prompt = merged.prompts[role]
      if (prompt !== null && prompt !== undefined && (typeof prompt !== 'string' || prompt.trim() === '')) {
        errors.push({ path: `prompts.${role}`, message: 'must be null or a non-empty string' })
      }
    }
    for (const key of Object.keys(merged.prompts)) {
      if (!ROLES.includes(key)) errors.push({ path: `prompts.${key}`, message: 'unknown role' })
    }
  }
  const fallback = normalizeFallbackConfig(merged.fallback)
  if (fallback.ok !== true) {
    for (const error of fallback.errors) errors.push(error)
  } else {
    merged.fallback = fallback.fallback
  }
  // `integer`/`boolean` read merged top-level keys, so validate the nested
  // background block explicitly and merge it wholesale.
  const background = isPlainObject(merged.background) ? merged.background : {}
  const backgroundDefaults = defaultSettings().background
  const bg = { ...backgroundDefaults, ...background }
  if (bg.defaultMode !== 'foreground' && bg.defaultMode !== 'background') {
    errors.push({ path: 'background.defaultMode', message: "must be 'foreground' or 'background'" })
  }
  if (!Number.isInteger(bg.maxConcurrent) || bg.maxConcurrent < 0 || bg.maxConcurrent > 255) {
    errors.push({ path: 'background.maxConcurrent', message: 'must be an integer between 0 and 255 (0 disables the tool)' })
  }
  if (typeof bg.notifyOnComplete !== 'boolean') {
    errors.push({ path: 'background.notifyOnComplete', message: 'must be a boolean' })
  }
  if (!Number.isInteger(bg.completionMessageMaxChars) || bg.completionMessageMaxChars < 1000 || bg.completionMessageMaxChars > 200_000) {
    errors.push({ path: 'background.completionMessageMaxChars', message: 'must be an integer between 1000 and 200000' })
  }
  if (bg.completionDelivery !== 'steer' && bg.completionDelivery !== 'followup') {
    errors.push({ path: 'background.completionDelivery', message: "must be 'steer' or 'followup'" })
  }
  merged.background = {
    defaultMode: bg.defaultMode === 'foreground' || bg.defaultMode === 'background' ? bg.defaultMode : backgroundDefaults.defaultMode,
    maxConcurrent: Number.isInteger(bg.maxConcurrent) && bg.maxConcurrent >= 0 && bg.maxConcurrent <= 255 ? bg.maxConcurrent : backgroundDefaults.maxConcurrent,
    notifyOnComplete: typeof bg.notifyOnComplete === 'boolean' ? bg.notifyOnComplete : backgroundDefaults.notifyOnComplete,
    completionMessageMaxChars: Number.isInteger(bg.completionMessageMaxChars) && bg.completionMessageMaxChars >= 1000 && bg.completionMessageMaxChars <= 200_000 ? bg.completionMessageMaxChars : backgroundDefaults.completionMessageMaxChars,
    completionDelivery: bg.completionDelivery === 'followup' ? 'followup' : backgroundDefaults.completionDelivery,
  }
  if (!Array.isArray(merged.extraAllowedRoutes)) {
    errors.push({ path: 'extraAllowedRoutes', message: 'must be an array of { provider, model }' })
  } else {
    merged.extraAllowedRoutes.forEach((route, index) => {
      routeFields(route, `extraAllowedRoutes[${index}]`, errors)
    })
  }
  merged.agents = validateAgentsBlock(merged.agents, errors)
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, settings: merged }
}

/**
 * Read the settings document, falling back to defaults when absent or invalid.
 * @param {{ home?: string }} [options] - store root override
 * @returns {Promise<Record<string, unknown>>} validated settings document
 */
export async function loadSettings({ home } = {}) {
  const file = settingsFile(home)
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return defaultSettings()
    throw error
  }
  try {
    const parsed = JSON.parse(raw)
    const validated = validateConfig(isPlainObject(parsed) ? parsed : {})
    return validated.ok ? validated.settings : defaultSettings()
  } catch {
    return defaultSettings()
  }
}

/**
 * Atomically replace the settings document.
 * @param {unknown} settings - candidate document (validated first)
 * @param {{ home?: string }} [options] - store root override
 * @returns {Promise<Record<string, unknown>>} the validated document that was written
 * @throws {ConfigError} when the document is invalid
 */
export async function saveSettings(settings, { home } = {}) {
  const validated = validateConfig(settings)
  if (!validated.ok) throw new ConfigError('invalid council settings', validated.errors)
  const file = settingsFile(home)
  await mkdir(councilReviewDir(home), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, `${JSON.stringify(validated.settings, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
  return validated.settings
}

/**
 * Deep-merge a partial settings patch over the stored document and save it.
 * An invalid candidate is rejected as a whole: nothing is written.
 * @param {unknown} patch - partial settings document
 * @param {{ home?: string }} [options] - store root override
 * @returns {Promise<{ ok: true, settings: Record<string, unknown> } | { ok: false, errors: { path: string, message: string }[] }>}
 */
export async function patchSettings(patch, { home } = {}) {
  const base = await loadSettings({ home })
  const candidate = mergeSettings(base, isPlainObject(patch) ? patch : {})
  const validated = validateConfig(candidate)
  if (!validated.ok) return { ok: false, errors: validated.errors }
  const saved = await saveSettings(validated.settings, { home })
  return { ok: true, settings: saved }
}

/** Settings validation failure carrying field-level errors. */
export class ConfigError extends Error {
  /** @param {string} message @param {{ path: string, message: string }[]} [fields] */
  constructor(message, fields = []) {
    super(message)
    this.name = 'ConfigError'
    this.fields = fields
  }
}
