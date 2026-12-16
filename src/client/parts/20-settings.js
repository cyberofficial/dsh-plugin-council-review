/*
 * Council Review settings — browser half, part 20.
 *
 * Settings → Council Review. Renders every field of docs/CONTRACTS.md §1 and
 * saves through the plugin's own same-origin routes only:
 *
 *   GET  /config -> { config, defaults, catalog, allowedRoutes }
 *   POST /config   body { config: patch } -> { config, saved: true }
 *
 * The model pickers are fed entirely by the host `catalog` and constrained by
 * `allowedRoutes`; nothing about providers or models is hardcoded here.
 * Registered by the boot part through `registerCouncilSettings(ctx)`.
 */

css(`
.dshCouncilSettings{display:flex;flex-direction:column;gap:2px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}
.dshCouncilSettingsHead{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin:0 0 2px}
.dshCouncilSettingsTitle{margin:0;font-size:16px;font-weight:600}
.dshCouncilSettingsIntro{margin:2px 0 6px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary));opacity:.85}
.dshCouncilCell{display:flex;flex-direction:column;min-width:0}
.dshCouncilGrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:0 16px}
.dshCouncilFieldError{margin:2px 0 10px;font-size:12px;line-height:1.4;color:var(--dsw-alias-state-error-primary,var(--dsw-alias-label-primary))}
.dshCouncilFieldWarn{margin:2px 0 10px;font-size:12px;line-height:1.4;color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary)))}
.dshCouncilCheckRow{display:flex;align-items:flex-start;gap:8px;margin:4px 0 12px}
.dshCouncilCheckRow input{margin:2px 0 0;accent-color:var(--dsw-alias-brand-primary,var(--dsw-alias-label-primary))}
.dshCouncilCheckLabel{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary);cursor:pointer}
.dshCouncilRoleTable{display:flex;flex-direction:column;gap:0;margin:4px 0 6px}
.dshCouncilRoleHead,.dshCouncilRoleRow{display:grid;grid-template-columns:minmax(76px,96px) minmax(0,1.1fr) minmax(0,1.3fr) minmax(0,1fr);gap:8px;align-items:center}
.dshCouncilRoleHead{padding:0 0 4px;font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary));opacity:.8}
.dshCouncilRoleRow{padding:6px 0;border-top:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2))}
.dshCouncilRoleName{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);min-width:0;overflow-wrap:anywhere}
.dshCouncilRoleNote{grid-column:1 / -1;margin:0}
.dshCouncilPromptCard{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:10px 12px;margin:0 0 10px;background:var(--dsw-alias-bg-layer-1)}
.dshCouncilPromptHead{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin:0 0 6px}
.dshCouncilPromptName{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}
.dshCouncilInline{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dshCouncilRouteRow{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1.3fr) auto;gap:8px;align-items:center;padding:4px 0}
.dshCouncilRouteName{font-size:12px;font-family:var(--ds-font-family-code,monospace);color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.dshCouncilFallbackRow{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:3px 0}
.dshCouncilFallbackRow .dshCouncilRouteName{flex:1 1 190px}
.dshCouncilSubhead{margin:10px 0 4px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary)}
.dshCouncilRouteList{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:0}
.dshCouncilRouteAdd{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:8px 0 10px}
.dshCouncilSettingsRow{margin:0 0 4px}
.dshCouncilSettingsActions{position:sticky;bottom:0;z-index:1;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 0;margin-top:4px;background:var(--dsw-alias-bg-layer-1);border-top:1px solid var(--dsw-alias-border-l2)}
.dshCouncilSaveStatus{display:flex;align-items:center;min-height:18px;font-size:12px;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary))}
.dshCouncilSaveStatusError{color:var(--dsw-alias-state-error-primary,var(--dsw-alias-label-primary))}
.dshCouncilAlert{margin:8px 0;padding:8px 10px;border:1px solid var(--dsw-alias-state-error-primary,var(--dsw-alias-border-l2));border-radius:8px;font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary,var(--dsw-alias-label-primary))}
.dshCouncilAlertList{margin:6px 0 0;padding-left:18px;font-size:12px;line-height:1.5}
.dshCouncilNotice{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dshCouncilTabs{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:4px;flex-wrap:wrap;padding:6px 0;margin:0 0 10px;background:var(--dsw-alias-bg-layer-1);border-bottom:1px solid var(--dsw-alias-border-l2)}
.dshCouncilTab{position:relative;display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border:1px solid transparent;border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary));font:inherit;font-size:13px;line-height:1.4;cursor:pointer}
.dshCouncilTab:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2)}
.dshCouncilTab:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,var(--dsw-alias-label-primary));outline-offset:2px}
.dshCouncilTabActive{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-border-l2);font-weight:600}
.dshCouncilTabError{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-error-primary,var(--dsw-alias-label-primary));flex:0 0 auto}
.dshCouncilTabPanel{display:flex;flex-direction:column;gap:2px}
.dshCouncilTabPanel[hidden]{display:none}
`)

/** Fixed role order shared by model overrides and prompts. */
const COUNCIL_SETTINGS_ROLES = ['lead', 'reviewer', 'security', 'compiler', 'worker']

/** Display name per role. */
const COUNCIL_SETTINGS_ROLE_LABELS = {
  lead: 'Lead',
  reviewer: 'Reviewer',
  security: 'Security reviewer',
  compiler: 'Compiler',
  worker: 'Worker',
}

/** Settings tabs, in tab-bar order. Every panel stays mounted; only `hidden` toggles. */
const COUNCIL_SETTINGS_TABS = [
  { id: 'general', label: 'General' },
  { id: 'agents', label: 'Agents' },
  { id: 'models', label: 'Models' },
  { id: 'runtime', label: 'Runtime' },
  { id: 'prompts', label: 'Prompts' },
]

/**
 * Which tab owns a validation-error key. Prefix rules cover the nested keys
 * (`roleModels.lead`, `agents.custom.0.name`, `fallback.routes`); any key the
 * host or the client invents later falls back to General.
 * @param {string} key - error key from councilSettingsValidate or the server.
 * @returns {string} tab id.
 */
function councilSettingsTabForField(key) {
  if (typeof key !== 'string') return 'general'
  if (key.indexOf('agents') === 0) return 'agents'
  if (key.indexOf('roleModels') === 0 || key === 'extraAllowedRoutes') return 'models'
  if (key.indexOf('prompts') === 0) return 'prompts'
  if (key.indexOf('fallback') === 0 || key.indexOf('background') === 0) return 'runtime'
  return 'general'
}

/**
 * First tab (in bar order) that owns a validation error.
 * @param {object} errors - error map keyed by field.
 * @returns {string|null} tab id, or null when there is no error.
 */
function councilSettingsFirstErrorTab(errors) {
  if (errors === null || errors === undefined || typeof errors !== 'object') return null
  const owned = {}
  Object.keys(errors).forEach(key => { owned[councilSettingsTabForField(key)] = true })
  const match = COUNCIL_SETTINGS_TABS.filter(tab => owned[tab.id] === true)[0]
  return match === undefined ? null : match.id
}

/** Shipped default seat agents, used only when GET /config sends no `defaultAgents`. */
const COUNCIL_SETTINGS_DEFAULT_AGENTS_FALLBACK = [
  { id: 'correctness', name: 'Correctness', brief: 'Logic errors, edge cases and incorrect results.' },
  { id: 'compatibility', name: 'Compatibility', brief: 'Backward compatibility and behaviour changes for existing callers.' },
  { id: 'tests', name: 'Tests', brief: 'Missing, weak or misleading test coverage.' },
  { id: 'maintenance', name: 'Maintenance', brief: 'Readability, structure and long-term maintainability.' },
  { id: 'performance', name: 'Performance', brief: 'Hot paths, unnecessary work and scaling risks.' },
  { id: 'api-design', name: 'Api Design', brief: 'Public API shape, naming and contract clarity.' },
  { id: 'data-handling', name: 'Data Handling', brief: 'Persistence, validation and data-loss risks.' },
]

/** Host-side agent id contract: stable lowercase slugs, one namespace with the defaults. */
const COUNCIL_SETTINGS_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/
/** Host-side cap on custom agents. */
const COUNCIL_SETTINGS_AGENT_LIMIT = 32
const COUNCIL_SETTINGS_AGENT_NAME_MAX = 60
const COUNCIL_SETTINGS_AGENT_BRIEF_MAX = 2000

/**
 * Default seat-agent catalogue out of GET /config `defaultAgents`.
 * @returns {Array<{id: string, name: string, brief: string}>}
 */
function councilSettingsDefaultAgents(payload) {
  const raw = councilSettingsIsObject(payload) ? payload.defaultAgents : null
  const list = []
  if (Array.isArray(raw)) {
    raw.forEach(item => {
      if (!councilSettingsIsObject(item) || typeof item.id !== 'string' || item.id === '') return
      list.push({
        id: item.id,
        name: typeof item.name === 'string' && item.name !== '' ? item.name : item.id,
        brief: typeof item.brief === 'string' ? item.brief : '',
      })
    })
  }
  return list.length > 0 ? list : COUNCIL_SETTINGS_DEFAULT_AGENTS_FALLBACK.slice()
}

/** One custom-agent model override, or null to inherit the reviewer route. */
function councilSettingsNormalizeAgentModel(raw) {
  if (!councilSettingsIsObject(raw)) return null
  const provider = typeof raw.provider === 'string' ? raw.provider : ''
  const model = typeof raw.model === 'string' ? raw.model : ''
  if (provider === '' || model === '') return null
  const effort = typeof raw.reasoningEffort === 'string' && raw.reasoningEffort !== '' ? raw.reasoningEffort : null
  return { provider, model, reasoningEffort: effort }
}

/**
 * Normalize `agents` = { defaults: { <area id>: boolean }, custom: [...] }.
 * Missing default keys become true; unknown keys are dropped (the host rejects
 * them, and the UI only ever edits the shipped ids).
 */
function councilSettingsNormalizeAgents(raw, payload) {
  const ids = councilSettingsDefaultAgents(payload).map(agent => agent.id)
  const defaults = {}
  ids.forEach(id => { defaults[id] = true })
  const custom = []
  const source = councilSettingsIsObject(raw) ? raw : {}
  const rawDefaults = councilSettingsIsObject(source.defaults) ? source.defaults : {}
  ids.forEach(id => {
    if (typeof rawDefaults[id] === 'boolean') defaults[id] = rawDefaults[id]
  })
  const rawCustom = Array.isArray(source.custom) ? source.custom : []
  rawCustom.forEach(item => {
    if (!councilSettingsIsObject(item)) return
    custom.push({
      id: typeof item.id === 'string' ? item.id : '',
      name: typeof item.name === 'string' ? item.name : '',
      brief: typeof item.brief === 'string' ? item.brief : '',
      model: councilSettingsNormalizeAgentModel(item.model),
      enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
    })
  })
  return { defaults, custom }
}

/** Slug used to mint a custom agent id from its display name. */
function councilSettingsAgentSlug(value) {
  const slug = String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return slug === '' ? 'agent' : slug
}


/** Review mode choices, mirroring CONTRACTS §1. */
const COUNCIL_SETTINGS_MODES = [
  ['auto', 'Auto — infer from the request'],
  ['proposal', 'Proposal — review a written proposal'],
  ['code', 'Code — review a code change'],
  ['qa', 'QA — review tests and QA evidence'],
]

/** Reasoning-effort choices for council children, mirroring CONTRACTS §1. */
const COUNCIL_SETTINGS_CHILD_EFFORTS = [
  ['inherit', 'Inherit active effort'],
  ['off', 'Off — fastest'],
  ['low', 'Low'],
  ['medium', 'Medium'],
  ['high', 'High'],
  ['xhigh', 'Extra high'],
  ['max', 'Max — deepest and slowest'],
]

/** Code review style choices, mirroring CONTRACTS §1. */
const COUNCIL_SETTINGS_CODE_REVIEW = [
  ['patch', 'Patch — read-only, return a unified diff'],
  ['apply', 'Apply — write only inside authorized paths'],
]

/** Scalar settings rendered as number inputs. */
const COUNCIL_SETTINGS_NUMBERS = [
  { key: 'minSeats', label: 'Minimum seats', min: 3, max: 99, hint: 'Odd number, at least 3. The smallest council the lead may assemble.' },
  { key: 'maxSeats', label: 'Maximum seats', min: 3, max: 99, hint: 'Odd number, at least the minimum. The largest council the lead may assemble.' },
  { key: 'defaultSeats', label: 'Default seats', min: 0, max: 99, hint: '0 = let the lead choose an odd size inside the min/max range.' },
  { key: 'securityWeight', label: 'Security seat weight', min: 2, max: 3, hint: 'Weight of the single security seat, 2 to 3 (default 2). Every other seat weighs 1. The 75% approval lock itself is fixed by the spec, not configurable.' },
  { key: 'maxRounds', label: 'Maximum rounds', min: 0, max: 10, hint: '0 = the lead decides (auto). 1 = single review. 2-10 = review and revision collaboration loop.' },
  { key: 'concurrency', label: 'Concurrent reviewers', min: 1, max: 99, hint: 'Reviewer activations in flight at once; at most the maximum seat count.' },
  { key: 'noProgressRounds', label: 'No-progress round limit', min: 0, max: 10, hint: 'Consecutive rounds without revision progress before the run stops.' },
]

/** Top-level scalar keys compared for the save patch and dirty state. */
const COUNCIL_SETTINGS_SCALARS = [
  'minSeats', 'maxSeats', 'defaultSeats', 'securityWeight', 'securitySeatRequired', 'maxRounds', 'concurrency',
  'noProgressRounds', 'childReasoningEffort',
  'defaultMode', 'codeReviewDefault', 'requireAuthorizedPaths',
]

/**
 * Last-resort defaults, used only when the host sends neither a saved value nor
 * a `defaults` entry. The host owns the real defaults; these mirror CONTRACTS §1.
 */
const COUNCIL_SETTINGS_CLIENT_DEFAULTS = {
  minSeats: 3,
  maxSeats: 7,
  defaultSeats: 0,
  securityWeight: 2,
  securitySeatRequired: true,
  maxRounds: 1,
  concurrency: 3,
  noProgressRounds: 1,
  childReasoningEffort: 'inherit',
  defaultMode: 'auto',
  codeReviewDefault: 'patch',
  requireAuthorizedPaths: true,
  // Mirrors CONTRACTS §1: off unless the user configures it.
  fallback: {
    enabled: false,
    routes: [],
    perRole: { lead: null, reviewer: null, security: null, compiler: null, worker: null },
    loop: false,
    maxSwitches: 6,
    maxRunSwitches: 60,
    timeLimitSeconds: 0,
    delayMs: 1500,
    sticky: 'run',
  },
  background: {
    defaultMode: 'foreground',
    maxConcurrent: 64,
    notifyOnComplete: true,
    completionMessageMaxChars: 20000,
    completionDelivery: 'steer',
  },
}

/**
 * Placeholder names derived from CONTRACTS §4, shown only when the host sends
 * no prompt placeholder metadata. Labelled as expected inputs, never as fact.
 */
const COUNCIL_SETTINGS_FALLBACK_PLACEHOLDERS = {
  lead: [
    'runId', 'mode', 'revisionId', 'minSeats', 'maxSeats', 'defaultSeats', 'maxRounds', 'reviewAreas',
    'roundsPolicy', 'outcome', 'acceptanceCriteria', 'focus', 'authorizedPaths', 'workingDirectory',
    'editPolicy', 'revision', 'proposal', 'diff',
  ],
  reviewer: ['revision', 'round', 'seat', 'area', 'brief'],
  security: ['revision', 'round', 'seat', 'area', 'brief'],
  compiler: ['revision', 'round', 'seats', 'votes', 'findings'],
  worker: ['revision', 'round', 'brief', 'authorizedPaths', 'findings'],
}

/** Normalize one fallback route object (provider/model/optional effort). */
function councilSettingsNormalizeFallbackRoute(value) {
  if (councilSettingsIsObject(value) !== true) return null
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (provider === '' || model === '') return null
  const effort = typeof value.reasoningEffort === 'string' ? value.reasoningEffort.trim() : ''
  return Object.assign({ provider, model }, effort === '' ? {} : { reasoningEffort: effort })
}

/** Normalize the CONTRACTS §1 `background` block for the form. */
function councilSettingsNormalizeBackground(raw, defaults) {
  const base = COUNCIL_SETTINGS_CLIENT_DEFAULTS.background
  const source = councilSettingsIsObject(raw) ? raw : councilSettingsIsObject(defaults) ? defaults : {}
  return {
    defaultMode: source.defaultMode === 'background' || source.defaultMode === 'foreground' ? source.defaultMode : base.defaultMode,
    maxConcurrent: Number.isInteger(source.maxConcurrent) && source.maxConcurrent >= 0 && source.maxConcurrent <= 255 ? source.maxConcurrent : base.maxConcurrent,
    notifyOnComplete: typeof source.notifyOnComplete === 'boolean' ? source.notifyOnComplete : base.notifyOnComplete,
    completionMessageMaxChars: Number.isInteger(source.completionMessageMaxChars) ? source.completionMessageMaxChars : base.completionMessageMaxChars,
    completionDelivery: source.completionDelivery === 'followup' ? 'followup' : base.completionDelivery,
  }
}

/** Normalize the CONTRACTS §1 `fallback` block for the form. */
function councilSettingsNormalizeFallback(raw, defaults) {
  const base = COUNCIL_SETTINGS_CLIENT_DEFAULTS.fallback
  const source = councilSettingsIsObject(raw) ? raw : councilSettingsIsObject(defaults) ? defaults : {}
  const pick = key => {
    if (typeof source[key] === typeof base[key]) return source[key]
    return base[key]
  }
  const routes = Array.isArray(source.routes)
    ? source.routes.map(councilSettingsNormalizeFallbackRoute).filter(route => route !== null)
    : []
  const perRole = {}
  COUNCIL_SETTINGS_ROLES.forEach(role => {
    const chain = councilSettingsIsObject(source.perRole) ? source.perRole[role] : null
    perRole[role] = Array.isArray(chain)
      ? chain.map(councilSettingsNormalizeFallbackRoute).filter(route => route !== null)
      : null
  })
  return {
    enabled: pick('enabled'),
    routes,
    perRole,
    loop: pick('loop'),
    maxSwitches: pick('maxSwitches'),
    maxRunSwitches: pick('maxRunSwitches'),
    timeLimitSeconds: pick('timeLimitSeconds'),
    delayMs: pick('delayMs'),
    sticky: pick('sticky') === 'step' ? 'step' : 'run',
  }
}

/** @returns {boolean} whether a value is a non-null, non-array object. */
function councilSettingsIsObject(value) {
  return value !== null && typeof value === 'object' && Array.isArray(value) === false
}

/** @returns {string} stable JSON used for comparisons only. */
function councilSettingsJson(value) {
  return JSON.stringify(value)
}

/** The saved settings document out of a GET /config payload. */
function councilSettingsConfigSource(payload) {
  if (!councilSettingsIsObject(payload)) return {}
  if (councilSettingsIsObject(payload.config)) return payload.config
  return payload
}

/** The shipped defaults document out of a GET /config payload. */
function councilSettingsDefaultsSource(payload) {
  if (!councilSettingsIsObject(payload)) return {}
  const defaults = payload.defaults
  if (!councilSettingsIsObject(defaults)) return {}
  if (councilSettingsIsObject(defaults.config)) return defaults.config
  return defaults
}

/**
 * Normalize one route override.
 * @returns {{provider: string, model: string, reasoningEffort: string|null}|null}
 */
function councilSettingsNormalizeRoute(route) {
  if (!councilSettingsIsObject(route)) return null
  const provider = typeof route.provider === 'string' ? route.provider : ''
  const model = typeof route.model === 'string' ? route.model : ''
  if (provider === '' && model === '') return null
  const effort = typeof route.reasoningEffort === 'string' && route.reasoningEffort !== '' ? route.reasoningEffort : null
  return { provider, model, reasoningEffort: effort }
}

/**
 * Normalize GET /config into the shape the form edits: every CONTRACTS §1 field
 * present, nested role/prompt maps keyed by the fixed role order.
 */
function councilSettingsNormalizeConfig(payload) {
  const raw = councilSettingsConfigSource(payload)
  const defaults = councilSettingsDefaultsSource(payload)
  const fallback = COUNCIL_SETTINGS_CLIENT_DEFAULTS
  const pickNumber = key => {
    if (typeof raw[key] === 'number' && Number.isFinite(raw[key])) return raw[key]
    if (typeof defaults[key] === 'number' && Number.isFinite(defaults[key])) return defaults[key]
    return fallback[key]
  }
  const pickChoice = (key, choices) => {
    if (typeof raw[key] === 'string' && choices.some(choice => choice[0] === raw[key])) return raw[key]
    if (typeof defaults[key] === 'string' && choices.some(choice => choice[0] === defaults[key])) return defaults[key]
    return fallback[key]
  }
  const pickBoolean = key => {
    if (typeof raw[key] === 'boolean') return raw[key]
    if (typeof defaults[key] === 'boolean') return defaults[key]
    return fallback[key]
  }
  const rawRoleModels = councilSettingsIsObject(raw.roleModels) ? raw.roleModels : {}
  const defaultRoleModels = councilSettingsIsObject(defaults.roleModels) ? defaults.roleModels : {}
  const rawPrompts = councilSettingsIsObject(raw.prompts) ? raw.prompts : {}
  const roleModels = {}
  const prompts = {}
  COUNCIL_SETTINGS_ROLES.forEach(role => {
    const source = rawRoleModels[role] !== undefined ? rawRoleModels[role] : defaultRoleModels[role]
    roleModels[role] = councilSettingsNormalizeRoute(source)
    prompts[role] = typeof rawPrompts[role] === 'string' && rawPrompts[role] !== '' ? rawPrompts[role] : null
  })
  const rawRoutes = Array.isArray(raw.extraAllowedRoutes)
    ? raw.extraAllowedRoutes
    : (Array.isArray(defaults.extraAllowedRoutes) ? defaults.extraAllowedRoutes : [])
  const extraAllowedRoutes = []
  rawRoutes.forEach(item => {
    const route = councilSettingsNormalizeRoute(item)
    if (route !== null && route.provider !== '' && route.model !== '') {
      extraAllowedRoutes.push({ provider: route.provider, model: route.model })
    }
  })
  return {
    minSeats: pickNumber('minSeats'),
    maxSeats: pickNumber('maxSeats'),
    defaultSeats: pickNumber('defaultSeats'),
    securityWeight: pickNumber('securityWeight'),
    securitySeatRequired: pickBoolean('securitySeatRequired'),
    maxRounds: pickNumber('maxRounds'),
    concurrency: pickNumber('concurrency'),
    noProgressRounds: pickNumber('noProgressRounds'),
    childReasoningEffort: pickChoice('childReasoningEffort', COUNCIL_SETTINGS_CHILD_EFFORTS),
    defaultMode: pickChoice('defaultMode', COUNCIL_SETTINGS_MODES),
    codeReviewDefault: pickChoice('codeReviewDefault', COUNCIL_SETTINGS_CODE_REVIEW),
    requireAuthorizedPaths: pickBoolean('requireAuthorizedPaths'),
    roleModels,
    prompts,
    extraAllowedRoutes,
    fallback: councilSettingsNormalizeFallback(raw.fallback, defaults.fallback),
    background: councilSettingsNormalizeBackground(raw.background, defaults.background),
    agents: councilSettingsNormalizeAgents(raw.agents !== undefined ? raw.agents : defaults.agents, payload),
  }
}

/** Shipped prompt text per role out of GET /config `defaults.prompts`. */
function councilSettingsShippedPrompts(payload) {
  const defaults = councilSettingsDefaultsSource(payload)
  return councilSettingsIsObject(defaults.prompts) ? defaults.prompts : {}
}

/**
 * Host-provided prompt placeholder names per role, when the host sends them.
 * Accepts `promptsPlaceholders` or `promptPlaceholders`, at the payload root or
 * inside `defaults`, as `role: string[]` or `role: { placeholders: string[] }`.
 * @returns {object|null} role -> string[] map, or null when absent.
 */
function councilSettingsPlaceholderMap(payload) {
  const candidates = []
  if (councilSettingsIsObject(payload)) {
    candidates.push(payload.promptsPlaceholders, payload.promptPlaceholders)
    if (councilSettingsIsObject(payload.defaults)) {
      candidates.push(payload.defaults.promptsPlaceholders, payload.defaults.promptPlaceholders)
    }
  }
  for (const candidate of candidates) {
    if (!councilSettingsIsObject(candidate)) continue
    const map = {}
    let found = false
    COUNCIL_SETTINGS_ROLES.forEach(role => {
      const value = candidate[role]
      const list = Array.isArray(value)
        ? value
        : (councilSettingsIsObject(value) && Array.isArray(value.placeholders) ? value.placeholders : null)
      if (list === null || list.length === 0) return
      const names = []
      list.forEach(item => {
        if (typeof item === 'string' && item !== '') names.push(item)
        else if (councilSettingsIsObject(item) && typeof item.name === 'string' && item.name !== '') names.push(item.name)
      })
      if (names.length > 0) {
        map[role] = names
        found = true
      }
    })
    if (found) return map
  }
  return null
}

/** Normalize the host model catalog into [{ provider, name, models: [...] }]. */
function councilSettingsCatalogEntries(payload) {
  const raw = councilSettingsIsObject(payload) ? payload.catalog : null
  const entries = []
  if (Array.isArray(raw)) {
    raw.forEach(item => {
      if (!councilSettingsIsObject(item) || typeof item.provider !== 'string' || item.provider === '') return
      entries.push({
        provider: item.provider,
        name: typeof item.name === 'string' ? item.name : '',
        models: Array.isArray(item.models) ? item.models : [],
      })
    })
    return entries
  }
  if (councilSettingsIsObject(raw)) {
    Object.keys(raw).forEach(provider => {
      if (provider === '') return
      const entry = raw[provider]
      entries.push({
        provider,
        name: councilSettingsIsObject(entry) && typeof entry.name === 'string' ? entry.name : '',
        models: councilSettingsIsObject(entry) && Array.isArray(entry.models) ? entry.models : [],
      })
    })
  }
  return entries
}

/** Normalize one catalog entry's models into [{ model, name, reasoningEfforts }]. */
function councilSettingsEntryModels(entry) {
  if (!councilSettingsIsObject(entry) || !Array.isArray(entry.models)) return []
  const models = []
  entry.models.forEach(item => {
    if (typeof item === 'string' && item !== '') {
      models.push({ model: item, name: '', reasoningEfforts: [] })
      return
    }
    if (!councilSettingsIsObject(item) || typeof item.model !== 'string' || item.model === '') return
    models.push({
      model: item.model,
      name: typeof item.name === 'string' ? item.name : '',
      reasoningEfforts: Array.isArray(item.reasoningEfforts) ? item.reasoningEfforts : [],
    })
  })
  return models
}

/** Catalog models of one provider. */
function councilSettingsModelsFor(catalog, provider) {
  for (const entry of catalog) {
    if (entry.provider === provider) return councilSettingsEntryModels(entry)
  }
  return []
}

/** Reasoning-effort choices of one catalog model, as [{ value, label }]. */
function councilSettingsEffortsFor(catalog, provider, modelId) {
  const models = councilSettingsModelsFor(catalog, provider)
  const seen = {}
  const choices = []
  for (const model of models) {
    if (model.model !== modelId) continue
    model.reasoningEfforts.forEach(item => {
      let value = ''
      let label = ''
      if (typeof item === 'string') {
        value = item
        label = item
      } else if (councilSettingsIsObject(item)) {
        const rawValue = item.value !== undefined ? item.value : (item.id !== undefined ? item.id : item.name)
        if (typeof rawValue === 'string') value = rawValue
        const rawLabel = item.name !== undefined ? item.name : (item.label !== undefined ? item.label : rawValue)
        if (typeof rawLabel === 'string') label = rawLabel
      }
      if (value === '' || seen[value] === true) return
      seen[value] = true
      choices.push({ value, label: label === '' ? value : label })
    })
    break
  }
  return choices
}

/**
 * Authorized provider/model pairs from GET /config `allowedRoutes`.
 * @returns {Set<string>|null} null when the host has no route policy.
 */
function councilSettingsAllowedRoutes(payload) {
  const raw = councilSettingsIsObject(payload) ? payload.allowedRoutes : null
  if (!Array.isArray(raw)) return null
  const allowed = new Set()
  raw.forEach(item => {
    if (typeof item === 'string' && item.indexOf('/') !== -1) allowed.add(item)
    else if (councilSettingsIsObject(item) && typeof item.provider === 'string' && typeof item.model === 'string') {
      allowed.add(item.provider + '/' + item.model)
    }
  })
  return allowed
}

/** Catalog models of a provider that the session is allowed to use. */
function councilSettingsPermittedModels(catalog, allowed, provider) {
  const models = councilSettingsModelsFor(catalog, provider)
  if (allowed === null) return models
  return models.filter(model => allowed.has(provider + '/' + model.model))
}

/** Provider select choices, filtered by allowedRoutes unless the saved route needs showing. */
function councilSettingsProviderChoices(catalog, allowed, currentProvider) {
  const choices = []
  const seen = {}
  catalog.forEach(entry => {
    if (seen[entry.provider] === true) return
    seen[entry.provider] = true
    const permitted = allowed === null ? councilSettingsEntryModels(entry) : councilSettingsPermittedModels(catalog, allowed, entry.provider)
    if (allowed !== null && permitted.length === 0 && entry.provider !== currentProvider) return
    const label = entry.name !== '' && entry.name !== entry.provider ? entry.provider + ' — ' + entry.name : entry.provider
    choices.push({ value: entry.provider, label: permitted.length === 0 ? label + ' (no authorized models)' : label })
  })
  if (currentProvider !== '' && seen[currentProvider] !== true) {
    choices.push({ value: currentProvider, label: currentProvider + ' (not in catalog)' })
  }
  return choices
}

/**
 * Validate the draft before POSTing. Blocks real errors; routes inherited from
 * the saved config only warn, so an old unauthorized override cannot freeze
 * unrelated saves.
 * @returns {{errors: object, warnings: object, errorCount: number}}
 */
function councilSettingsValidate(draft, payload, baseline) {
  const errors = {}
  const warnings = {}
  const fail = (key, message) => { errors[key] = message }
  const warn = (key, message) => { warnings[key] = message }
  const isInt = value => typeof value === 'number' && Number.isInteger(value)

  const minSeatsOk = isInt(draft.minSeats) && draft.minSeats >= 3 && draft.minSeats % 2 === 1
  if (!minSeatsOk) fail('minSeats', 'Minimum seats must be an odd whole number, 3 or more.')
  if (!isInt(draft.maxSeats) || draft.maxSeats % 2 !== 1) fail('maxSeats', 'Maximum seats must be an odd whole number.')
  else if (minSeatsOk && draft.maxSeats < draft.minSeats) fail('maxSeats', 'Maximum seats must be at least the minimum (' + String(draft.minSeats) + ').')
  if (!isInt(draft.defaultSeats) || draft.defaultSeats < 0) fail('defaultSeats', 'Default seats must be 0 (auto) or a whole number.')
  else if (draft.defaultSeats > 0) {
    const inside = minSeatsOk && isInt(draft.maxSeats) && draft.defaultSeats >= draft.minSeats && draft.defaultSeats <= draft.maxSeats
    if (!inside || draft.defaultSeats % 2 === 0) fail('defaultSeats', 'Default seats must be 0 (auto) or an odd size inside the min/max range.')
  }
  if (!isInt(draft.securityWeight) || draft.securityWeight < 2 || draft.securityWeight > 3) fail('securityWeight', 'Security seat weight must be a whole number from 2 to 3.')
  if (typeof draft.securitySeatRequired !== 'boolean') fail('securitySeatRequired', 'Security seat must be on or off.')
  if (!isInt(draft.maxRounds) || draft.maxRounds < 0 || draft.maxRounds > 10) fail('maxRounds', 'Maximum rounds must be a whole number from 0 to 10 (0 = auto).')
  if (!isInt(draft.concurrency) || draft.concurrency < 1) fail('concurrency', 'Concurrency must be a whole number, 1 or more.')
  else if (isInt(draft.maxSeats) && draft.concurrency > draft.maxSeats) fail('concurrency', 'Concurrency cannot exceed the maximum seat count (' + String(draft.maxSeats) + ').')
  if (!isInt(draft.noProgressRounds) || draft.noProgressRounds < 0) fail('noProgressRounds', 'No-progress rounds must be a whole number, 0 or more.')
  else if (isInt(draft.maxRounds) && draft.maxRounds !== 0 && draft.noProgressRounds > draft.maxRounds) fail('noProgressRounds', 'No-progress rounds cannot exceed the maximum rounds (' + String(draft.maxRounds) + ').')
  if (!COUNCIL_SETTINGS_CHILD_EFFORTS.some(choice => choice[0] === draft.childReasoningEffort)) fail('childReasoningEffort', 'Choose a valid reasoning effort for council children.')
  if (!COUNCIL_SETTINGS_MODES.some(choice => choice[0] === draft.defaultMode)) fail('defaultMode', 'Choose a valid default review mode.')
  if (!COUNCIL_SETTINGS_CODE_REVIEW.some(choice => choice[0] === draft.codeReviewDefault)) fail('codeReviewDefault', 'Choose patch or apply for the code review default.')
  if (typeof draft.requireAuthorizedPaths !== 'boolean') fail('requireAuthorizedPaths', 'Require authorized paths must be on or off.')

  const catalog = councilSettingsCatalogEntries(payload)
  const allowed = councilSettingsAllowedRoutes(payload)
  COUNCIL_SETTINGS_ROLES.forEach(role => {
    const route = draft.roleModels[role]
    if (route === null || route === undefined) return
    const key = 'roleModels.' + role
    const previous = baseline.roleModels[role]
    const changed = councilSettingsJson(route) !== councilSettingsJson(previous)
    const report = changed ? fail : warn
    if (route.provider === '' || route.model === '') {
      report(key, 'Provider and model must be supplied together; choose both or Inherit active model.')
      return
    }
    if (allowed !== null && allowed.has(route.provider + '/' + route.model) === false) {
      report(key, 'This route is not authorized for the current session (allowed routes). Choose a permitted model or Inherit active model.')
      return
    }
    const catalogModels = councilSettingsModelsFor(catalog, route.provider)
    if (catalogModels.length === 0) warn(key, 'This provider is not in the live model catalog; the host may reject it.')
    else if (!catalogModels.some(model => model.model === route.model)) warn(key, 'This model is not in the live catalog; the host may reject it.')
  })

  // Seat agents: shipped defaults are booleans, custom agents are a bounded list
  // with host-validated ids, names, briefs, enabled flags and optional routes.
  const defaultAgents = councilSettingsDefaultAgents(payload)
  const defaultAgentIds = {}
  defaultAgents.forEach(agent => { defaultAgentIds[agent.id] = true })
  const agents = councilSettingsIsObject(draft.agents) ? draft.agents : { defaults: {}, custom: [] }
  const agentDefaults = councilSettingsIsObject(agents.defaults) ? agents.defaults : {}
  Object.keys(agentDefaults).forEach(id => {
    const key = 'agents.defaults.' + id
    if (defaultAgentIds[id] !== true) {
      fail(key, 'Unknown default agent id "' + id + '".')
      return
    }
    if (typeof agentDefaults[id] !== 'boolean') fail(key, 'Default agent "' + id + '" must be on or off.')
  })
  defaultAgents.forEach(agent => {
    if (typeof agentDefaults[agent.id] !== 'boolean') fail('agents.defaults.' + agent.id, 'Default agent "' + agent.id + '" must be on or off.')
  })
  if (!Array.isArray(agents.custom)) fail('agents.custom', 'Custom agents must be a list.')
  const customAgents = Array.isArray(agents.custom) ? agents.custom : []
  if (customAgents.length > COUNCIL_SETTINGS_AGENT_LIMIT) {
    fail('agents.custom', 'At most ' + String(COUNCIL_SETTINGS_AGENT_LIMIT) + ' custom agents are allowed.')
  }
  const agentIds = {}
  const agentNames = {}
  customAgents.forEach((agent, index) => {
    const scope = 'agents.custom[' + String(index) + ']'
    if (!councilSettingsIsObject(agent)) {
      fail(scope, 'A custom agent must be an object.')
      return
    }
    if (typeof agent.id !== 'string' || COUNCIL_SETTINGS_AGENT_ID_PATTERN.test(agent.id) === false) {
      fail(scope + '.id', 'Agent id must be a lowercase slug of letters, digits and dashes.')
    } else if (agentIds[agent.id] === true) {
      fail(scope + '.id', 'Duplicate agent id "' + agent.id + '".')
    } else if (defaultAgentIds[agent.id] === true) {
      fail(scope + '.id', 'Agent id "' + agent.id + '" is reserved by a shipped default agent.')
    }
    if (typeof agent.id === 'string') agentIds[agent.id] = true
    const name = typeof agent.name === 'string' ? agent.name : ''
    if (name.length < 1 || name.length > COUNCIL_SETTINGS_AGENT_NAME_MAX) {
      fail(scope + '.name', 'Agent name must be 1 to ' + String(COUNCIL_SETTINGS_AGENT_NAME_MAX) + ' characters.')
    } else {
      const normalizedName = name.toLowerCase()
      if (agentNames[normalizedName] === true) fail(scope + '.name', 'Duplicate agent name "' + name + '"; names are case-insensitive.')
      agentNames[normalizedName] = true
    }
    const brief = typeof agent.brief === 'string' ? agent.brief : ''
    if (brief.length < 1 || brief.length > COUNCIL_SETTINGS_AGENT_BRIEF_MAX) {
      fail(scope + '.brief', 'Agent brief must be 1 to ' + String(COUNCIL_SETTINGS_AGENT_BRIEF_MAX) + ' characters.')
    }
    if (typeof agent.enabled !== 'boolean') fail(scope + '.enabled', 'Agent enabled must be on or off.')
    if (agent.model !== null && agent.model !== undefined) {
      if (!councilSettingsIsObject(agent.model) || typeof agent.model.provider !== 'string' || agent.model.provider === ''
        || typeof agent.model.model !== 'string' || agent.model.model === '') {
        fail(scope + '.model', 'Agent model needs both a provider and a model, or leave it empty to inherit the reviewer route.')
      } else {
        const agentModels = councilSettingsModelsFor(catalog, agent.model.provider)
        if (agentModels.length === 0) warn(scope + '.model', 'This provider is not in the live model catalog; the host may reject it.')
        else if (agentModels.some(model => model.model === agent.model.model) === false) warn(scope + '.model', 'This model is not in the live catalog; the host may reject it.')
      }
    }
  })

  const routeKeys = {}
  const routeErrors = []
  draft.extraAllowedRoutes.forEach((route, index) => {
    if (!councilSettingsIsObject(route) || typeof route.provider !== 'string' || route.provider === '' || typeof route.model !== 'string' || route.model === '') {
      routeErrors.push('Extra route ' + String(index + 1) + ' needs a provider and a model.')
      return
    }
    const key = route.provider + '/' + route.model
    if (routeKeys[key] === true) routeErrors.push('Extra route ' + String(index + 1) + ' duplicates ' + key + '.')
    routeKeys[key] = true
  })
  if (routeErrors.length > 0) fail('extraAllowedRoutes', routeErrors[0])

  const fallback = councilSettingsIsObject(draft.fallback) ? draft.fallback : COUNCIL_SETTINGS_CLIENT_DEFAULTS.fallback
  if (typeof fallback.enabled !== 'boolean' || typeof fallback.loop !== 'boolean') {
    fail('fallback', 'Fallback must be on or off.')
  } else if (fallback.enabled === true) {
    const configured = Array.isArray(fallback.routes) && fallback.routes.length > 0
      || Object.keys(fallback.perRole || {}).some(role => Array.isArray(fallback.perRole[role]) && fallback.perRole[role].length > 0)
    if (!configured) fail('fallback', 'Fallback is on but no fallback route is configured. Add at least one route, or turn fallback off.')
  }
  const fallbackNumbers = [
    ['maxSwitches', 1, 50, 'switches per step'],
    ['maxRunSwitches', 1, 500, 'switches per run'],
    ['timeLimitSeconds', 0, 86400, 'time limit in seconds'],
    ['delayMs', 0, 60000, 'delay in milliseconds'],
  ]
  fallbackNumbers.forEach(entry => {
    const [key, min, max, label] = entry
    if (!isInt(fallback[key]) || fallback[key] < min || fallback[key] > max) {
      fail('fallback', 'Fallback ' + label + ' must be a whole number from ' + String(min) + ' to ' + String(max) + '.')
    }
  })
  const fallbackRoutes = Array.isArray(fallback.routes) ? fallback.routes : []
  const seenFallback = {}
  fallbackRoutes.forEach((route, index) => {
    if (!councilSettingsIsObject(route) || typeof route.provider !== 'string' || route.provider === ''
      || typeof route.model !== 'string' || route.model === '') {
      fail('fallback', 'Fallback route ' + String(index + 1) + ' needs a provider and a model.')
      return
    }
    const key = route.provider + '/' + route.model + '/' + (route.reasoningEffort || '')
    if (seenFallback[key] === true) fail('fallback', 'Fallback route ' + String(index + 1) + ' duplicates another route.')
    seenFallback[key] = true
  })

  const background = councilSettingsIsObject(draft.background) ? draft.background : COUNCIL_SETTINGS_CLIENT_DEFAULTS.background
  if (background.defaultMode !== 'foreground' && background.defaultMode !== 'background') {
    fail('background', 'Default mode must be foreground or background.')
  }
  if (!isInt(background.maxConcurrent) || background.maxConcurrent < 0 || background.maxConcurrent > 255) {
    fail('background', 'Max concurrent councils must be a whole number from 0 to 255 (0 disables the tool).')
  }
  if (typeof background.notifyOnComplete !== 'boolean') {
    fail('background', 'Completion notification must be on or off.')
  }
  if (!isInt(background.completionMessageMaxChars) || background.completionMessageMaxChars < 1000 || background.completionMessageMaxChars > 200000) {
    fail('background', 'Completion message size must be a whole number from 1000 to 200000 characters.')
  }
  if (background.completionDelivery !== 'steer' && background.completionDelivery !== 'followup') {
    fail('background', 'Completion delivery must be immediate (steer) or queued (followup).')
  }

  return { errors, warnings, errorCount: Object.keys(errors).length }
}

/** Only the changed fields, as the POST /config `config` patch. */
function councilSettingsBuildPatch(draft, baseline) {
  const patch = {}
  COUNCIL_SETTINGS_SCALARS.forEach(key => {
    if (draft[key] !== baseline[key]) patch[key] = draft[key]
  })
  if (councilSettingsJson(draft.roleModels) !== councilSettingsJson(baseline.roleModels)) patch.roleModels = draft.roleModels
  if (councilSettingsJson(draft.prompts) !== councilSettingsJson(baseline.prompts)) patch.prompts = draft.prompts
  if (councilSettingsJson(draft.extraAllowedRoutes) !== councilSettingsJson(baseline.extraAllowedRoutes)) patch.extraAllowedRoutes = draft.extraAllowedRoutes
  if (councilSettingsJson(draft.fallback) !== councilSettingsJson(baseline.fallback)) patch.fallback = draft.fallback
  if (councilSettingsJson(draft.background) !== councilSettingsJson(baseline.background)) patch.background = draft.background
  if (councilSettingsJson(draft.agents) !== councilSettingsJson(baseline.agents)) patch.agents = draft.agents
  return patch
}

/**
 * Effective plugin API base. The shell's contract spelling is
 * `/plugins/<name>/api`; the real DSH mount is `/api/plugins/<name>`
 * (docs/RESEARCH-HOST.md A6). Tolerate both so the section works even when the
 * shared shell constant still carries the contract spelling.
 * @returns {string} base path without a trailing slash.
 */
function councilSettingsApiBase() {
  if (typeof ROUTE_BASE !== 'string' || ROUTE_BASE === '') return String(ROUTE_BASE)
  if (ROUTE_BASE.indexOf('/api/') === 0) return ROUTE_BASE
  const segments = ROUTE_BASE.split('/')
  if (segments.length === 4 && segments[0] === '' && segments[1] === 'plugins' && segments[3] === 'api' && segments[2] !== '') {
    return '/api/plugins/' + segments[2]
  }
  return ROUTE_BASE
}

/** GET /config with a readable error, like the shell api() helper. */
async function councilSettingsGetConfig() {
  let response
  try {
    response = await fetch(councilSettingsApiBase() + '/config', {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json' },
    })
  } catch (error) {
    throw new Error('Could not reach DSH Web: ' + (error instanceof Error ? error.message : String(error)))
  }
  let body = null
  try {
    body = await response.json()
  } catch {
    throw new Error('Council Review API returned HTTP ' + String(response.status))
  }
  if (response.ok !== true) {
    throw new Error(body !== null && typeof body === 'object' && typeof body.error === 'string'
      ? body.error
      : 'Council Review API returned HTTP ' + String(response.status))
  }
  return body
}

/**
 * POST /config and keep the host's structured failure body: HTTP 400 returns
 * { error, fields: [{ path, message }] } and every field message must be shown.
 * @returns {Promise<{ok: boolean, status: number, body: any}>}
 */
async function councilSettingsPostConfig(request) {
  let response
  try {
    response = await fetch(councilSettingsApiBase() + '/config', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ config: request }),
    })
  } catch (error) {
    throw new Error('Could not reach DSH Web: ' + (error instanceof Error ? error.message : String(error)))
  }
  let body = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  return { ok: response.ok === true, status: response.status, body }
}

/** Map the host `fields[].path`/`message` list into { path: message }. */
function councilSettingsServerFieldErrors(body) {
  const errors = {}
  if (!councilSettingsIsObject(body) || !Array.isArray(body.fields)) return errors
  body.fields.forEach(item => {
    if (!councilSettingsIsObject(item)) return
    if (typeof item.path !== 'string' || typeof item.message !== 'string') return
    if (errors[item.path] === undefined) errors[item.path] = item.message
  })
  return errors
}

/** One labelled number field plus its inline error. */
function councilSettingsNumberField(draft, field, onChange, error, disabled) {
  return h('div', { className: 'dshCouncilCell', key: field.key },
    h(Field, { label: field.label, hint: field.hint },
      h(NumberInput, {
        value: draft[field.key],
        min: field.min,
        max: field.max,
        step: 1,
        disabled,
        'aria-label': field.label,
        onChange: next => onChange(field.key, next),
      })),
    error ? h('p', { className: 'dshCouncilFieldError' }, error) : null,
  )
}

/** One option element. */
function councilSettingsOption(value, label, disabled) {
  return h('option', { key: value, value, disabled: disabled === true }, label)
}

/** Provider/model/effort row per role. */
function councilSettingsRoleTable(props) {
  const draft = props.draft
  const payload = props.payload
  const errors = props.errors
  const warnings = props.warnings
  const disabled = props.disabled
  const setRoute = props.setRoute
  const catalog = councilSettingsCatalogEntries(payload)
  const allowed = councilSettingsAllowedRoutes(payload)
  const rows = COUNCIL_SETTINGS_ROLES.map(role => {
    const route = draft.roleModels[role]
    const provider = route === null ? '' : route.provider
    const model = route === null ? '' : route.model
    const effort = route === null || route.reasoningEffort === null ? '' : route.reasoningEffort
    const label = COUNCIL_SETTINGS_ROLE_LABELS[role]
    const models = councilSettingsPermittedModels(catalog, allowed, provider)
    const effortChoices = councilSettingsEffortsFor(catalog, provider, model)
    const modelOptions = []
    modelOptions.push(councilSettingsOption('', 'Select a model…', false))
    let modelSeen = false
    models.forEach(item => {
      if (item.model === model) modelSeen = true
      const text = item.name !== '' && item.name !== item.model ? item.model + ' — ' + item.name : item.model
      modelOptions.push(councilSettingsOption(item.model, text, false))
    })
    if (model !== '' && modelSeen === false) modelOptions.push(councilSettingsOption(model, model + ' (not authorized or not in catalog)', false))
    let effortSeen = effort === ''
    effortChoices.forEach(choice => {
      if (choice.value === effort) effortSeen = true
    })
    const effortOptions = [councilSettingsOption('', 'Model default', false)]
    effortChoices.forEach(choice => {
      effortOptions.push(councilSettingsOption(choice.value, choice.label, false))
    })
    if (effortSeen === false) effortOptions.push(councilSettingsOption(effort, effort + ' (not in catalog)', false))
    const providerOptions = [councilSettingsOption('', 'Inherit active model', false)]
    const choices = councilSettingsProviderChoices(catalog, allowed, provider)
    choices.forEach(choice => {
      providerOptions.push(councilSettingsOption(choice.value, choice.label, false))
    })
    if (provider !== '' && choices.some(choice => choice.value === provider) === false) {
      providerOptions.push(councilSettingsOption(provider, provider + ' (not in catalog)', false))
    }
    const pickProvider = value => {
      if (value === '') {
        setRoute(role, null)
        return
      }
      const first = councilSettingsPermittedModels(catalog, allowed, value)[0]
      setRoute(role, { provider: value, model: first === undefined ? '' : first.model, reasoningEffort: null })
    }
    const errorKey = 'roleModels.' + role
    const problem = errors[errorKey] !== undefined ? errors[errorKey] : warnings[errorKey]
    return h('div', { className: 'dshCouncilRoleRow', key: role },
      h('span', { className: 'dshCouncilRoleName' }, label),
      h(Select, { value: provider, disabled, 'aria-label': label + ' provider', onChange: pickProvider }, providerOptions),
      h(Select, {
        value: model,
        disabled: disabled || provider === '',
        'aria-label': label + ' model',
        onChange: value => setRoute(role, { provider, model: value, reasoningEffort: null }),
      }, modelOptions),
      h(Select, {
        value: effort,
        disabled: disabled || provider === '' || model === '',
        'aria-label': label + ' reasoning effort',
        onChange: value => setRoute(role, { provider, model, reasoningEffort: value === '' ? null : value }),
      }, effortOptions),
      problem === undefined ? null : h('p', { className: errors[errorKey] !== undefined ? 'dshCouncilFieldError dshCouncilRoleNote' : 'dshCouncilFieldWarn dshCouncilRoleNote' }, problem),
    )
  })
  return h('div', { className: 'dshCouncilRoleTable', role: 'group', 'aria-label': 'Per-role model overrides' },
    h('div', { className: 'dshCouncilRoleHead', 'aria-hidden': 'true' },
      h('span', null, 'Role'),
      h('span', null, 'Provider'),
      h('span', null, 'Model'),
      h('span', null, 'Reasoning effort')),
    rows,
  )
}

/**
 * Agents tab: shipped default toggles plus the ordered custom-agent roster.
 * Custom agent ids are minted once from the name and then frozen; renames only
 * change the display name (the host keys selection and run records by id).
 */
function councilSettingsAgentsEditor(props) {
  const draft = props.draft
  const payload = props.payload
  const errors = props.errors
  const warnings = props.warnings || {}
  const disabled = props.disabled === true
  const agents = draft.agents
  const defaultAgents = councilSettingsDefaultAgents(payload)
  const catalog = councilSettingsCatalogEntries(payload)
  const allowed = councilSettingsAllowedRoutes(payload)
  const problem = key => {
    if (errors[key] !== undefined) return h('p', { className: 'dshCouncilFieldError' }, errors[key])
    if (warnings[key] !== undefined) return h('p', { className: 'dshCouncilFieldWarn' }, warnings[key])
    return null
  }
  const defaultRows = defaultAgents.map(agent => {
    const key = 'agents.defaults.' + agent.id
    const inputId = 'dsh-council-agent-' + agent.id
    return h('div', { className: 'dshCouncilCheckRow', key },
      h('input', {
        type: 'checkbox',
        id: inputId,
        checked: agents.defaults[agent.id] !== false,
        disabled,
        'aria-label': 'Enable default agent ' + agent.name,
        onChange: event => props.setDefaultAgent(agent.id, event.target.checked === true),
      }),
      h('div', null,
        h('label', { className: 'dshCouncilCheckLabel', htmlFor: inputId }, agent.name),
        agent.brief === '' ? null : h('p', { className: 'dshCouncilHint' }, agent.brief),
        problem(key)),
    )
  })
  const customCards = agents.custom.map((agent, index) => {
    const scope = 'agents.custom[' + String(index) + ']'
    const position = index + 1
    const route = agent.model
    const provider = route === null ? '' : route.provider
    const model = route === null ? '' : route.model
    const effort = route === null || route.reasoningEffort === null || route.reasoningEffort === undefined ? '' : route.reasoningEffort
    const providerChoices = councilSettingsProviderChoices(catalog, allowed, provider)
    const providerOptions = [councilSettingsOption('', 'Inherit reviewer route', false)]
    providerChoices.forEach(choice => providerOptions.push(councilSettingsOption(choice.value, choice.label, false)))
    if (provider !== '' && providerChoices.some(choice => choice.value === provider) === false) {
      providerOptions.push(councilSettingsOption(provider, provider + ' (not in catalog)', false))
    }
    const models = councilSettingsPermittedModels(catalog, allowed, provider)
    const modelOptions = [councilSettingsOption('', 'Select a model…', false)]
    models.forEach(item => {
      const text = item.name !== '' && item.name !== item.model ? item.model + ' — ' + item.name : item.model
      modelOptions.push(councilSettingsOption(item.model, text, false))
    })
    if (model !== '' && models.some(item => item.model === model) === false) {
      modelOptions.push(councilSettingsOption(model, model + ' (not authorized or not in catalog)', false))
    }
    const effortChoices = councilSettingsEffortsFor(catalog, provider, model)
    const effortOptions = [councilSettingsOption('', 'Model default', false)]
    effortChoices.forEach(choice => effortOptions.push(councilSettingsOption(choice.value, choice.label, false)))
    if (effort !== '' && effortChoices.some(choice => choice.value === effort) === false) {
      effortOptions.push(councilSettingsOption(effort, effort + ' (not in catalog)', false))
    }
    const cardLabel = agent.name === '' ? 'Custom agent ' + String(position) : agent.name
    return h('div', { className: 'dshCouncilPromptCard', key: agent.id === '' ? 'agent-' + String(index) : agent.id },
      h('div', { className: 'dshCouncilPromptHead' },
        h('span', { className: 'dshCouncilPromptName' }, cardLabel),
        h('div', { className: 'dshCouncilInline' },
          h('input', {
            type: 'checkbox',
            id: 'dsh-council-agent-enabled-' + String(index),
            checked: agent.enabled,
            disabled,
            'aria-label': 'Enable agent ' + String(position),
            onChange: event => props.updateAgent(index, { enabled: event.target.checked === true }),
          }),
          h('label', { className: 'dshCouncilCheckLabel', htmlFor: 'dsh-council-agent-enabled-' + String(index) }, 'Enabled'),
          h(Button, {
            variant: 'ghost',
            disabled: disabled || index === 0,
            title: 'Move this agent earlier in the roster',
            'aria-label': 'Move agent ' + String(position) + ' up',
            onClick: () => props.moveAgent(index, -1),
            children: '↑',
          }),
          h(Button, {
            variant: 'ghost',
            disabled: disabled || index === agents.custom.length - 1,
            title: 'Move this agent later in the roster',
            'aria-label': 'Move agent ' + String(position) + ' down',
            onClick: () => props.moveAgent(index, 1),
            children: '↓',
          }),
          h(Button, {
            variant: 'ghost',
            disabled,
            title: 'Remove this custom agent from the roster',
            'aria-label': 'Remove agent ' + String(position),
            onClick: () => props.removeAgent(index),
            children: 'Remove',
          }))),
      problem(scope + '.id'),
      h('div', { className: 'dshCouncilGrid' },
        h('div', { className: 'dshCouncilCell' },
          h(Field, { label: 'Name', hint: '1 to 60 characters. Renaming keeps the agent id.' },
            h(TextInput, {
              value: agent.name,
              disabled,
              'aria-label': 'Agent ' + String(position) + ' name',
              onChange: value => props.updateAgent(index, { name: value }),
            }))),
        h('div', { className: 'dshCouncilCell' },
          h(Field, { label: 'Brief', hint: '1 to 2000 characters: the focus area this reviewer checks.' },
            h(TextArea, {
              value: agent.brief,
              rows: 3,
              disabled,
              'aria-label': 'Agent ' + String(position) + ' brief',
              onChange: value => props.updateAgent(index, { brief: value }),
            })))),
      problem(scope + '.name'),
      problem(scope + '.brief'),
      problem(scope + '.enabled'),
      h('p', { className: 'dshCouncilHint' }, 'Agent id: ' + (agent.id === '' ? 'not generated yet' : agent.id) + ' — fixed once created.'),
      h('div', { className: 'dshCouncilGrid' },
        h('div', { className: 'dshCouncilCell' },
          h(Field, { label: 'Model provider', hint: 'Inherit uses the reviewer route.' },
            h(Select, {
              value: provider,
              disabled,
              'aria-label': 'Agent ' + String(position) + ' provider',
              onChange: value => props.setAgentProvider(index, value),
            }, providerOptions))),
        h('div', { className: 'dshCouncilCell' },
          h(Field, { label: 'Model', hint: 'Model for this agent only.' },
            h(Select, {
              value: model,
              disabled: disabled || provider === '',
              'aria-label': 'Agent ' + String(position) + ' model',
              onChange: value => props.updateAgent(index, { model: { provider, model: value, reasoningEffort: null } }),
            }, modelOptions))),
        h('div', { className: 'dshCouncilCell' },
          h(Field, { label: 'Reasoning effort', hint: 'Effort for this agent’s model.' },
            h(Select, {
              value: effort,
              disabled: disabled || provider === '' || model === '',
              'aria-label': 'Agent ' + String(position) + ' reasoning effort',
              onChange: value => props.updateAgent(index, { model: { provider, model, reasoningEffort: value === '' ? null : value } }),
            }, effortOptions)))),
      problem(scope + '.model'),
    )
  })
  return h('div', null,
    h('h3', { className: 'dshCouncilSubhead' }, 'Shipped default agents'),
    h('p', { className: 'dshCouncilHint' }, 'Turn a default area on or off. The lead assembles an odd-sized council from the enabled roster, so a disabled agent is never seated.'),
    defaultRows,
    h('h3', { className: 'dshCouncilSubhead' }, 'Custom agents'),
    h('p', { className: 'dshCouncilHint' }, 'A custom agent is a named reviewer with its own focus brief and an optional model override. Custom agents come first in roster order, then enabled defaults.'),
    agents.custom.length === 0 ? h('p', { className: 'dshCouncilHint' }, 'No custom agents. Add one to review an area the shipped defaults do not cover.') : null,
    customCards,
    h('div', { className: 'dshCouncilRouteAdd' },
      h(Button, {
        disabled: disabled || agents.custom.length >= COUNCIL_SETTINGS_AGENT_LIMIT,
        title: 'Add a custom seat agent',
        'aria-label': 'Add agent',
        onClick: () => props.addAgent(),
        children: 'Add agent',
      }),
      h('span', { className: 'dshCouncilHint' }, String(agents.custom.length) + '/' + String(COUNCIL_SETTINGS_AGENT_LIMIT) + ' custom agents')),
    errors['agents.custom'] !== undefined ? h('p', { className: 'dshCouncilFieldError' }, errors['agents.custom']) : null,
    errors['agents.custom[0]'] !== undefined ? h('p', { className: 'dshCouncilFieldError' }, errors['agents.custom[0]']) : null,
  )
}

/** Prompt textarea per role with shipped default, placeholders and Reset. */
function councilSettingsPromptEditor(props) {
  const draft = props.draft
  const payload = props.payload
  const shipped = councilSettingsShippedPrompts(payload)
  const placeholders = councilSettingsPlaceholderMap(payload)
  const cards = COUNCIL_SETTINGS_ROLES.map(role => {
    const label = COUNCIL_SETTINGS_ROLE_LABELS[role]
    const override = draft.prompts[role]
    const isOverride = typeof override === 'string'
    const shippedText = typeof shipped[role] === 'string' ? shipped[role] : ''
    const value = isOverride ? override : shippedText
    const names = placeholders !== null && Array.isArray(placeholders[role]) && placeholders[role].length > 0 ? placeholders[role] : null
    const hint = names !== null
      ? 'Placeholders: ' + names.map(name => '{{' + name + '}}').join(', ')
      : 'Template inputs for this role (host sent no placeholder metadata): ' + COUNCIL_SETTINGS_FALLBACK_PLACEHOLDERS[role].join(', ') + '.'
    return h('div', { className: 'dshCouncilPromptCard', key: role },
      h('div', { className: 'dshCouncilPromptHead' },
        h('span', { className: 'dshCouncilPromptName' }, label + ' prompt'),
        h('div', { className: 'dshCouncilInline' },
          h(Pill, { tone: isOverride ? 'accent' : 'neutral' }, isOverride ? 'Override' : 'Shipped default'),
          h(Button, {
            variant: 'ghost',
            disabled: props.disabled === true || isOverride === false,
            title: 'Remove this override and use the shipped default',
            'aria-label': 'Reset ' + label + ' prompt to its shipped default',
            onClick: () => props.resetPrompt(role),
            children: 'Reset to default',
          }))),
      h(TextArea, {
        value,
        rows: role === 'lead' || role === 'worker' ? 8 : 10,
        disabled: props.disabled,
        'aria-label': label + ' prompt template',
        onChange: text => props.setPrompt(role, text),
      }),
      h('p', { className: 'dshCouncilHint' }, hint),
      shippedText === '' ? h('p', { className: 'dshCouncilFieldWarn' }, 'The host did not send the shipped default for this role; clearing the box keeps it at the default.') : null,
    )
  })
  return h('div', null, cards)
}

/**
 * Background councils editor (CONTRACTS §1 `background`): default mode, the
 * concurrent-council cap (0 disables the tool), completion notification and
 * its message size.
 */
function CouncilSettingsBackgroundEditor(props) {
  const background = props.background
  const disabled = props.disabled === true
  const update = patch => props.onChange(Object.assign({}, background, patch))
  return h('div', null,
    h('div', { className: 'dshCouncilSettingsRow' },
      h('label', { className: 'dshCouncilSettingsLabel' }, 'Default run mode'),
      h(Select, {
        value: background.defaultMode,
        disabled,
        'aria-label': 'Default run mode',
        onChange: value => update({ defaultMode: value }),
      },
        councilSettingsOption('foreground', 'Foreground — the tool waits for the full review', false),
        councilSettingsOption('background', 'Background — return immediately, report arrives as a chat message', false)),
      h('p', { className: 'dshCouncilHint' }, 'Background runs keep working while you keep chatting; when one finishes, its report summary is delivered to this chat. You can also pass background:true on a single call.')),
    h('div', { className: 'dshCouncilSettingsRow' },
      h('label', { className: 'dshCouncilSettingsLabel' }, 'Max concurrent councils (0 = disabled)'),
      h(NumberInput, {
        value: background.maxConcurrent,
        min: 0,
        max: 255,
        disabled,
        'aria-label': 'Max concurrent councils',
        onChange: value => update({ maxConcurrent: value }),
      }),
      h('p', { className: 'dshCouncilHint' }, 'Per chat, 0–255. At the cap a new call is rejected and names the active run ids. 0 disables the council_review tool entirely.')),
    h('div', { className: 'dshCouncilCheckRow' },
      h('input', {
        type: 'checkbox',
        id: 'dsh-council-background-notify',
        checked: background.notifyOnComplete === true,
        disabled,
        'aria-label': 'Notify this chat when a background council finishes',
        onChange: event => update({ notifyOnComplete: event.target.checked === true }),
      }),
      h('div', null,
        h('label', { className: 'dshCouncilCheckLabel', htmlFor: 'dsh-council-background-notify' }, 'Deliver the report to this chat on completion'),
        h('p', { className: 'dshCouncilHint' }, 'Sends a follow-up message with the status, summary and a report excerpt; the full report stays in the Council Room.'))),
    h('div', { className: 'dshCouncilSettingsRow' },
      h('label', { className: 'dshCouncilSettingsLabel' }, 'Completion delivery'),
      h(Select, {
        value: background.completionDelivery,
        disabled,
        'aria-label': 'Completion delivery',
        onChange: value => update({ completionDelivery: value }),
      },
        councilSettingsOption('steer', 'Immediate (steer) — lands in the chat as soon as the council finishes', false),
        councilSettingsOption('followup', 'Queued (followup) — starts a new turn after the current one ends', false)),
      h('p', { className: 'dshCouncilHint' }, 'Immediate is the default: the finished report is handed to the chat right away. Queued waits for the current turn to end first.')),
    h('div', { className: 'dshCouncilSettingsRow' },
      h('label', { className: 'dshCouncilSettingsLabel' }, 'Completion message size cap (chars)'),
      h(NumberInput, {
        value: background.completionMessageMaxChars,
        min: 1000,
        max: 200000,
        disabled,
        'aria-label': 'Completion message size cap',
        onChange: value => update({ completionMessageMaxChars: value }),
      }),
      h('p', { className: 'dshCouncilHint' }, 'The delivered message is capped at this size; the full report is always in the run record.')),
    props.error !== undefined ? h('p', { className: 'dshCouncilFieldWarn' }, props.error) : null,
  )
}

/**
 * Model fallback editor (CONTRACTS §1 `fallback`): ordered routes, optional
 * looping, time-based switching, budgets and sticky routing.
 */
function CouncilSettingsFallbackEditor(props) {
  const fallback = props.fallback
  const disabled = props.disabled === true
  const catalog = councilSettingsCatalogEntries(props.payload)
  const [provider, setProvider] = React.useState('')
  const [model, setModel] = React.useState('')
  const [effort, setEffort] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const models = councilSettingsModelsFor(catalog, provider)
  const currentModel = models.find(item => item.model === model)
  const efforts = currentModel !== undefined && Array.isArray(currentModel.reasoningEfforts)
    ? currentModel.reasoningEfforts
    : []
  const update = patch => props.onChange(Object.assign({}, fallback, patch))
  const routes = Array.isArray(fallback.routes) ? fallback.routes : []
  const providerOptions = [councilSettingsOption('', 'Select a provider…', false)]
  catalog.forEach(entry => providerOptions.push(councilSettingsOption(entry.provider, entry.name !== '' && entry.name !== entry.provider ? entry.provider + ' — ' + entry.name : entry.provider, false)))
  const modelOptions = [councilSettingsOption('', 'Select a model…', false)]
  models.forEach(item => modelOptions.push(councilSettingsOption(item.model, item.name !== '' && item.name !== item.model ? item.model + ' — ' + item.name : item.model, false)))
  const effortOptions = [councilSettingsOption('', 'Route default effort', false)]
  efforts.forEach(id => effortOptions.push(councilSettingsOption(id, String(id), false)))
  const add = () => {
    if (provider === '' || model === '') {
      setNotice('Choose a provider and a model first.')
      return
    }
    const key = provider + '/' + model + '/' + effort
    if (routes.some(route => route.provider + '/' + route.model + '/' + (route.reasoningEffort || '') === key)) {
      setNotice('That route is already in the fallback order.')
      return
    }
    setNotice('')
    update({ routes: routes.concat([Object.assign({ provider, model }, effort === '' ? {} : { reasoningEffort: effort })]) })
    setProvider('')
    setModel('')
    setEffort('')
  }
  const move = (index, delta) => {
    const next = routes.slice()
    const target = index + delta
    if (target < 0 || target >= next.length) return
    const moved = next.splice(index, 1)[0]
    next.splice(target, 0, moved)
    update({ routes: next })
  }
  const remove = index => update({ routes: routes.filter((route, position) => position !== index) })
  const numberField = (key, label, min, max, hint) => h('div', { className: 'dshCouncilSettingsRow' },
    h('label', { className: 'dshCouncilSettingsLabel' }, label),
    h(NumberInput, {
      value: fallback[key],
      min,
      max,
      disabled,
      'aria-label': label,
      onChange: value => update({ [key]: value }),
    }),
    h('p', { className: 'dshCouncilHint' }, hint))
  return h('div', null,
    h('div', { className: 'dshCouncilCheckRow' },
      h('input', {
        type: 'checkbox',
        id: 'dsh-council-fallback-enabled',
        checked: fallback.enabled === true,
        disabled,
        'aria-label': 'Enable model fallback',
        onChange: event => update({ enabled: event.target.checked === true }),
      }),
      h('div', null,
        h('label', { className: 'dshCouncilCheckLabel', htmlFor: 'dsh-council-fallback-enabled' }, 'Enable fallback routes'),
        h('p', { className: 'dshCouncilHint' }, 'When a child step fails or stalls, retry it on the next route in this order. Off by default; each retry is another billed request.'))),
    fallback.enabled !== true ? null : h('div', null,
      h('h4', { className: 'dshCouncilSubhead' }, 'Route order'),
      routes.length === 0
        ? h('p', { className: 'dshCouncilHint' }, 'No fallback routes yet. Add the models to try, in order.')
        : h('ol', { className: 'dshCouncilRouteList' }, routes.map((route, index) => h('li', { className: 'dshCouncilFallbackRow', key: route.provider + '/' + route.model + '/' + String(index) },
          h('span', { className: 'dshCouncilRouteName' }, route.provider + '/' + route.model + (route.reasoningEffort ? ' (' + route.reasoningEffort + ')' : '')),
          h('span', { className: 'dshCouncilHint' }, index === 0 ? 'First fallback' : 'Fallback ' + String(index + 1)),
          h(Button, { variant: 'ghost', disabled: disabled === true || index === 0, 'aria-label': 'Move fallback route up', onClick: () => move(index, -1), children: '↑' }),
          h(Button, { variant: 'ghost', disabled: disabled === true || index === routes.length - 1, 'aria-label': 'Move fallback route down', onClick: () => move(index, 1), children: '↓' }),
          h(Button, { variant: 'ghost', disabled, 'aria-label': 'Remove fallback route ' + route.provider + '/' + route.model, onClick: () => remove(index), children: 'Remove' })))),
      h('div', { className: 'dshCouncilRouteAdd' },
        h(Select, {
          value: provider,
          disabled,
          'aria-label': 'Fallback route provider',
          onChange: value => { setProvider(value); setModel(''); setEffort('') },
        }, providerOptions),
        h(Select, {
          value: model,
          disabled: disabled === true || provider === '',
          'aria-label': 'Fallback route model',
          onChange: value => { setModel(value); setEffort('') },
        }, modelOptions),
        efforts.length === 0 ? null : h(Select, {
          value: effort,
          disabled,
          'aria-label': 'Fallback route reasoning effort',
          onChange: setEffort,
        }, effortOptions),
        h(Button, { variant: 'secondary', disabled, onClick: add, children: 'Add fallback route' })),
      notice === '' ? null : h('p', { className: 'dshCouncilFieldWarn' }, notice),
      h('div', { className: 'dshCouncilCheckRow' },
        h('input', {
          type: 'checkbox',
          id: 'dsh-council-fallback-loop',
          checked: fallback.loop === true,
          disabled,
          'aria-label': 'Loop the fallback order',
          onChange: event => update({ loop: event.target.checked === true }),
        }),
        h('div', null,
          h('label', { className: 'dshCouncilCheckLabel', htmlFor: 'dsh-council-fallback-loop' }, 'Loop the order'),
          h('p', { className: 'dshCouncilHint' }, 'After the last route, start over at the first. Bounded by the switch budgets below, so it can never run unbounded.'))),
      numberField('maxSwitches', 'Switches per step', 1, 50, 'How many times one child step may switch routes (default 6).'),
      numberField('maxRunSwitches', 'Switches per run', 1, 500, 'Whole-run switch budget (default 60).'),
      numberField('timeLimitSeconds', 'Time limit per attempt (s, 0 = off)', 0, 86400, 'A child that has not answered within this many seconds is disposed and the step moves to the next route. 0 disables the time-based switch; the plugin has no other child timeout.'),
      numberField('delayMs', 'Delay before switching (ms)', 0, 60000, 'Pause before starting the next route (default 1500).'),
      h('div', { className: 'dshCouncilSettingsRow' },
        h('label', { className: 'dshCouncilSettingsLabel' }, 'Failed route handling'),
        h(Select, {
          value: fallback.sticky,
          disabled,
          'aria-label': 'Failed route handling',
          onChange: value => update({ sticky: value }),
        },
          councilSettingsOption('run', 'Skip for the rest of the run', false),
          councilSettingsOption('step', 'Retry the primary on every step', false)),
        h('p', { className: 'dshCouncilHint' }, 'A route that failed or timed out is normally not probed again in the same run.'))),
    props.error !== undefined ? h('p', { className: 'dshCouncilFieldWarn' }, props.error) : null,
  )
}

/** Extra allowed routes editor (CONTRACTS §1 `extraAllowedRoutes`). */
function CouncilSettingsRoutesEditor(props) {
  const [provider, setProvider] = React.useState('')
  const [model, setModel] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const catalog = councilSettingsCatalogEntries(props.payload)
  const models = councilSettingsModelsFor(catalog, provider)
  const providerOptions = [councilSettingsOption('', 'Select a provider…', false)]
  catalog.forEach(entry => {
    const text = entry.name !== '' && entry.name !== entry.provider ? entry.provider + ' — ' + entry.name : entry.provider
    providerOptions.push(councilSettingsOption(entry.provider, text, false))
  })
  const modelOptions = [councilSettingsOption('', 'Select a model…', false)]
  models.forEach(item => {
    const text = item.name !== '' && item.name !== item.model ? item.model + ' — ' + item.name : item.model
    modelOptions.push(councilSettingsOption(item.model, text, false))
  })
  const add = () => {
    if (provider === '' || model === '') {
      setNotice('Choose a provider and a model first.')
      return
    }
    const key = provider + '/' + model
    if (props.routes.some(route => route.provider + '/' + route.model === key)) {
      setNotice('That route is already in the list.')
      return
    }
    setNotice('')
    props.onChange(props.routes.concat([{ provider, model }]))
    setProvider('')
    setModel('')
  }
  return h('div', null,
    props.routes.length === 0
      ? h('p', { className: 'dshCouncilHint' }, 'No extra routes. The session policy, the inherited active route and the per-role overrides above decide what may run.')
      : null,
    props.routes.map((route, index) => h('div', { className: 'dshCouncilRouteRow', key: route.provider + '/' + route.model + '/' + String(index) },
      h('span', { className: 'dshCouncilRouteName' }, route.provider + '/' + route.model),
      h('span', { className: 'dshCouncilHint' }, 'Extra allowed route'),
      h(Button, {
        variant: 'ghost',
        disabled: props.disabled === true,
        'aria-label': 'Remove extra route ' + route.provider + '/' + route.model,
        onClick: () => props.onChange(props.routes.filter((item, position) => position !== index)),
        children: 'Remove',
      }))),
    h('div', { className: 'dshCouncilRouteRow' },
      h(Select, {
        value: provider,
        disabled: props.disabled === true,
        'aria-label': 'Extra allowed route provider',
        onChange: value => { setProvider(value); setModel(''); setNotice(''); },
      }, providerOptions),
      h(Select, {
        value: model,
        disabled: props.disabled === true || provider === '',
        'aria-label': 'Extra allowed route model',
        onChange: value => setModel(value),
      }, modelOptions),
      h(Button, { disabled: props.disabled === true, onClick: add, children: 'Add route' })),
    props.error !== undefined ? h('p', { className: 'dshCouncilFieldError' }, props.error) : null,
    notice !== '' ? h('p', { className: 'dshCouncilFieldWarn' }, notice) : null,
  )
}

/** The editable form, mounted only once GET /config has succeeded. */
function CouncilSettingsForm(props) {
  const payload = props.payload
  const initial = councilSettingsNormalizeConfig(payload)
  const [draft, setDraft] = React.useState(initial)
  const [baseline, setBaseline] = React.useState(initial)
  const [savePhase, setSavePhase] = React.useState('idle')
  const [saveError, setSaveError] = React.useState('')
  const [attempted, setAttempted] = React.useState(false)
  const [serverFieldErrors, setServerFieldErrors] = React.useState({})
  const [activeTab, setActiveTab] = React.useState('general')
  const lastPayload = React.useRef(payload)

  React.useEffect(() => {
    if (lastPayload.current === payload) return
    lastPayload.current = payload
    const next = councilSettingsNormalizeConfig(payload)
    setDraft(next)
    setBaseline(next)
    setSavePhase('idle')
    setSaveError('')
    setAttempted(false)
    setServerFieldErrors({})
  }, [payload])

  const update = mutator => {
    setDraft(current => mutator(current))
    setSavePhase('idle')
    setSaveError('')
    setServerFieldErrors({})
  }
  const setField = (key, value) => update(current => {
    const next = Object.assign({}, current)
    next[key] = value
    return next
  })
  const setRoute = (role, route) => update(current => {
    const roleModels = Object.assign({}, current.roleModels)
    roleModels[role] = route
    return Object.assign({}, current, { roleModels })
  })
  const updateAgents = mutator => update(current => Object.assign({}, current, { agents: mutator(current.agents) }))
  const setDefaultAgent = (id, enabled) => updateAgents(current => {
    const defaults = Object.assign({}, current.defaults)
    defaults[id] = enabled
    return Object.assign({}, current, { defaults })
  })
  const updateAgent = (index, patch) => updateAgents(current => {
    const custom = current.custom.map((agent, position) => position === index ? Object.assign({}, agent, patch) : agent)
    return Object.assign({}, current, { custom })
  })
  const removeAgent = index => updateAgents(current => Object.assign({}, current, {
    custom: current.custom.filter((agent, position) => position !== index),
  }))
  const moveAgent = (index, delta) => updateAgents(current => {
    const target = index + delta
    if (target < 0 || target >= current.custom.length) return current
    const custom = current.custom.slice()
    const moved = custom[index]
    custom[index] = custom[target]
    custom[target] = moved
    return Object.assign({}, current, { custom })
  })
  const setAgentProvider = (index, provider) => {
    const catalog = councilSettingsCatalogEntries(payload)
    const allowed = councilSettingsAllowedRoutes(payload)
    updateAgents(current => {
      const custom = current.custom.map((agent, position) => {
        if (position !== index) return agent
        if (provider === '') return Object.assign({}, agent, { model: null })
        const models = councilSettingsPermittedModels(catalog, allowed, provider)
        const first = models[0]
        return Object.assign({}, agent, { model: { provider, model: first === undefined ? '' : first.model, reasoningEffort: null } })
      })
      return Object.assign({}, current, { custom })
    })
  }
  const addAgent = () => updateAgents(current => {
    const taken = {}
    Object.keys(current.defaults).forEach(id => { taken[id] = true })
    current.custom.forEach(agent => { if (agent.id !== '') taken[agent.id] = true })
    const base = councilSettingsAgentSlug('New agent')
    let id = base
    let suffix = 2
    while (taken[id] === true) {
      id = base + '-' + String(suffix)
      suffix += 1
    }
    const names = {}
    current.custom.forEach(agent => { if (agent.name !== '') names[agent.name.toLowerCase()] = true })
    let name = 'New agent'
    let nameSuffix = 2
    while (names[name.toLowerCase()] === true) {
      name = 'New agent ' + String(nameSuffix)
      nameSuffix += 1
    }
    return Object.assign({}, current, {
      custom: current.custom.concat([{ id, name, brief: '', model: null, enabled: true }]),
    })
  })
  const shipped = councilSettingsShippedPrompts(payload)
  const setPrompt = (role, text) => update(current => {
    const shippedText = typeof shipped[role] === 'string' ? shipped[role] : ''
    const prompts = Object.assign({}, current.prompts)
    prompts[role] = text === '' || text === shippedText ? null : text
    return Object.assign({}, current, { prompts })
  })
  const resetPrompt = role => update(current => {
    const prompts = Object.assign({}, current.prompts)
    prompts[role] = null
    return Object.assign({}, current, { prompts })
  })

  const validation = councilSettingsValidate(draft, payload, baseline)
  const errors = Object.assign({}, attempted ? validation.errors : {}, serverFieldErrors)
  const warnings = validation.warnings
  const allowedRoutes = councilSettingsAllowedRoutes(payload)
  const dirty = councilSettingsJson(draft) !== councilSettingsJson(baseline)
  const saving = savePhase === 'saving'
  const disabled = saving
  const closeError = () => setSaveError('')

  const reload = () => {
    if (dirty && typeof window !== 'undefined' && typeof window.confirm === 'function') {
      const proceed = window.confirm('Discard your unsaved council settings and reload from the host?')
      if (!proceed) return
    }
    props.onReload()
  }
  const save = async () => {
    setAttempted(true)
    const current = councilSettingsValidate(draft, payload, baseline)
    if (current.errorCount > 0) {
      setSavePhase('invalid')
      const firstTab = councilSettingsFirstErrorTab(current.errors)
      if (firstTab !== null) setActiveTab(firstTab)
      return
    }
    const request = councilSettingsBuildPatch(draft, baseline)
    if (Object.keys(request).length === 0) {
      setSavePhase('idle')
      return
    }
    setSavePhase('saving')
    setSaveError('')
    setServerFieldErrors({})
    try {
      const result = await councilSettingsPostConfig(request)
      if (result.ok === false) {
        setServerFieldErrors(councilSettingsServerFieldErrors(result.body))
        const summary = councilSettingsIsObject(result.body) && typeof result.body.error === 'string'
          ? result.body.error
          : 'Council Review API returned HTTP ' + String(result.status)
        setSavePhase('error')
        setSaveError(summary)
        return
      }
      const body = result.body
      const savedConfig = councilSettingsIsObject(body) && councilSettingsIsObject(body.config)
        ? body.config
        : Object.assign({}, councilSettingsConfigSource(payload), request)
      const next = councilSettingsNormalizeConfig({ config: savedConfig, defaults: payload === null ? {} : payload.defaults })
      setDraft(next)
      setBaseline(next)
      setAttempted(false)
      setServerFieldErrors({})
      setSavePhase('saved')
    } catch (error) {
      setSavePhase('error')
      setSaveError(error instanceof Error ? error.message : String(error))
    }
  }
  const discard = () => {
    setDraft(baseline)
    setAttempted(false)
    setSavePhase('idle')
    setSaveError('')
    setServerFieldErrors({})
  }

  let statusText = ''
  let statusClass = 'dshCouncilSaveStatus'
  if (saving) statusText = 'Saving…'
  else if (savePhase === 'saved') statusText = 'Saved.'
  else if (savePhase === 'invalid' || (attempted && validation.errorCount > 0)) {
    statusText = 'Fix the highlighted fields before saving.'
    statusClass = 'dshCouncilSaveStatus dshCouncilSaveStatusError'
  } else if (savePhase === 'error') {
    statusText = 'Save failed.'
    statusClass = 'dshCouncilSaveStatus dshCouncilSaveStatusError'
  } else if (dirty) statusText = 'Unsaved changes.'

  const changedCount = Object.keys(councilSettingsBuildPatch(draft, baseline)).length

  const tabErrorMessages = {}
  COUNCIL_SETTINGS_TABS.forEach(tab => { tabErrorMessages[tab.id] = [] })
  Object.keys(errors).forEach(key => {
    const tabId = councilSettingsTabForField(key)
    if (tabErrorMessages[tabId] !== undefined) tabErrorMessages[tabId].push(errors[key])
  })
  const panel = (tabId, children) => h('div', {
    key: tabId,
    className: 'dshCouncilTabPanel',
    id: 'dsh-council-settings-panel-' + tabId,
    role: 'tabpanel',
    'aria-labelledby': 'dsh-council-settings-tab-' + tabId,
    hidden: activeTab !== tabId,
  }, children)
  const onTabKeyDown = event => {
    const currentIndex = COUNCIL_SETTINGS_TABS.findIndex(tab => tab.id === activeTab)
    let nextIndex = -1
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % COUNCIL_SETTINGS_TABS.length
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + COUNCIL_SETTINGS_TABS.length) % COUNCIL_SETTINGS_TABS.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = COUNCIL_SETTINGS_TABS.length - 1
    if (nextIndex < 0) return
    if (typeof event.preventDefault === 'function') event.preventDefault()
    const nextId = COUNCIL_SETTINGS_TABS[nextIndex].id
    setActiveTab(nextId)
    if (typeof document !== 'undefined' && typeof document.getElementById === 'function') {
      const node = document.getElementById('dsh-council-settings-tab-' + nextId)
      if (node !== null && node !== undefined && typeof node.focus === 'function') node.focus()
    }
  }
  const renderTabs = () => h('div', {
    className: 'dshCouncilTabs',
    role: 'tablist',
    'aria-label': 'Council Review settings tabs',
    onKeyDown: onTabKeyDown,
  }, COUNCIL_SETTINGS_TABS.map(tab => {
    const messages = tabErrorMessages[tab.id]
    const active = activeTab === tab.id
    return h('button', {
      key: tab.id,
      type: 'button',
      id: 'dsh-council-settings-tab-' + tab.id,
      role: 'tab',
      'aria-selected': active,
      'aria-controls': 'dsh-council-settings-panel-' + tab.id,
      tabIndex: active ? 0 : -1,
      className: 'dshCouncilTab' + (active ? ' dshCouncilTabActive' : ''),
      onClick: () => setActiveTab(tab.id),
    },
    tab.label,
    messages.length === 0 ? null : h('span', {
      className: 'dshCouncilTabError',
      role: 'img',
      'aria-label': String(messages.length) + ' problem' + (messages.length === 1 ? '' : 's'),
      title: messages.join(' '),
    }))
  }))

  return h('section', { className: 'dshCouncilSettings', 'aria-label': 'Council Review settings' },
    h('div', { className: 'dshCouncilSettingsHead' },
      h('h2', { className: 'dshCouncilSettingsTitle' }, 'Council Review'),
      dirty ? h(Pill, { tone: 'warn' }, 'Unsaved changes') : h(Pill, { tone: 'success' }, 'Saved')),
    h('p', { className: 'dshCouncilSettingsIntro' }, 'A lead assembles a weighted council of independent reviewers that vote on a revision. These settings are stored by the host and apply to every council run unless the tool call overrides them.'),

    renderTabs(),

    panel('general', [
    h(Section, {
      key: 'council',
      title: 'Council',
      description: 'Seat counts, security weight and round limits. Sizes must be odd. Approval needs more than 75% of all assigned weight; that lock is fixed by the product spec and is not a setting.',
    },
      h('div', { className: 'dshCouncilGrid' },
        COUNCIL_SETTINGS_NUMBERS.map(field => councilSettingsNumberField(draft, field, setField, errors[field.key], disabled))),
      h('div', { className: 'dshCouncilCheckRow' },
        h('input', {
          type: 'checkbox',
          id: 'dsh-council-security-seat',
          checked: draft.securitySeatRequired,
          disabled,
          'aria-label': 'Require a security seat',
          onChange: event => setField('securitySeatRequired', event.target.checked === true),
        }),
        h('div', null,
          h('label', { className: 'dshCouncilCheckLabel', htmlFor: 'dsh-council-security-seat' }, 'Security seat'),
          h('p', { className: 'dshCouncilHint' },
            draft.securitySeatRequired
              ? 'One dedicated security seat carries weight ' + String(draft.securityWeight) + '; every other seat weighs 1.'
              : 'No security seat: every seat weighs 1. The seat count stays odd, so the 75% lock can never tie 50/50.'),
        ),
      ),
    ),

    h(Section, {
      key: 'behaviour',
      title: 'Defaults for new runs',
      description: 'Used when the council_review tool call does not supply its own mode, review style or path authorization.',
    },
      h('div', { className: 'dshCouncilGrid' },
        h('div', { className: 'dshCouncilCell' },
          h(Field, { label: 'Default review mode', hint: 'Mode used when the tool call omits mode.' },
            h(Select, {
              value: draft.defaultMode,
              disabled,
              'aria-label': 'Default review mode',
              onChange: value => setField('defaultMode', value),
            }, COUNCIL_SETTINGS_MODES.map(choice => councilSettingsOption(choice[0], choice[1], false))))),
        h('div', { className: 'dshCouncilCell' },
          h(Field, { label: 'Code review default', hint: 'Patch is read-only and returns a unified diff; apply writes only inside authorized paths.' },
            h(Select, {
              value: draft.codeReviewDefault,
              disabled,
              'aria-label': 'Code review default',
              onChange: value => setField('codeReviewDefault', value),
            }, COUNCIL_SETTINGS_CODE_REVIEW.map(choice => councilSettingsOption(choice[0], choice[1], false))))),
        h('div', { className: 'dshCouncilCell' },
          h(Field, { label: 'Council child reasoning effort', hint: 'Inherit uses the calling session effort. Max is deepest but a child response can take minutes; Low or Medium is much faster.' },
            h(Select, {
              value: draft.childReasoningEffort,
              disabled,
              'aria-label': 'Council child reasoning effort',
              onChange: value => setField('childReasoningEffort', value),
            }, COUNCIL_SETTINGS_CHILD_EFFORTS.map(choice => councilSettingsOption(choice[0], choice[1], false)))))),
      h('div', { className: 'dshCouncilCheckRow' },
        h('input', {
          type: 'checkbox',
          id: 'dsh-council-require-authorized-paths',
          checked: draft.requireAuthorizedPaths,
          disabled,
          'aria-label': 'Require authorized paths',
          onChange: event => setField('requireAuthorizedPaths', event.target.checked === true),
        }),
        h('div', null,
          h('label', { className: 'dshCouncilCheckLabel', htmlFor: 'dsh-council-require-authorized-paths' }, 'Require authorized paths'),
          h('p', { className: 'dshCouncilHint' }, 'Refuse a code run that would write files unless it names the authorized paths first.'))),
    ),
    ]),

    panel('agents', [
      h(Section, {
        key: 'agents',
        title: 'Seat agents',
        description: 'The council is built from area agents. Enable the shipped defaults and add your own agents; the lead selects the council from this roster.',
      },
        councilSettingsAgentsEditor({
          draft,
          payload,
          errors,
          warnings,
          disabled,
          setDefaultAgent,
          addAgent,
          updateAgent,
          moveAgent,
          removeAgent,
          setAgentProvider,
        }),
      ),
    ]),

    panel('models', [
    h(Section, {
      key: 'models',
      title: 'Role models',
      description: 'Per-role provider, model and reasoning effort. Inherit active model (the default) uses the calling session’s active route. Routes come from the host catalog; when the host reports an allowed-route policy only permitted routes are offered.',
    },
      councilSettingsRoleTable({ draft, payload, errors, warnings, disabled, setRoute }),
      h('p', { className: 'dshCouncilHint' }, allowedRoutes === null
        ? 'This host exposes no allowed-route policy, so only the calling session’s inherited active route and the explicit overrides above are usable.'
        : 'Only routes authorized for the current session are listed (' + String(allowedRoutes.size) + ' authorized route' + (allowedRoutes.size === 1 ? '' : 's') + ').'),
    ),
    h(Section, {
      key: 'routes',
      title: 'Extra allowed routes',
      description: 'Used only when the host exposes no session policy. Empty means only the inherited active route plus the per-role overrides above are allowed.',
    },
      h(CouncilSettingsRoutesEditor, {
        payload,
        routes: draft.extraAllowedRoutes,
        disabled,
        error: errors.extraAllowedRoutes,
        onChange: routes => update(current => Object.assign({}, current, { extraAllowedRoutes: routes })),
      }),
    ),
    ]),

    panel('runtime', [
    h(Section, {
      key: 'background',
      title: 'Background councils',
      description: 'Let a council run while you keep using this chat: the tool returns immediately and the report arrives as a message when the run ends. Multiple councils can run at once, each under its own run id.',
    },
      CouncilSettingsBackgroundEditor({
        background: draft.background,
        disabled,
        error: errors.background,
        onChange: background => update(current => Object.assign({}, current, { background })),
      }),
    ),

    h(Section, {
      key: 'fallback',
      title: 'Model fallback',
      description: 'Optional recovery when a child\'s provider fails or stalls: retry that step on another model/provider, in your order, inside the same run. Off by default.',
    },
      CouncilSettingsFallbackEditor({
        payload,
        fallback: draft.fallback,
        disabled,
        error: errors.fallback,
        onChange: fallback => update(current => Object.assign({}, current, { fallback })),
      }),
    ),
    ]),

    panel('prompts', [
      h(Section, {
        key: 'prompts',
        title: 'Prompt overrides',
        description: 'Each role starts from the shipped prompt. Edit a box to save an override; Reset to default removes it. Placeholder names are host-provided when available.',
      },
        councilSettingsPromptEditor({ draft, payload, disabled, setPrompt, resetPrompt }),
      ),
    ]),

    saveError === '' ? null : h('div', { className: 'dshCouncilAlert', role: 'alert' },
      h('div', { className: 'dshCouncilNotice' },
        h('span', null, 'Save failed: ' + saveError),
        h(Button, { variant: 'ghost', onClick: closeError, children: 'Dismiss' })),
      Object.keys(serverFieldErrors).length === 0 ? null : h('ul', { className: 'dshCouncilAlertList' },
        Object.keys(serverFieldErrors).map(key => h('li', { key }, key + ': ' + serverFieldErrors[key])))),
    attempted && validation.errorCount > 0 ? h('div', { className: 'dshCouncilAlert', role: 'alert' },
      'Fix ' + String(validation.errorCount) + ' field' + (validation.errorCount === 1 ? '' : 's') + ' before saving.') : null,

    h('div', { className: 'dshCouncilSettingsActions' },
      h(Button, {
        variant: 'primary',
        disabled: dirty === false || saving,
        onClick: save,
        children: saving ? 'Saving…' : (changedCount > 1 ? 'Save ' + String(changedCount) + ' changes' : 'Save changes'),
      }),
      h(Button, { onClick: reload, disabled: saving, title: 'Reload from the host and discard local edits', children: 'Reload' }),
      h(Button, { variant: 'ghost', onClick: discard, disabled: dirty === false || saving, children: 'Discard changes' }),
      h('span', { className: statusClass, role: 'status' }, statusText)),
  )
}

/** Settings entry point: loads the panel data and renders the form or the error state. */
function CouncilSettingsSection(props) {
  void props
  const state = useAsync(() => councilSettingsGetConfig(), [])
  if (state.status === 'loading') {
    return h('section', { className: 'dshCouncilSettings', 'aria-label': 'Council Review settings' },
      h('h2', { className: 'dshCouncilSettingsTitle' }, 'Council Review'),
      h('p', { className: 'dshCouncilHint', role: 'status' }, 'Loading council configuration…'))
  }
  if (state.status === 'error') {
    const message = state.error instanceof Error ? state.error.message : String(state.error)
    return h('section', { className: 'dshCouncilSettings', 'aria-label': 'Council Review settings' },
      h('h2', { className: 'dshCouncilSettingsTitle' }, 'Council Review'),
      h('p', { className: 'dshCouncilSettingsIntro' }, 'A lead assembles a weighted council of independent reviewers that vote on a revision.'),
      h('div', { className: 'dshCouncilAlert', role: 'alert' },
        h('div', { className: 'dshCouncilNotice' },
          h('span', null, 'Council settings could not be loaded: ' + message),
          h(Button, { variant: 'primary', onClick: state.reload, children: 'Retry' }))))
  }
  return h(CouncilSettingsForm, { payload: state.value, onReload: state.reload })
}

/** Navigation icon for Settings → Council Review (gavel + bench). */
function CouncilSettingsIcon(props) {
  const size = props !== null && props !== undefined && typeof props.size === 'number' ? props.size : 16
  const active = props !== null && props !== undefined && props.active === true
  return h('svg', {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: active ? 1.9 : 1.6,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  },
  h('path', { d: 'M2.8 20.7h7.4' }),
  h('path', { d: 'M5 3.2 11.9 10.1' }),
  h('path', { d: 'M9.2 1.4 17.5 9.7' }),
  h('path', { d: 'M14.1 6.4 8.5 12' }),
  h('path', { d: 'M15.6 15.2 21.2 20.8' }),
  h('path', { d: 'M17.1 9.8 21 13.7' }))
}

/**
 * Register the Settings → Council Review section and its nav icon. Called by
 * the boot part; `ctx.slots` is the only client service this part needs.
 * @param {object} ctx - client plugin context.
 */
function registerCouncilSettings(ctx) {
  if (ctx === null || ctx === undefined || ctx.slots === undefined || typeof ctx.slots.inject !== 'function') return
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'council-review',
    order: 27,
    label: 'Council Review',
  }, CouncilSettingsSection))
  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon',
    id: 'council-review',
    label: 'Council Review',
  }, CouncilSettingsIcon))
}
