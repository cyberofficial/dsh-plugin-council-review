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
  describeRoute, isFallbackEligible, nextRouteIndex, resolveAttemptEffort, routeKeyOf,
} from '../engine/fallback.js'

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
 * @param {number} ms - delay
 * @param {AbortSignal | undefined} signal - run signal
 * @returns {Promise<void>} settles after the delay
 */
function cancellableDelay(ms, signal) {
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

/**
 * Build the fallback controller for one run.
 *
 * @param {{
 *   run: Record<string, any>,
 *   chains: Record<string, object[]>,
 *   fallback: Record<string, any>,
 *   catalog: object[],
 *   pinnedEffort: string | undefined,
 *   signal: AbortSignal | undefined,
 *   emit: (phase: string, message: string, extra?: object) => object,
 * }} input - run wiring
 * @returns {object} controller
 */
export function createFallbackController({ run, chains, fallback, catalog, pinnedEffort, signal, emit }) {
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
   * Attempt chain for one role.
   * @param {string} role - council role
   * @returns {object[]} route chain (primary first)
   */
  const chainFor = (role) => {
    const chain = chains?.[role]
    return Array.isArray(chain) && chain.length > 0 ? chain : []
  }

  /**
   * First route a new step should try: route 0, or the first route not marked
   * dead by `sticky: 'run'` (a provider that died is not probed again).
   * @param {string} role - council role
   * @returns {number} chain index
   */
  const startIndexFor = (role) => {
    const chain = chainFor(role)
    if (sticky !== 'run') return 0
    for (let index = 0; index < chain.length; index += 1) {
      if (!deadRoutes.has(routeKeyOf(chain[index]))) return index
    }
    return 0
  }

  /**
   * Route + effort for one attempt index.
   * @param {string} role - council role
   * @param {number} index - chain index
   * @returns {{ route: object, reasoningEffort?: string, effortDropped: boolean, index: number }} attempt target
   */
  const targetFor = (role, index) => {
    const chain = chainFor(role)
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
   *   role: string,
   *   currentIndex: number,
   *   stopReason?: string,
   *   code?: string,
   *   reason: 'error' | 'timeout',
   *   round?: number,
   *   seatId?: string,
   * }} input - failure facts
   * @returns {{ retry: false } | { retry: true, next: object, delayMs: number }} decision
   */
  const decide = ({ role, currentIndex, stopReason, code, reason, round, seatId }) => {
    if (!enabled) return { retry: false }
    const chain = chainFor(role)
    if (chain.length <= 1) return { retry: false }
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
      emit('fallback-exhausted', `no usable fallback route remains for ${role}`)
      return { retry: false }
    }
    const from = chain[currentIndex]
    const to = chain[nextIndex]
    switchesUsed += 1
    const pending = {
      at: new Date().toISOString(),
      round: Number.isInteger(round) ? round : run.round,
      role,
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
