/**
 * Registry of detached council runs owned by this plugin instance.
 *
 * The `/council` command returns immediately and lets the run continue in the
 * background, so the invocation's own abort signal must NOT own the run
 * lifetime: a page reload would otherwise kill a five-minute review. This
 * registry keeps each run's private AbortController so the Council Room's
 * Cancel action, plugin unload, and tests can cancel it deterministically.
 */

/**
 * Create an active-run registry.
 * @returns {{
 *   begin: (runId: string, controller: AbortController, sessionId?: string) => void,
 *   end: (runId: string) => void,
 *   cancel: (runId: string) => boolean,
 *   has: (runId: string) => boolean,
 *   size: () => number,
 *   listForSession: (sessionId: string) => string[],
 *   countForSession: (sessionId: string) => number,
 *   abortAll: (reason?: string) => void,
 * }} registry
 */
export function createActiveRuns() {
  /** @type {Map<string, { controller: AbortController, startedAt: number, sessionId?: string }>} */
  const active = new Map()
  return {
    begin(runId, controller, sessionId) {
      if (typeof runId !== 'string' || runId === '' || controller === undefined) return
      active.set(runId, { controller, startedAt: Date.now(), ...sessionId === undefined ? {} : { sessionId } })
    },
    end(runId) {
      active.delete(runId)
    },
    cancel(runId) {
      const entry = active.get(runId)
      if (entry === undefined) return false
      entry.controller.abort('cancelled by user')
      return true
    },
    has(runId) {
      return active.has(runId)
    },
    size() {
      return active.size
    },
    listForSession(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return []
      const ids = []
      for (const [runId, entry] of active) {
        if (entry.sessionId === sessionId) ids.push(runId)
      }
      return ids
    },
    countForSession(sessionId) {
      return this.listForSession(sessionId).length
    },
    abortAll(reason = 'plugin unloading') {
      for (const entry of active.values()) {
        try { entry.controller.abort(reason) } catch { /* already aborted */ }
      }
    },
  }
}
