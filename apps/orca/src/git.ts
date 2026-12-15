// Git repository, PR checkout, agent-config withholding, and Orca CLI linking helpers.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  buildEnv,
  defaultRunner,
  findExecutableOnPath,
  findOrcaBin,
  type CommandRunner
} from './exec'

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const PR_URL_RE = /^\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)\/?$/
const SHA_RE = /^[0-9a-f]{40,64}$/
const BRANCH_RE = /^[A-Za-z0-9_.][A-Za-z0-9._/-]{0,254}$/
const REMOTE_URL_RE =
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/

// Agent configuration paths that untrusted PRs must not inject into a review worktree.
export const AGENT_CONFIG_DIRS = new Set([
  '.kiro',
  '.amazonq',
  '.claude',
  '.cursor',
  '.codex',
  '.gemini',
  '.continue',
  '.aider'
])

const AGENT_CONFIG_FILES = new Set([
  'agents.md',
  'claude.md',
  'claude.local.md',
  'gemini.md',
  'codex.md',
  '.mcp.json',
  'copilot-instructions.md',
  '.windsurfrules',
  '.clinerules'
])

const AGENT_CONFIG_PREFIXES = ['.github/agents', '.github/instructions', '.vscode/mcp.json']

export function isAgentConfigPath(filePath: string): boolean {
  const lowered = filePath.toLowerCase()
  const parts = lowered.split('/')
  if (AGENT_CONFIG_FILES.has(parts[parts.length - 1] ?? '')) return true
  if (parts.some((p) => AGENT_CONFIG_DIRS.has(p))) return true
  return AGENT_CONFIG_PREFIXES.some(
    (prefix) => lowered === prefix || lowered.startsWith(prefix + '/')
  )
}

export function normalizeRepo(value: string): string {
  if (typeof value !== 'string') {
    throw new Error('Enter repositories as owner/repo or a github.com URL')
  }
  let trimmed = value.trim()
  if (trimmed.startsWith('https://')) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new Error('Invalid GitHub repository URL')
    }
    if (parsed.hostname !== 'github.com' || parsed.search || parsed.hash) {
      throw new Error('Use a github.com repository URL without query or fragment')
    }
    trimmed = parsed.pathname.replace(/^\/+|\/+$/g, '')
  }
  if (trimmed.endsWith('.git')) {
    trimmed = trimmed.slice(0, -4)
  }
  if (!REPO_RE.test(trimmed) || trimmed.split('/').some((p) => p === '.' || p === '..')) {
    throw new Error('Enter repositories as owner/repo or a github.com URL')
  }
  return trimmed
}

export function parsePrUrl(url: string): { repo: string; pr: number } {
  if (typeof url !== 'string' || !url.trim()) {
    throw new Error('Paste a GitHub PR URL')
  }
  let parsed: URL
  try {
    parsed = new URL(url.trim())
  } catch {
    throw new Error('Use https://github.com/owner/repo/pull/123')
  }
  const match = PR_URL_RE.exec(parsed.pathname)
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com' || !match) {
    throw new Error('Use https://github.com/owner/repo/pull/123')
  }
  return {
    repo: normalizeRepo(match[1]),
    pr: Number.parseInt(match[2], 10)
  }
}

export async function detectGitRemotes(
  projectPath: string,
  runner: CommandRunner = defaultRunner
): Promise<{ name: string; repo: string }[]> {
  if (!projectPath || !fs.existsSync(projectPath)) return []
  const env = { ...buildEnv(), GIT_TERMINAL_PROMPT: '0' }
  const res = await runner('git', ['-C', projectPath, 'remote'], { timeoutMs: 10_000, env })
  if (res.code !== 0) return []
  const remotes: { name: string; repo: string }[] = []
  for (const name of res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    const urlRes = await runner('git', ['-C', projectPath, 'remote', 'get-url', name], {
      timeoutMs: 10_000,
      env
    })
    if (urlRes.code !== 0) continue
    const match = REMOTE_URL_RE.exec(urlRes.stdout.trim())
    if (match) {
      try {
        remotes.push({ name, repo: normalizeRepo(match[1]) })
      } catch {
        // ignore
      }
    }
  }
  return remotes
}

export async function fetchPrRefInRepo(
  repoPath: string,
  repo: string,
  pr: number,
  headSha: string,
  runner: CommandRunner = defaultRunner
): Promise<string | null> {
  if (!repoPath || !fs.existsSync(repoPath) || !headSha || !SHA_RE.test(headSha)) {
    return null
  }
  const env = {
    ...buildEnv(),
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: '1'
  }
  const gh = findExecutableOnPath('gh', env)
  const gitBaseArgs = ['-c', `core.hooksPath=${os.devNull}`]
  if (gh) {
    gitBaseArgs.push('-c', `credential.helper=!${gh} auth git-credential`)
  }
  const fetchRef = `refs/outrider/pr-${pr}-${headSha.slice(0, 12)}`
  const url = `https://github.com/${repo}.git`
  const fetchRes = await runner(
    'git',
    [
      ...gitBaseArgs,
      '-C',
      repoPath,
      'fetch',
      '--no-tags',
      '--no-recurse-submodules',
      '--force',
      url,
      `refs/pull/${pr}/head:${fetchRef}`
    ],
    { timeoutMs: 120_000, env }
  )
  if (fetchRes.code !== 0) {
    return null
  }
  const revRes = await runner('git', ['-C', repoPath, 'rev-parse', fetchRef], {
    timeoutMs: 15_000,
    env: { ...buildEnv(), GIT_TERMINAL_PROMPT: '0' }
  })
  if (revRes.code !== 0 || revRes.stdout.trim() !== headSha) {
    await runner('git', ['-C', repoPath, 'update-ref', '-d', fetchRef], { timeoutMs: 10_000 })
    throw new Error('The PR head changed since this snapshot. Scan again before starting.')
  }
  return fetchRef
}

export async function preparePrCheckout(
  worktreePath: string,
  repo: string,
  pr: number,
  headSha: string,
  baseRef: string,
  authored: boolean,
  runner: CommandRunner = defaultRunner
): Promise<{ withheld: string[] }> {
  if (!SHA_RE.test(headSha)) {
    throw new Error('Invalid PR head commit SHA')
  }
  const env = {
    ...buildEnv(),
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: '1'
  }
  const gh = findExecutableOnPath('gh', env)
  const gitBaseArgs = ['-c', `core.hooksPath=${os.devNull}`]
  if (gh) {
    gitBaseArgs.push('-c', `credential.helper=!${gh} auth git-credential`)
  }
  const url = `https://github.com/${repo}.git`
  const fetchRef = `refs/outrider/pr-${pr}-${headSha.slice(0, 12)}`
  const fetchRes = await runner(
    'git',
    [
      ...gitBaseArgs,
      '-C',
      worktreePath,
      'fetch',
      '--no-tags',
      '--no-recurse-submodules',
      url,
      `refs/pull/${pr}/head:${fetchRef}`
    ],
    { timeoutMs: 120_000, env }
  )
  if (fetchRes.code !== 0) {
    throw new Error(`Could not fetch PR #${pr}: ${fetchRes.stderr.trim().slice(-400)}`)
  }

  const revRes = await runner('git', ['-C', worktreePath, 'rev-parse', fetchRef], {
    timeoutMs: 15_000,
    env: { ...buildEnv(), GIT_TERMINAL_PROMPT: '0' }
  })
  if (revRes.code !== 0 || revRes.stdout.trim() !== headSha) {
    await runner('git', ['-C', worktreePath, 'update-ref', '-d', fetchRef], { timeoutMs: 10_000 })
    throw new Error('The PR head changed since this snapshot. Scan again before starting.')
  }

  const resetRes = await runner(
    'git',
    ['-c', `core.hooksPath=${os.devNull}`, '-C', worktreePath, 'reset', '--hard', headSha],
    { timeoutMs: 60_000, env: { ...buildEnv(), GIT_TERMINAL_PROMPT: '0' } }
  )
  if (resetRes.code !== 0) {
    throw new Error(`Could not checkout PR head in worktree: ${resetRes.stderr.trim().slice(-400)}`)
  }

  const withheld: string[] = []
  if (!authored && BRANCH_RE.test(baseRef)) {
    const baseFetchRef = `${fetchRef}-base`
    const baseFetch = await runner(
      'git',
      [
        ...gitBaseArgs,
        '-C',
        worktreePath,
        'fetch',
        '--no-tags',
        '--no-recurse-submodules',
        url,
        `refs/heads/${baseRef}:${baseFetchRef}`
      ],
      { timeoutMs: 120_000, env }
    )
    if (baseFetch.code === 0) {
      const plainEnv = { ...buildEnv(), GIT_TERMINAL_PROMPT: '0' }
      const mbRes = await runner('git', ['-C', worktreePath, 'merge-base', baseFetchRef, headSha], {
        timeoutMs: 15_000,
        env: plainEnv
      })
      const mergeBase = mbRes.code === 0 ? mbRes.stdout.trim() : baseFetchRef
      const diffRes = await runner(
        'git',
        ['-C', worktreePath, 'diff', '--name-only', '-z', mergeBase, headSha],
        { timeoutMs: 15_000, env: plainEnv }
      )
      const changed = diffRes.stdout
        .split('\0')
        .filter((f) => Boolean(f) && isAgentConfigPath(f))
      for (const file of changed) {
        const inBase = await runner(
          'git',
          ['-C', worktreePath, 'cat-file', '-e', `${mergeBase}:${file}`],
          { timeoutMs: 10_000, env: plainEnv }
        )
        if (inBase.code === 0) {
          await runner(
            'git',
            ['-C', worktreePath, 'restore', `--source=${mergeBase}`, '--worktree', '--', file],
            { timeoutMs: 15_000, env: plainEnv }
          )
        } else {
          try {
            fs.rmSync(path.join(worktreePath, file), { force: true })
          } catch {
            // ignore
          }
        }
        await runner(
          'git',
          ['-C', worktreePath, 'update-index', '--skip-worktree', '--', file],
          { timeoutMs: 10_000, env: plainEnv }
        )
        withheld.push(file)
      }
      await runner('git', ['-C', worktreePath, 'update-ref', '-d', baseFetchRef], {
        timeoutMs: 10_000,
        env: plainEnv
      })
    }
  }

  await runner('git', ['-C', worktreePath, 'update-ref', '-d', fetchRef], { timeoutMs: 10_000 })
  return { withheld }
}

export async function resolveOrcaDefaultAgent(
  runner: CommandRunner = defaultRunner
): Promise<string> {
  const env = buildEnv()
  const orcaBin = findOrcaBin(env)
  if (!orcaBin) return 'claude'

  const res = await runner(orcaBin, ['agent', 'installed', '--json'], {
    timeoutMs: 10_000,
    env
  }).catch(() => null)
  if (!res || res.code !== 0) return 'claude'

  try {
    const parsed = JSON.parse(res.stdout) as {
      ok?: boolean
      result?: { agents?: Array<{ id?: string; default?: boolean }> }
    }
    const agents = parsed.result?.agents ?? []
    const def = agents.find((a) => a.default && typeof a.id === 'string')
    if (def?.id) return def.id
    const first = agents.find((a) => typeof a.id === 'string')
    if (first?.id) return first.id
  } catch {
    // ignore parse errors
  }
  return 'claude'
}

export async function linkWorkspaceToPr(
  workspaceId: string,
  repo: string,
  pr: number,
  runner: CommandRunner = defaultRunner
): Promise<void> {
  if (!workspaceId || !repo || !Number.isInteger(pr) || pr <= 0) return
  const env = buildEnv()
  const orcaBin = findOrcaBin(env)
  if (!orcaBin) return

  const selector = workspaceId.includes('::') ? `id:${workspaceId}` : workspaceId
  const prUrl = `https://github.com/${repo}/pull/${pr}`

  await runner(orcaBin, ['reference', 'add', prUrl, '--worktree', selector, '--json'], {
    timeoutMs: 10_000,
    env
  }).catch(() => undefined)

  await runner(
    orcaBin,
    ['worktree', 'set', '--worktree', selector, '--pr', String(pr), '--workspace-status', 'in-review', '--json'],
    { timeoutMs: 10_000, env }
  ).catch(() => undefined)
}
