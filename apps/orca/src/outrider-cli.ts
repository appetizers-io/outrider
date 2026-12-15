// Outrider Go CLI subcommand wrappers and local inbox queue readers.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type {
  CliDefaultConfigResult,
  OutriderConfig,
  QueueItem,
  SettingsConvertResult,
  TaskSettings
} from './protocol'
import { defaultRunner, type CommandRunner } from './exec'
import { resolveRepoTaskSettings } from './state'
import { parseSimpleYaml, serializeSimpleYaml } from './yaml'

const BRANCH_RE = /^[A-Za-z0-9_.][A-Za-z0-9._/-]{0,254}$/

export function defaultStateDir(): string {
  return process.env.OUTRIDER_ORCA_STATE_DIR || path.join(os.homedir(), '.outrider-orca')
}

export function writeJsonAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, filePath)
}

export function buildScanConfig(
  config: OutriderConfig,
  defaults: { lookbackHours: number; candidateLimit: number }
): Record<string, unknown> {
  const layers: Record<string, unknown>[] = []
  for (const repo of config.repos) {
    const resolved = resolveRepoTaskSettings(config, repo)
    const keys = Object.keys(resolved)
    if (keys.length === 0) continue

    const base: Record<string, unknown> = { match: [{ repo }] }
    let hasBaseFields = false
    for (const [k, v] of Object.entries(resolved)) {
      if (k !== 'overrides' && v !== undefined) {
        base[k] = v
        hasBaseFields = true
      }
    }
    if (hasBaseFields) {
      layers.push(base)
    }

    const overrides = Array.isArray(resolved.overrides) ? resolved.overrides : []
    for (const override of overrides) {
      if (!override || typeof override !== 'object') continue
      const ov = override as Record<string, unknown>
      const matches = Array.isArray(ov.match) ? ov.match : []
      const mappedMatches = matches
        .filter((m): m is { prs: string } => Boolean(m && typeof m === 'object' && 'prs' in m))
        .map((m) => ({ repo, prs: m.prs }))
      if (mappedMatches.length > 0) {
        layers.push({
          ...ov,
          match: mappedMatches
        })
      }
    }
  }
  return {
    repos: { include: config.repos },
    lookback_hours: config.lookbackHours ?? defaults.lookbackHours,
    candidate_limit: config.candidateLimit ?? defaults.candidateLimit,
    launch_check: { classifier: null },
    overrides: layers
  }
}

export function readQueueItems(stateDir: string): QueueItem[] {
  const queueDir = path.join(stateDir, 'inbox', 'queue')
  if (!fs.existsSync(queueDir)) return []
  const items: QueueItem[] = []
  for (const entry of fs.readdirSync(queueDir).sort()) {
    if (!entry.endsWith('.json')) continue
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(queueDir, entry), 'utf8')) as Record<
        string,
        unknown
      >
      if (typeof raw.id !== 'string' || typeof raw.repo !== 'string' || typeof raw.pr !== 'number') {
        continue
      }
      items.push({
        id: raw.id,
        repo: raw.repo,
        pr: raw.pr,
        title: typeof raw.title === 'string' ? raw.title : `PR #${raw.pr}`,
        url: typeof raw.url === 'string' ? raw.url : `https://github.com/${raw.repo}/pull/${raw.pr}`,
        head: typeof raw.head === 'string' ? raw.head : '',
        trigger: typeof raw.trigger === 'string' ? raw.trigger : 'activity',
        created: typeof raw.created === 'string' ? raw.created : '',
        workflow: typeof raw.workflow === 'string' ? raw.workflow : undefined,
        scope: 'scope' in raw ? raw.scope : null
      })
    } catch {
      // Skip malformed queue entries
    }
  }
  return items
}

export function readRawQueueItem(stateDir: string, itemId: string): Record<string, unknown> | null {
  if (!/^[a-f0-9]{64}$/.test(itemId)) return null
  const filePath = path.join(stateDir, 'inbox', 'queue', `${itemId}.json`)
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

export async function runConfigCheck(
  bin: string,
  scanConfig: Record<string, unknown>,
  stateDir: string,
  runner: CommandRunner = defaultRunner
): Promise<{ ok: boolean; error?: string }> {
  const checkPath = path.join(stateDir, 'config-check.json')
  writeJsonAtomic(checkPath, scanConfig)
  const res = await runner(bin, ['config', 'check', checkPath], { timeoutMs: 15_000 })
  if (res.code !== 0) {
    return { ok: false, error: (res.stderr || res.stdout || 'Invalid Outrider config').trim().slice(-2000) }
  }
  return { ok: true }
}

export async function runCrewScan(
  bin: string,
  scanConfig: Record<string, unknown>,
  stateDir: string,
  repos: string[],
  runner: CommandRunner = defaultRunner
): Promise<{ complete: boolean }> {
  const configPath = path.join(stateDir, 'scan-config.json')
  const inboxDir = path.join(stateDir, 'inbox')
  fs.mkdirSync(inboxDir, { recursive: true, mode: 0o700 })
  writeJsonAtomic(configPath, scanConfig)
  const args = [
    'crew',
    'scan',
    '--config',
    configPath,
    '--state-dir',
    inboxDir,
    '--process-existing'
  ]
  for (const repo of repos) {
    args.push('--repo', repo)
  }
  const res = await runner(bin, args, { cwd: stateDir, timeoutMs: 180_000 })
  if (res.code !== 0) {
    throw new Error(`Scan failed: ${(res.stderr || res.stdout || 'unknown error').trim().slice(-1500)}`)
  }
  try {
    const parsed = JSON.parse(res.stdout || '{}') as { complete?: boolean }
    return { complete: parsed.complete !== false }
  } catch {
    return { complete: true }
  }
}

export async function runCrewCapture(
  bin: string,
  scanConfig: Record<string, unknown>,
  stateDir: string,
  repo: string,
  pr: number,
  runner: CommandRunner = defaultRunner
): Promise<{ id: string }> {
  const configPath = path.join(stateDir, 'manual-config.json')
  const inboxDir = path.join(stateDir, 'inbox')
  fs.mkdirSync(inboxDir, { recursive: true, mode: 0o700 })
  writeJsonAtomic(configPath, scanConfig)
  const res = await runner(
    bin,
    [
      'crew',
      'capture',
      '--repo',
      repo,
      '--pr',
      String(pr),
      '--config',
      configPath,
      '--state-dir',
      inboxDir
    ],
    { cwd: stateDir, timeoutMs: 150_000 }
  )
  if (res.code !== 0) {
    throw new Error(`PR capture failed: ${(res.stderr || res.stdout || 'unknown error').trim().slice(-1500)}`)
  }
  const parsed = JSON.parse(res.stdout) as { id?: string }
  if (!parsed.id) throw new Error('outrider crew capture returned no item id')
  return { id: parsed.id }
}

export interface SessionPromptOutput {
  prompt: string
  own: boolean
  author: string
  fork: boolean
  head_mine: boolean
  base_ref: string
}

export async function runSessionPrompt(
  bin: string,
  payload: {
    item: Record<string, unknown>
    settings: Record<string, unknown>
    remote: string
    origin: string
    branch: string
  },
  runner: CommandRunner = defaultRunner
): Promise<SessionPromptOutput> {
  const res = await runner(bin, ['crew', 'session-prompt'], {
    input: JSON.stringify(payload),
    timeoutMs: 60_000
  })
  if (res.code !== 0) {
    throw new Error(
      `Could not render session prompt: ${(res.stderr || res.stdout || 'unknown error').trim().slice(-1500)}`
    )
  }
  const parsed = JSON.parse(res.stdout) as Partial<SessionPromptOutput>
  if (
    typeof parsed.prompt !== 'string' ||
    typeof parsed.own !== 'boolean' ||
    typeof parsed.fork !== 'boolean'
  ) {
    throw new Error('Outrider runtime did not report PR ownership metadata')
  }
  if (
    typeof parsed.base_ref !== 'string' ||
    !BRANCH_RE.test(parsed.base_ref) ||
    parsed.base_ref.includes('..')
  ) {
    throw new Error('GitHub reported no usable base branch for this PR')
  }
  return {
    prompt: parsed.prompt,
    own: parsed.own,
    author: typeof parsed.author === 'string' ? parsed.author : '',
    fork: parsed.fork,
    head_mine: parsed.head_mine === true,
    base_ref: parsed.base_ref
  }
}

export async function runCrewSettingsConvert(
  bin: string | undefined,
  content: string,
  runner: CommandRunner = defaultRunner
): Promise<SettingsConvertResult> {
  if (bin) {
    const res = await runner(bin, ['crew', 'settings'], {
      input: content,
      timeoutMs: 15_000
    })
    if (res.code === 0 && res.stdout.trim()) {
      try {
        const parsed = JSON.parse(res.stdout) as { settings?: TaskSettings; yaml?: string }
        if (parsed.settings && typeof parsed.yaml === 'string') {
          return { settings: parsed.settings, yaml: parsed.yaml }
        }
      } catch {
        // Fall through to JS fallback if stdout wasn't JSON
      }
    } else if (res.code !== 0 && (res.stderr || res.stdout).trim()) {
      throw new Error((res.stderr || res.stdout).trim().slice(-2000))
    }
  }
  const settings = parseSimpleYaml(content)
  return {
    settings,
    yaml: Object.keys(settings).length > 0 ? `${serializeSimpleYaml(settings)}\n` : ''
  }
}

export function resolveDefaultCliConfigPath(): string {
  if (process.env.OUTRIDER_CONFIG?.trim()) {
    return process.env.OUTRIDER_CONFIG.trim()
  }
  const xdg = process.env.XDG_CONFIG_HOME?.trim()
  if (xdg) {
    return path.join(xdg, 'outrider', 'config.yaml')
  }
  return path.join(os.homedir(), '.config', 'outrider', 'config.yaml')
}

export async function runCrewDefaultConfig(
  bin: string | undefined,
  runner: CommandRunner = defaultRunner
): Promise<CliDefaultConfigResult> {
  if (bin) {
    const res = await runner(bin, ['crew', 'default-config'], { timeoutMs: 15_000 })
    if (res.code === 0 && res.stdout.trim()) {
      try {
        const parsed = JSON.parse(res.stdout) as Partial<CliDefaultConfigResult>
        return {
          found: parsed.found === true,
          path: typeof parsed.path === 'string' ? parsed.path : resolveDefaultCliConfigPath(),
          content: typeof parsed.content === 'string' ? parsed.content : ''
        }
      } catch {
        // Fall through to filesystem fallback
      }
    }
  }
  const cfgPath = resolveDefaultCliConfigPath()
  if (fs.existsSync(cfgPath)) {
    return {
      found: true,
      path: cfgPath,
      content: fs.readFileSync(cfgPath, 'utf8')
    }
  }
  return { found: false, path: cfgPath, content: '' }
}

export async function runCrewImportSettings(
  bin: string | undefined,
  content: string,
  repo: string,
  runner: CommandRunner = defaultRunner
): Promise<{
  settings: TaskSettings
  polling?: { lookback_hours?: number; candidate_limit?: number; interval_seconds?: number }
}> {
  if (bin) {
    const targetRepo = repo || 'example/repo'
    const res = await runner(
      bin,
      ['crew', 'import-settings', '--repo', targetRepo, '--profile', 'preserve'],
      {
        input: content,
        timeoutMs: 15_000
      }
    )
    if (res.code === 0 && res.stdout.trim()) {
      const parsed = JSON.parse(res.stdout) as {
        settings?: TaskSettings
        polling?: { lookback_hours?: number; candidate_limit?: number; interval_seconds?: number }
      }
      if (parsed.settings && typeof parsed.settings === 'object') {
        return { settings: parsed.settings, polling: parsed.polling }
      }
    } else if (res.code !== 0) {
      throw new Error((res.stderr || res.stdout || 'Invalid Outrider CLI config').trim().slice(-2000))
    }
  }

  // Clean fallback when outrider binary is unavailable
  const parsed = parseSimpleYaml(content) as Record<string, unknown>
  const allowed = new Set([
    'triggers',
    'ignore_authors',
    'launch_check',
    'prompts',
    'workflows',
    'overrides',
    'others_prs',
    'push',
    'github_writes'
  ])
  const settings: TaskSettings = {}
  for (const [k, v] of Object.entries(parsed)) {
    if (allowed.has(k) && v !== undefined) {
      settings[k] = v
    }
  }
  return { settings }
}
