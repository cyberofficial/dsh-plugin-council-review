/**
 * Run-scoped fallback controller (host half).
 *
 * Owns, for one council run: the per-role attempt chain, the switch budgets, the
 * dead-route set (`sticky: 'run'`), the cancellable delay and deadline timers,
 * and the recorded switches. It contains no model calls itself: the orchestrator
 * starts each activation and hands the controller the outcome.
 *
 * Time-based fallback is plugin-owned, because the harness exposes no per-request
 * timeout: a deadline race in the orchestrator disposes the stalled activation
 * (`AgentHandle.dispose()` stops/drains the child — dsh-agent/src/index.ts:156-171)
 * and the controller moves the step to the next route.
 */

import {
  configuredRoutesFor, describeRoute, FALLBACK_ROLES, isFallbackEligible, nextRouteIndex,
  resolveAttemptEffort, routeKeyOf,
} from '../engine/fallback.js'
import { validateSelection } from '../engine/models.js'

/** Cancellation-shaped error raised when the run aborts during a wait. */
function abortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error('council run aborted')
  error.name = 'AbortError'
  return error
}

/**
 * Wait for `ms`, rejecting as soon as the run signal aborts.
 *
 * Shared with the activation runtime: waiting out a transient subagent-capacity
 * rejection must obey the same cancellation contract as a fallback delay.
 * @param {number} ms - delay
 * @param {AbortSignal | undefined} signal - run signal
 * @returns {Promise<void>} settles after the delay
 */
export function cancellableDelay(ms, signal) {
  if (!Number.isFinite(ms) || ms <= 0) {
    if (signal?.aborted) return Promise.reject(abortError(signal))
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError(signal))
    }
    if (signal === undefined) return
    if (signal.aborted) {
      clearTimeout(timer)
      reject(abortError(signal))
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** @param {unknown} value @returns {boolean} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validate the configured fallback routes per role, independently of the role's
 * primary route.
 *
 * `resolveFallbackChains` dedupes a fallback route against the ROLE primary,
 * which is right for role steps but wrong for a seat carrying its own agent
 * model: an agent seat must still be able to fall back to the reviewer route.
 * The orchestrator keeps this list so every step can build its own chain.
 *
 * @param {{ fallback: Record<string, any>, catalog: object[], allowedRoutes?: object[], inherited?: object }} input
 * @returns {{ ok: true, routes: Record<string, object[]> }
 *          | { ok: false, errors: { role: string, index: number, code: string, message: string }[] }}
 */
export function resolveFallbackRoutes({ fallback, catalog, allowedRoutes, inherited } = {}) {
  /** @type {Record<string, object[]>} */
  const routes = {}
  /** @type {{ role: string, index: number, code: string, message: string }[]} */
  const errors = []
  for (const role of FALLBACK_ROLES) {
    /** @type {object[]} */
    const list = []
    configuredRoutesFor(fallback, role).forEach((candidate, index) => {
      const selection = {
        provider: typeof candidate?.provider === 'string' ? candidate.provider.trim() : '',
        model: typeof candidate?.model === 'string' ? candidate.model.trim() : '',
        ...typeof candidate?.reasoningEffort !== 'string' || candidate.reasoningEffort.trim() === ''
          ? {}
          : { reasoningEffort: candidate.reasoningEffort.trim() },
      }
      const validated = validateSelection({ selection, catalog, allowedRoutes, inherited })
      if (validated.ok !== true) {
        errors.push({ role, index, code: validated.code, message: validated.message })
        return
      }
      const key = routeKeyOf(validated.route)
      if (!list.some(route => routeKeyOf(route) === key)) list.push({ ...validated.route })
    })
    routes[role] = list
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, routes }
}

/**
 * Attempt chain for one step: the step's explicit primary route first, then the
 * configured fallback routes for that role (deduped against the primary).
 *
 * The primary route is a PARAMETER because a council seat may carry its own
 * agent model: the precomputed per-role chain alone would silently ignore it.
 *
 * @param {{ chains?: Record<string, object[]>, fallbacks?: Record<string, object[]> }} sources - run route tables
 * @param {object | undefined} primaryRoute - route this step must try first
 * @param {string} role - council role
 * @returns {object[]} route chain (primary first)
 */
function buildChain(sources, primaryRoute, role) {
  const roleChain = Array.isArray(sources?.chains?.[role]) ? sources.chains[role] : []
  const configured = Array.isArray(sources?.fallbacks?.[role])
    ? sources.fallbacks[role]
    : roleChain.slice(1)
  const base = isPlainObject(primaryRoute) ? primaryRoute : roleChain[0]
  if (!isPlainObject(base)) return []
  const baseKey = routeKeyOf(base)
  const rest = configured
    .filter(route => isPlainObject(route) && routeKeyOf(route) !== baseKey)
  return [{ ...base }, ...rest]
}

/**
 * Build the fallback controller for one run.
 *
 * @param {{
 *   run: Record<string, any>,
 *   chains: Record<string, object[]>,
 *   fallbacks?: Record<string, object[]>,
 *   fallback: Record<string, any>,
 *   catalog: object[],
 *   pinnedEffort: string | undefined,
 *   signal: AbortSignal | undefined,
 *   emit: (phase: string, message: string, extra?: object) => object,
 * }} input - run wiring
 * @returns {object} controller
 */
export function createFallbackController({ run, chains, fallbacks, fallback, catalog, pinnedEffort, signal, emit }) {
  const sources = { chains, fallbacks }
  const enabled = fallback?.enabled === true
  const loop = fallback?.loop === true
  const perStepSwitches = fallback?.maxSwitches ?? 6
  const runSwitches = fallback?.maxRunSwitches ?? 60
  const maxSwitches = Math.max(1, perStepSwitches)
  const maxRunSwitches = Math.max(1, runSwitches)
  const sticky = fallback?.sticky === 'step' ? 'step' : 'run'
  const delayMs = Number.isFinite(fallback?.delayMs) ? Math.max(0, fallback.delayMs) : 0
  const timeLimitSeconds = Number.isFinite(fallback?.timeLimitSeconds) ? Math.max(0, fallback.timeLimitSeconds) : 0
  const eligibleStopReasons = fallback?.eligibleStopReasons
  const eligibleCodes = fallback?.eligibleCodes
  /** @type {Set<string>} */
  const deadRoutes = new Set()
  let switchesUsed = 0

  /**
   * Attempt chain for one step: explicit primary route, then the role fallbacks.
   * @param {string} role - council role
   * @param {object | undefined} primaryRoute - route this step must try first
   * @returns {object[]} route chain (primary first)
   */
  const chainFor = (role, primaryRoute) => buildChain(sources, primaryRoute, role)

  /**
   * First route a new step should try: route 0, or the first route not marked
   * dead by `sticky: 'run'` (a provider that died is not probed again).
   * @param {object[]} chain - attempt chain for the step
   * @returns {number} chain index
   */
  const startIndexFor = (chain) => {
    if (!Array.isArray(chain) || chain.length === 0) return 0
    if (sticky !== 'run') return 0
    for (let index = 0; index < chain.length; index += 1) {
      if (!deadRoutes.has(routeKeyOf(chain[index]))) return index
    }
    return 0
  }

  /**
   * Route + effort for one attempt index.
   * @param {object[]} chain - attempt chain for the step
   * @param {number} index - chain index
   * @returns {{ route: object, reasoningEffort?: string, effortDropped: boolean, index: number }} attempt target
   */
  const targetFor = (chain, index) => {
    const route = chain[index] ?? chain[0]
    const effort = resolveAttemptEffort({ route, pinnedEffort, catalog })
    return {
      route,
      index,
      effortDropped: effort.dropped,
      ...effort.reasoningEffort === undefined ? {} : { reasoningEffort: effort.reasoningEffort },
    }
  }

  /**
   * Decide the next attempt after one failed/timed-out attempt.
   * @param {{
   *   chain: object[],
   *   currentIndex: number,
   *   stopReason?: string,
   *   code?: string,
   *   reason: 'error' | 'timeout',
   *   round?: number,
   *   seatId?: string,
   *   role?: string,
   * }} input - failure facts
   * @returns {{ retry: false } | { retry: true, next: object, delayMs: number }} decision
   */
  const decide = ({ chain, currentIndex, stopReason, code, reason, round, seatId, role }) => {
    if (!enabled) return { retry: false }
    const routes = Array.isArray(chain) ? chain : []
    if (routes.length <= 1) return { retry: false }
    const roleName = typeof role === 'string' && role !== '' ? role : 'council'
    const timedOut = reason === 'timeout'
    if (!timedOut && !isFallbackEligible({ stopReason, code, eligibleStopReasons, eligibleCodes })) {
      return { retry: false }
    }
    if (switchesUsed >= maxRunSwitches) {
      emit('fallback-exhausted', `fallback budget ${maxRunSwitches} reached for this run`)
      return { retry: false }
    }
    if (sticky === 'run') deadRoutes.add(routeKeyOf(chain[currentIndex]))
    const nextIndex = nextRouteIndex({
      chain,
      currentIndex,
      loop,
      deadRoutes: sticky === 'run' ? deadRoutes : new Set(),
      switchesUsed,
      maxSwitches,
    })
    if (nextIndex === undefined) {
      emit('fallback-exhausted', `no usable fallback route remains for ${roleName}`)
      return { retry: false }
    }
    const from = chain[currentIndex]
    const to = chain[nextIndex]
    switchesUsed += 1
    const pending = {
      at: new Date().toISOString(),
      round: Number.isInteger(round) ? round : run.round,
      role: roleName,
      ...seatId === undefined ? {} : { seatId },
      attempt: switchesUsed,
      reason,
      ...stopReason === undefined ? {} : { stopReason },
      ...code === undefined ? {} : { code },
      from: { ...from },
      to: { ...to },
    }
    return {
      retry: true,
      pending,
      next: {
        route: to,
        index: nextIndex,
        effortDropped: resolveAttemptEffort({ route: to, pinnedEffort, catalog }).dropped,
        ...resolveAttemptEffort({ route: to, pinnedEffort, catalog }).reasoningEffort === undefined
          ? {}
          : { reasoningEffort: resolveAttemptEffort({ route: to, pinnedEffort, catalog }).reasoningEffort },
      },
      delayMs,
    }
  }

  /**
   * Record a switch that is actually about to happen (after any delay, before
   * the next activation). A cancelled wait never reaches this point, so a
   * cancelled run records only work it performed.
   * @param {{ pending: object, next: object }} decision - decision from decide()
   */
  const commit = (decision) => {
    const record = decision?.pending
    if (record === undefined) return
    run.fallbacks = Array.isArray(run.fallbacks) ? run.fallbacks : []
    run.fallbacks.push(record)
    run.fallbackBudget = { used: switchesUsed, limit: maxRunSwitches }
    emit('fallback', `${record.seatId === undefined ? record.role : `seat ${record.seatId}`} → ${describeRoute(record.to)} (${record.reason}${record.code === undefined ? '' : ': ' + record.code})`, {
      role: record.role,
      seatId: record.seatId,
      reason: record.reason,
      ...record.code === undefined ? {} : { code: record.code },
      from: routeKeyOf(record.from),
      to: routeKeyOf(record.to),
    })
  }

  return {
    enabled,
    /** Milliseconds a stalled attempt may run before it is abandoned (0 = off). */
    timeLimitMs: timeLimitSeconds > 0 ? Math.round(timeLimitSeconds * 1000) : 0,
    /** Per-step switch ceiling, exposed for the orchestrator's loop bound. */
    maxSwitchesPerStep: maxSwitches,
    chainFor,
    startIndexFor,
    targetFor,
    decide,
    commit,
    /** Wait before the next attempt; rejects with the run signal's abort. */
    wait: (ms) => cancellableDelay(ms, signal),
    /** Snapshot for the run document. */
    budget: () => ({ used: switchesUsed, limit: maxRunSwitches }),
    /** Routes currently excluded by `sticky: 'run'`. */
    deadRoutes: () => [...deadRoutes],
  }
}
