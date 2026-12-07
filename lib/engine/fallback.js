/**
 * Ordered, loopable model-fallback policy (pure; no Cordis context, no I/O).
 *
 * A step ("one child activation") walks an ordered route chain: the role's
 * primary route first, then the user's fallback routes. A route is abandoned
 * when its child reports an eligible failure, or when it exceeds the configured
 * time limit (the orchestrator disposes that activation and continues). With
 * `loop` enabled the walk wraps back to the first route, bounded by the switch
 * budgets so it can never run unbounded.
 *
 * Spike result this module assumes (docs/CONTRACTS.md §6): an in-turn model
 * switch is impossible, because the agent loop captures the step's selection
 * once (`agent-loop/src/agent.ts:294`) and reuses it for every retry of that
 * step, rejecting a mid-step route change (`:641-646`). Fallback therefore always
 * starts a fresh activation with explicit `agentOptions`.
 */

import { reasoningEffortsFor, validateSelection } from './models.js'

/** Stop reasons a fallback may react to; `aborted` never falls back. */
export const DEFAULT_ELIGIBLE_STOP_REASONS = Object.freeze(['error'])

/** Provider failure codes a fallback may react to (see dsh-llm/src/error.ts). */
export const DEFAULT_ELIGIBLE_CODES = Object.freeze([
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  'EMPTY_RESPONSE',
  'MALFORMED_RESPONSE',
  'STREAM_CLOSED',
  'QUOTA',
  'PI_AI_ERROR',
  'NO_ADAPTER',
  'AUTH',
  'MISSING_CREDENTIAL',
  'INVALID_CREDENTIAL',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'ACCOUNT_TOKEN_INVALID',
])

/** Codes a fallback must never react to: the route is not the problem. */
export const NEVER_FALLBACK_CODES = Object.freeze([
  'ABORTED',
  'CONTEXT_WINDOW_EXCEEDED',
  'IMAGE_OFFLOAD_REQUIRED',
])

/** Ship defaults for the `fallback` settings block. */
export const FALLBACK_DEFAULTS = Object.freeze({
  enabled: false,
  routes: Object.freeze([]),
  perRole: Object.freeze({ lead: null, reviewer: null, security: null, compiler: null, worker: null }),
  loop: false,
  maxSwitches: 6,
  maxRunSwitches: 60,
  timeLimitSeconds: 0,
  delayMs: 1500,
  sticky: 'run',
  eligibleStopReasons: DEFAULT_ELIGIBLE_STOP_REASONS,
  eligibleCodes: DEFAULT_ELIGIBLE_CODES,
})

/** Roles that can carry a fallback chain. */
export const FALLBACK_ROLES = Object.freeze(['lead', 'reviewer', 'security', 'compiler', 'worker'])

/** Switch modes. */
export const STICKY_MODES = Object.freeze(['run', 'step'])

/** @param {unknown} value @returns {boolean} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value @returns {string} */
function readString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Stable identity of one attempt route.
 * @param {{ provider?: string, model?: string, reasoningEffort?: string }} route - route
 * @returns {string} key
 */
export function routeKeyOf(route) {
  const provider = readString(route?.provider)
  const model = readString(route?.model)
  const effort = readString(route?.reasoningEffort)
  return `${provider}/${model}${effort === '' ? '' : '#' + effort}`
}

/**
 * Human label for a route.
 * @param {{ provider?: string, model?: string, reasoningEffort?: string }} route - route
 * @returns {string} label
 */
export function describeRoute(route) {
  const base = `${readString(route?.provider)}/${readString(route?.model)}`
  const effort = readString(route?.reasoningEffort)
  return effort === '' ? base : `${base} (${effort})`
}

/**
 * Normalize a raw fallback settings block, reporting every problem at once.
 * @param {unknown} input - stored or submitted settings value
 * @returns {{ ok: true, fallback: Record<string, unknown> } | { ok: false, errors: { path: string, message: string }[] }} result
 */
export function normalizeFallbackConfig(input) {
  const raw = isPlainObject(input) ? input : {}
  /** @type {{ path: string, message: string }[]} */
  const errors = []
  const boolean = (value, path, fallback) => {
    if (value === undefined || value === null) return fallback
    if (typeof value !== 'boolean') {
      errors.push({ path, message: 'must be true or false' })
      return fallback
    }
    return value
  }
  const integer = (value, path, fallback, min, max) => {
    if (value === undefined || value === null) return fallback
    if (!Number.isInteger(value) || value < min || value > max) {
      errors.push({ path, message: `must be an integer between ${min} and ${max}` })
      return fallback
    }
    return value
  }
  const stringList = (value, path, fallback) => {
    if (value === undefined || value === null) return [...fallback]
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || item.trim() === '')) {
      errors.push({ path, message: 'must be an array of non-empty strings' })
      return [...fallback]
    }
    return value.map(item => item.trim())
  }

  const enabled = boolean(raw.enabled, 'fallback.enabled', FALLBACK_DEFAULTS.enabled)
  const loop = boolean(raw.loop, 'fallback.loop', FALLBACK_DEFAULTS.loop)
  const maxSwitches = integer(raw.maxSwitches, 'fallback.maxSwitches', FALLBACK_DEFAULTS.maxSwitches, 1, 50)
  const maxRunSwitches = integer(raw.maxRunSwitches, 'fallback.maxRunSwitches', FALLBACK_DEFAULTS.maxRunSwitches, 1, 500)
  const timeLimitSeconds = integer(raw.timeLimitSeconds, 'fallback.timeLimitSeconds', FALLBACK_DEFAULTS.timeLimitSeconds, 0, 24 * 60 * 60)
  const delayMs = integer(raw.delayMs, 'fallback.delayMs', FALLBACK_DEFAULTS.delayMs, 0, 60_000)
  const stickyRaw = raw.sticky === undefined || raw.sticky === null ? FALLBACK_DEFAULTS.sticky : raw.sticky
  if (!STICKY_MODES.includes(stickyRaw)) {
    errors.push({ path: 'fallback.sticky', message: `must be one of ${STICKY_MODES.join(', ')}` })
  }
  const sticky = STICKY_MODES.includes(stickyRaw) ? stickyRaw : FALLBACK_DEFAULTS.sticky
  const eligibleStopReasons = stringList(raw.eligibleStopReasons, 'fallback.eligibleStopReasons', DEFAULT_ELIGIBLE_STOP_REASONS)
  const eligibleCodes = stringList(raw.eligibleCodes, 'fallback.eligibleCodes', DEFAULT_ELIGIBLE_CODES)

  const routes = []
  if (raw.routes !== undefined && raw.routes !== null) {
    if (!Array.isArray(raw.routes)) {
      errors.push({ path: 'fallback.routes', message: 'must be an array of route objects' })
    } else {
      raw.routes.forEach((candidate, index) => {
        if (!isPlainObject(candidate)) {
          errors.push({ path: `fallback.routes.${index}`, message: 'must be an object with provider and model' })
          return
        }
        const provider = readString(candidate.provider)
        const model = readString(candidate.model)
        if (provider === '' || model === '') {
          errors.push({ path: `fallback.routes.${index}`, message: 'provider and model are both required' })
          return
        }
        const effort = readString(candidate.reasoningEffort)
        routes.push({ provider, model, ...effort === '' ? {} : { reasoningEffort: effort } })
      })
    }
  }

  const perRole = {}
  const rawPerRole = isPlainObject(raw.perRole) ? raw.perRole : {}
  for (const role of FALLBACK_ROLES) {
    const chain = rawPerRole[role]
    if (chain === undefined || chain === null) {
      perRole[role] = null
      continue
    }
    if (!Array.isArray(chain)) {
      errors.push({ path: `fallback.perRole.${role}`, message: 'must be an array of route objects or null' })
      perRole[role] = null
      continue
    }
    const parsed = []
    chain.forEach((candidate, index) => {
      if (!isPlainObject(candidate)) {
        errors.push({ path: `fallback.perRole.${role}.${index}`, message: 'must be an object with provider and model' })
        return
      }
      const provider = readString(candidate.provider)
      const model = readString(candidate.model)
      if (provider === '' || model === '') {
        errors.push({ path: `fallback.perRole.${role}.${index}`, message: 'provider and model are both required' })
        return
      }
      const effort = readString(candidate.reasoningEffort)
      parsed.push({ provider, model, ...effort === '' ? {} : { reasoningEffort: effort } })
    })
    perRole[role] = parsed
  }

  const activeChains = FALLBACK_ROLES.filter(role => Array.isArray(perRole[role]) && perRole[role].length > 0)
  if (enabled && routes.length === 0 && activeChains.length === 0) {
    errors.push({
      path: 'fallback.routes',
      message: 'fallback is enabled but no fallback route is configured; add at least one route or turn fallback off',
    })
  }

  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    fallback: {
      enabled,
      routes,
      perRole,
      loop,
      maxSwitches,
      maxRunSwitches,
      timeLimitSeconds,
      delayMs,
      sticky,
      eligibleStopReasons,
      eligibleCodes,
    },
  }
}

/**
 * The user-configured fallback routes for one role (empty when none).
 * @param {Record<string, unknown>} fallback - normalized fallback settings
 * @param {string} role - council role
 * @returns {object[]} configured routes, in user order
 */
export function configuredRoutesFor(fallback, role) {
  if (!isPlainObject(fallback) || fallback.enabled !== true) return []
  const perRole = isPlainObject(fallback.perRole) ? fallback.perRole[role] : null
  if (Array.isArray(perRole) && perRole.length > 0) return perRole
  return Array.isArray(fallback.routes) ? fallback.routes : []
}

/**
 * Build the ordered attempt chain for every role: primary first, then the
 * configured fallback routes. Duplicates (including a fallback route equal to
 * that role's primary) are dropped, and every added route is validated against
 * the live catalog and the session's permitted child routes.
 *
 * @param {{
 *   fallback: Record<string, unknown>,
 *   primaryRoutes: Record<string, object>,
 *   catalog: object[],
 *   allowedRoutes: object[] | undefined,
 *   inherited: object,
 * }} input - resolution input
 * @returns {{ ok: true, chains: Record<string, object[]> } | { ok: false, errors: { role: string, index: number, code: string, message: string }[] }} result
 */
export function resolveFallbackChains({ fallback, primaryRoutes, catalog, allowedRoutes, inherited } = {}) {
  /** @type {{ role: string, index: number, code: string, message: string }[]} */
  const errors = []
  const chains = {}
  for (const role of FALLBACK_ROLES) {
    const primary = isPlainObject(primaryRoutes?.[role]) ? primaryRoutes[role] : undefined
    if (primary === undefined) {
      chains[role] = []
      continue
    }
    const chain = [{ ...primary }]
    const seen = new Set([routeKeyOf(primary)])
    const configured = configuredRoutesFor(fallback, role)
    configured.forEach((candidate, index) => {
      const selection = {
        provider: readString(candidate.provider),
        model: readString(candidate.model),
        ...readString(candidate.reasoningEffort) === '' ? {} : { reasoningEffort: readString(candidate.reasoningEffort) },
      }
      const result = validateSelection({ selection, catalog, allowedRoutes, inherited })
      if (result.ok !== true) {
        errors.push({ role, index, code: result.code, message: result.message })
        return
      }
      const key = routeKeyOf(result.route)
      if (seen.has(key)) return
      seen.add(key)
      chain.push({ ...result.route })
    })
    chains[role] = chain
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, chains }
}

/**
 * The effort one attempt should request.
 *
 * A pinned run effort reaches only models whose discovered effort list accepts
 * it: unknown metadata keeps the value (the provider arbitrates), a known
 * mismatch drops to the route's own effort, then to the model default.
 *
 * @param {{ route: object, pinnedEffort: string | undefined, catalog: object[] }} input - attempt facts
 * @returns {{ reasoningEffort?: string, dropped: boolean }} effort decision
 */
export function resolveAttemptEffort({ route, pinnedEffort, catalog } = {}) {
  const routeEffort = readString(route?.reasoningEffort)
  if (pinnedEffort === undefined) {
    return routeEffort === '' ? { dropped: false } : { reasoningEffort: routeEffort, dropped: false }
  }
  const efforts = reasoningEffortsFor(catalog, route)
  if (efforts.length === 0 || efforts.includes(pinnedEffort)) {
    return { reasoningEffort: pinnedEffort, dropped: false }
  }
  if (routeEffort !== '' && efforts.includes(routeEffort)) {
    return { reasoningEffort: routeEffort, dropped: true }
  }
  return { dropped: true }
}

/**
 * Whether one finished attempt should be abandoned and retried on another route.
 * @param {{ stopReason?: string, code?: string, eligibleStopReasons?: string[], eligibleCodes?: string[] }} input - attempt outcome
 * @returns {boolean} whether fallback applies
 */
export function isFallbackEligible({ stopReason, code, eligibleStopReasons, eligibleCodes } = {}) {
  const reason = readString(stopReason)
  const failureCode = readString(code)
  if (NEVER_FALLBACK_CODES.includes(failureCode)) return false
  const reasons = Array.isArray(eligibleStopReasons) && eligibleStopReasons.length > 0
    ? eligibleStopReasons
    : DEFAULT_ELIGIBLE_STOP_REASONS
  if (reason !== '' && reasons.includes(reason)) return true
  if (failureCode === '') return false
  const codes = Array.isArray(eligibleCodes) && eligibleCodes.length > 0 ? eligibleCodes : DEFAULT_ELIGIBLE_CODES
  return codes.includes(failureCode)
}

/**
 * Index of the next route to try, or undefined when the chain is exhausted.
 *
 * `loop: false` walks forward and stops at the end. `loop: true` wraps to the
 * first route so any number of routes can be cycled, bounded by the caller's
 * switch budget. Routes marked dead (`sticky: 'run'`) are skipped; when every
 * route is dead the walk ends immediately.
 *
 * @param {{
 *   chain: object[],
 *   currentIndex: number,
 *   loop: boolean,
 *   deadRoutes?: Set<string>,
 *   switchesUsed: number,
 *   maxSwitches: number,
 * }} input - walk state
 * @returns {number | undefined} next chain index
 */
export function nextRouteIndex({ chain, currentIndex, loop, deadRoutes, switchesUsed, maxSwitches } = {}) {
  const routes = Array.isArray(chain) ? chain : []
  if (routes.length === 0) return undefined
  if (Number.isInteger(maxSwitches) && switchesUsed >= maxSwitches) return undefined
  const dead = deadRoutes instanceof Set ? deadRoutes : new Set()
  const total = loop ? routes.length * Math.max(1, maxSwitches - switchesUsed) : routes.length
  for (let offset = 1; offset <= total; offset += 1) {
    const index = loop
      ? (currentIndex + offset) % routes.length
      : currentIndex + offset
    if (!loop && index >= routes.length) return undefined
    if (dead.has(routeKeyOf(routes[index]))) continue
    return index
  }
  return undefined
}
