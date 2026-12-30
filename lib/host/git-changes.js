/**
 * Best-effort git worktree observation for the apply-mode authorization gate.
 * Optional: any git failure yields available:false and the host falls back to the
 * declared patch/filesChanged set.
 */
import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'

const defaultExecFile = promisify(execFileCallback)

/** Parse NUL-separated -z path lists. */
export function parseNameListZ(stdout) {
  return String(stdout ?? '').split('\0').map(item => item.trim()).filter(Boolean)
}

/**
 * @param {{ execFile?: (file: string, args: string[], options: object) => Promise<{ stdout: string }> }} [options]
 */
export function createGitInspector({ execFile } = {}) {
  const run = execFile
    ?? ((file, args, options) => defaultExecFile(file, args, options).then(result => result.stdout))

  async function listPaths(root, args) {
    try {
      const output = await run('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 5000 })
      const stdout = typeof output === 'string' ? output : output?.stdout ?? ''
      return parseNameListZ(stdout)
    } catch {
      return null
    }
  }

  return {
    /** Snapshot tracked-vs-HEAD changes plus untracked files. */
    async snapshot(root) {
      const [tracked, untracked] = await Promise.all([
        listPaths(root, ['diff', '--name-only', '--relative', '-z', 'HEAD']),
        listPaths(root, ['ls-files', '--others', '--exclude-standard', '-z']),
      ])
      if (tracked === null && untracked === null) return { available: false, paths: new Set() }
      return { available: true, paths: new Set([...(tracked ?? []), ...(untracked ?? [])]) }
    },

    /** Paths present now that were absent from the baseline snapshot. */
    async delta(root, baseline) {
      if (baseline?.available !== true) return []
      const current = await this.snapshot(root)
      if (current.available !== true) return []
      return [...current.paths].filter(path => !baseline.paths.has(path))
    },
  }
}
