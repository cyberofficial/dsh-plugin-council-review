/**
 * Authorized-path policy for Council Review apply-mode workers.
 * Pure path/glob/patch matching; no filesystem access. Git observation is in git-changes.js.
 */
import { isAbsolute, resolve as pathResolve, relative, sep } from 'node:path'

/** Convert Windows separators to POSIX for stable pattern matching. */
export function toPosix(value) {
  return String(value ?? '').split('\\').join('/')
}

/** Resolve candidate against rootAbs; return null when it escapes the root. */
export function resolveCandidate(rootAbs, candidate) {
  const raw = String(candidate ?? '').trim()
  if (raw === '') return null
  const abs = isAbsolute(raw) ? pathResolve(raw) : pathResolve(rootAbs, raw)
  const rel = relative(rootAbs, abs)
  if (rel === '') return { abs, rel: '' }
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return null
  return { abs, rel: toPosix(rel) }
}

function hasGlob(pattern) {
  return /[*?[]/u.test(pattern)
}

/** Compile a small glob (*, ?, **) to an anchored RegExp. */
export function globToRegExp(glob) {
  let source = '^'
  let i = 0
  while (i < glob.length) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i += 2
        if (glob[i] === '/') { i += 1; source += '(?:.*/)?' }
        else source += '.*'
      } else { source += '[^/]*'; i += 1 }
    } else if (c === '?') { source += '[^/]'; i += 1 }
    else if ('\\^$.+()|[]{}'.includes(c)) { source += '\\' + c; i += 1 }
    else { source += c; i += 1 }
  }
  source += '$'
  return new RegExp(source, 'u')
}

function normalizePattern(pattern) {
  return toPosix(pattern).trim().replace(/^\.\//u, '').replace(/^\/+/u, '').replace(/\/+$/u, '')
}

/** Prepare raw authorized_paths; reject .. escapes and out-of-root absolutes. */
export function prepareAuthorizedPatterns(root, patterns) {
  const rootAbs = pathResolve(root)
  const prepared = []
  const errors = []
  for (const raw0 of Array.isArray(patterns) ? patterns : []) {
    const raw = String(raw0 ?? '').trim()
    if (raw === '') continue
    const posix = toPosix(raw)
    if (posix.split('/').includes('..')) {
      errors.push(`authorized path "${raw}" must not contain ".." segments`)
      continue
    }
    const driveAbsolute = /^[A-Za-z]:/u.test(raw)
    const looksAbsolute = isAbsolute(raw) || driveAbsolute || posix.startsWith('/')
    if (looksAbsolute) {
      const resolved = resolveCandidate(rootAbs, raw)
      if (resolved === null) {
        errors.push(`authorized path "${raw}" is outside the review directory "${rootAbs}"`)
        continue
      }
      prepared.push(normalizePattern(resolved.rel))
    } else {
      prepared.push(normalizePattern(posix))
    }
  }
  return { patterns: prepared, errors }
}

/** Validate raw authorized_paths before a run starts. */
export function validateAuthorizedPatterns(root, patterns) {
  return prepareAuthorizedPatterns(root, patterns).errors
}

/** Match a root-relative file path against one prepared pattern. */
export function patternMatches(relPath, pattern) {
  const p = normalizePattern(pattern)
  if (p === '') return false
  if (hasGlob(p)) return globToRegExp(p).test(relPath)
  return relPath === p || relPath.startsWith(p + '/')
}

function cleanGitPath(path) {
  let value = String(path ?? '').trim()
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
  if (value === '/dev/null') return ''
  return value.replace(/^[ab]\//u, '')
}

function splitDiffTokens(rest) {
  const tokens = []
  let i = 0
  while (i < rest.length) {
    while (i < rest.length && /\s/u.test(rest[i])) i += 1
    if (i >= rest.length) break
    if (rest[i] === '"') {
      let j = i + 1
      let current = ''
      while (j < rest.length && rest[j] !== '"') { current += rest[j]; j += 1 }
      tokens.push(current)
      i = j + 1
    } else {
      let j = i
      while (j < rest.length && !/\s/u.test(rest[j])) j += 1
      tokens.push(rest.slice(i, j))
      i = j
    }
  }
  return tokens
}

/** Extract file paths from unified-diff headers (diff --git and +++). */
export function parsePatchPaths(patch) {
  const text = String(patch ?? '')
  const paths = []
  const push = (value) => { const cleaned = cleanGitPath(value); if (cleaned !== '') paths.push(cleaned) }
  for (const line of text.split(/\r?\n/u)) {
    if (line.startsWith('diff --git ')) {
      const tokens = splitDiffTokens(line.slice('diff --git '.length))
      for (const token of tokens) push(token)
    } else if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      // Some unified diffs append a tab-separated timestamp after the path.
      const path = line.slice(4).split('\t')[0].trim()
      if (path !== '/dev/null') push(path)
    }
  }
  return [...new Set(paths)]
}

/** Evaluate a worker change set against authorized_paths. */
export function evaluateChangeSet({ root, authorizedPaths = [], filesChanged = [], patch = '', observedFiles = [] } = {}) {
  const rootAbs = pathResolve(root)
  const { patterns, errors: patternErrors } = prepareAuthorizedPatterns(rootAbs, authorizedPaths)
  const candidates = []
  for (const path of Array.isArray(filesChanged) ? filesChanged : []) candidates.push({ path, source: 'filesChanged' })
  for (const path of parsePatchPaths(patch)) candidates.push({ path, source: 'patch' })
  for (const path of Array.isArray(observedFiles) ? observedFiles : []) candidates.push({ path, source: 'worktree' })
  const seen = new Set()
  const checked = []
  const allowed = []
  const violations = []
  for (const candidate of candidates) {
    const raw = String(candidate.path ?? '').trim()
    if (raw === '') continue
    const resolved = resolveCandidate(rootAbs, raw)
    const dedupeKey = resolved === null ? `outside:${raw}` : resolved.rel
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    if (resolved === null) { violations.push({ path: raw, reason: 'outside-root', source: candidate.source }); continue }
    const isAllowed = patterns.length > 0 && patterns.some(pattern => patternMatches(resolved.rel, pattern))
    checked.push({ path: resolved.rel, source: candidate.source, allowed: isAllowed })
    if (isAllowed) allowed.push(resolved.rel)
    else violations.push({ path: resolved.rel, reason: 'not-authorized', source: candidate.source })
  }
  return { ok: violations.length === 0 && patternErrors.length === 0, root: rootAbs, checked, allowed, violations, patternErrors }
}

/** Human-readable blocked-run message. */
export function formatAuthorizationError(evaluation) {
  const lines = []
  if (evaluation.patternErrors.length > 0) lines.push(`Invalid authorized_paths: ${evaluation.patternErrors.join('; ')}`)
  if (evaluation.violations.length > 0) {
    lines.push("Worker changed files outside the run's authorized_paths:")
    for (const v of evaluation.violations) lines.push(`- ${v.path} (${v.reason}; reported by ${v.source})`)
    lines.push('Revert unintended edits (tracked: git checkout -- <file>; delete new files), or add the path to authorized_paths and rerun.')
  }
  return lines.join('\n')
}
