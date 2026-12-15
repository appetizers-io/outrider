// Pure state helpers for Outrider queue, concurrency, sessions, 3-tier settings, and activity logs.
import type {
  ActivityEvent,
  GroupConfig,
  OutriderConfig,
  QueueItem,
  ReviewSession,
  SessionStatus,
  TaskSettings,
  TriggerConfig
} from './protocol'

export const ACTIVE_SESSION_STATUSES: ReadonlySet<SessionStatus> = new Set([
  'preparing',
  'running',
  'blocked'
])

export const MAX_EVENTS = 200

export function defaultConfig(): OutriderConfig {
  return {
    repos: [],
    paused: false,
    projectIds: {},
    remotes: {},
    repoSettings: {},
    automatic: {},
    automaticSince: {},
    repoAgents: {},
    globalSettings: {},
    groups: {},
    repoGroups: {}
  }
}

export function normalizeConfig(raw: unknown): OutriderConfig {
  const base = defaultConfig()
  if (!raw || typeof raw !== 'object') return base
  const obj = raw as Record<string, unknown>
  const cfg: OutriderConfig = {
    repos: Array.isArray(obj.repos) ? obj.repos.filter((r): r is string => typeof r === 'string') : [],
    paused: typeof obj.paused === 'boolean' ? obj.paused : false,
    projectIds: isStringRecord(obj.projectIds) ? obj.projectIds : {},
    remotes: isStringRecord(obj.remotes) ? obj.remotes : {},
    repoSettings: isObjectRecord(obj.repoSettings)
      ? (obj.repoSettings as Record<string, TaskSettings>)
      : {},
    automatic: isBooleanRecord(obj.automatic) ? obj.automatic : {},
    automaticSince: isStringRecord(obj.automaticSince) ? obj.automaticSince : {},
    repoAgents: isStringRecord(obj.repoAgents) ? obj.repoAgents : {},
    globalSettings: isPlainObject(obj.globalSettings)
      ? (obj.globalSettings as TaskSettings)
      : {},
    groups: normalizeGroups(obj.groups),
    repoGroups: isStringRecord(obj.repoGroups) ? obj.repoGroups : {}
  }
  if (typeof obj.lookbackHours === 'number') cfg.lookbackHours = obj.lookbackHours
  if (typeof obj.candidateLimit === 'number') cfg.candidateLimit = obj.candidateLimit
  if (typeof obj.importedFrom === 'string') cfg.importedFrom = obj.importedFrom
  return cfg
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function isStringRecord(v: unknown): v is Record<string, string> {
  if (!isPlainObject(v)) return false
  return Object.values(v).every((x) => typeof x === 'string')
}

function isBooleanRecord(v: unknown): v is Record<string, boolean> {
  if (!isPlainObject(v)) return false
  return Object.values(v).every((x) => typeof x === 'boolean')
}

function isObjectRecord(v: unknown): v is Record<string, Record<string, unknown>> {
  if (!isPlainObject(v)) return false
  return Object.values(v).every((x) => isPlainObject(x))
}

function normalizeGroups(v: unknown): Record<string, GroupConfig> {
  if (!isPlainObject(v)) return {}
  const out: Record<string, GroupConfig> = {}
  for (const [name, rawGroup] of Object.entries(v)) {
    if (!name.trim() || !isPlainObject(rawGroup)) continue
    const group: GroupConfig = {}
    if (isPlainObject(rawGroup.settings)) {
      group.settings = rawGroup.settings as TaskSettings
    }
    if (typeof rawGroup.automatic === 'boolean' || rawGroup.automatic === null) {
      group.automatic = rawGroup.automatic
    }
    if (typeof rawGroup.agent === 'string' || rawGroup.agent === null) {
      group.agent = rawGroup.agent
    }
    out[name] = group
  }
  return out
}

function mergeTriggers(
  base: TriggerConfig | undefined,
  override: TriggerConfig | undefined
): TriggerConfig | undefined {
  if (!base && !override) return undefined
  const merged: TriggerConfig = {}
  const keys = ['own_prs', 'opt_in', 'review_replies', 'mentions'] as const
  for (const key of keys) {
    const a = base?.[key]
    const b = override?.[key]
    if (!a && !b) continue
    if (key === 'opt_in') {
      const aOpt = a as TriggerConfig['opt_in']
      const bOpt = b as TriggerConfig['opt_in']
      const nextOpt: NonNullable<TriggerConfig['opt_in']> = {
        ...(aOpt ?? {}),
        ...(bOpt ?? {})
      }
      if (aOpt?.on_change || bOpt?.on_change) {
        nextOpt.on_change = {
          ...(aOpt?.on_change ?? {}),
          ...(bOpt?.on_change ?? {})
        }
      }
      merged.opt_in = nextOpt
    } else {
      merged[key] = { ...(a ?? {}), ...(b ?? {}) } as never
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

export function mergeTaskSettings(...layers: (TaskSettings | undefined)[]): TaskSettings {
  const result: TaskSettings = {}
  for (const layer of layers) {
    if (!layer || !isPlainObject(layer)) continue
    for (const [key, value] of Object.entries(layer)) {
      if (value === undefined) continue
      if (key === 'triggers' && isPlainObject(value)) {
        const nextTriggers = mergeTriggers(result.triggers, value as TriggerConfig)
        if (nextTriggers) result.triggers = nextTriggers
      } else if (
        (key === 'prompts' || key === 'others_prs' || key === 'launch_check') &&
        isPlainObject(value) &&
        isPlainObject(result[key])
      ) {
        result[key] = {
          ...(result[key] as Record<string, unknown>),
          ...value
        }
      } else if (key === 'workflows' && Array.isArray(value)) {
        // Only override workflows when the layer defines a non-empty list OR explicitly overrides
        // when no lower layer set workflows, or when explicitly provided.
        result.workflows = value.map((wf) => ({ ...wf }))
      } else if (key === 'overrides' && Array.isArray(value)) {
        const existing = Array.isArray(result.overrides) ? result.overrides : []
        result.overrides = [...existing, ...value]
      } else {
        result[key] = value
      }
    }
  }
  return result
}

export function resolveRepoTaskSettings(config: OutriderConfig, repo: string): TaskSettings {
  const groupName = config.repoGroups[repo]
  const groupSettings = groupName ? config.groups[groupName]?.settings : undefined
  const repoSettings = config.repoSettings[repo]
  return mergeTaskSettings(config.globalSettings, groupSettings, repoSettings)
}

export function resolveRepoAutomatic(
  config: OutriderConfig,
  repo: string,
  globalAutoLaunch: boolean
): boolean {
  if (Object.prototype.hasOwnProperty.call(config.automatic, repo)) {
    return config.automatic[repo]
  }
  const groupName = config.repoGroups[repo]
  const groupAuto = groupName ? config.groups[groupName]?.automatic : undefined
  if (typeof groupAuto === 'boolean') {
    return groupAuto
  }
  return globalAutoLaunch
}

export function resolveRepoAgent(
  config: OutriderConfig,
  repo: string,
  defaultAgent: string
): string {
  const repoAgent = config.repoAgents[repo]?.trim()
  if (repoAgent) return repoAgent
  const groupName = config.repoGroups[repo]
  const groupAgent = groupName ? config.groups[groupName]?.agent?.trim() : undefined
  if (groupAgent) return groupAgent
  return defaultAgent
}

export function countActiveSessions(sessions: Record<string, ReviewSession>): number {
  let count = 0
  for (const session of Object.values(sessions)) {
    if (ACTIVE_SESSION_STATUSES.has(session.status)) count++
  }
  return count
}

export function isPrActive(
  sessions: Record<string, ReviewSession>,
  repo: string,
  pr: number
): boolean {
  const needle = repo.toLowerCase()
  for (const session of Object.values(sessions)) {
    if (
      session.repo.toLowerCase() === needle &&
      session.pr === pr &&
      ACTIVE_SESSION_STATUSES.has(session.status)
    ) {
      return true
    }
  }
  return false
}

export function findReusablePrWorkspace(
  sessions: Record<string, ReviewSession>,
  repo: string,
  pr: number
): ReviewSession | undefined {
  const needle = repo.toLowerCase()
  let best: ReviewSession | undefined
  for (const session of Object.values(sessions)) {
    if (
      session.repo.toLowerCase() === needle &&
      session.pr === pr &&
      session.workspaceId &&
      !ACTIVE_SESSION_STATUSES.has(session.status)
    ) {
      if (!best || session.updatedAt > best.updatedAt) {
        best = session
      }
    }
  }
  return best
}

export function appendEvent(
  events: ActivityEvent[],
  message: string,
  level: ActivityEvent['level'] = 'info',
  now = Date.now()
): ActivityEvent[] {
  const next = [{ time: now, level, message }, ...events]
  return next.slice(0, MAX_EVENTS)
}

export interface QueueFilter {
  repo?: string
  group?: string
  repoGroups?: Record<string, string>
}

export function selectVisibleQueue(
  items: QueueItem[],
  showHistory: boolean,
  filter?: QueueFilter
): { visible: QueueItem[]; pendingCount: number; activeCount: number } {
  let filtered = items
  if (filter?.repo) {
    const needle = filter.repo.toLowerCase()
    filtered = filtered.filter((item) => item.repo.toLowerCase() === needle)
  } else if (filter?.group) {
    const groups = filter.repoGroups ?? {}
    filtered = filtered.filter((item) => groups[item.repo] === filter.group)
  }

  const sorted = [...filtered].sort((a, b) => (b.created || '').localeCompare(a.created || ''))
  const newestByPr = new Map<string, QueueItem>()
  for (const item of sorted) {
    const key = `${item.repo.toLowerCase()}#${item.pr}`
    if (!newestByPr.has(key)) newestByPr.set(key, item)
  }

  let pendingCount = 0
  let activeCount = 0
  for (const item of newestByPr.values()) {
    const status = item.session?.status
    if (!item.dismissed && !status) pendingCount++
    if (status && ACTIVE_SESSION_STATUSES.has(status)) activeCount++
  }

  if (showHistory) {
    return { visible: sorted, pendingCount, activeCount }
  }

  const visible = sorted.filter((item) => {
    if (item.dismissed) return false
    const status = item.session?.status
    if (status && ACTIVE_SESSION_STATUSES.has(status)) return true
    const key = `${item.repo.toLowerCase()}#${item.pr}`
    return newestByPr.get(key)?.id === item.id && status !== 'completed'
  })

  return { visible, pendingCount, activeCount }
}

export function findSessionByAgentEvent(
  sessions: Record<string, ReviewSession>,
  payload: {
    terminalId?: string
    workspaceId?: string | null
    workspaceListId?: string
  }
): ReviewSession | undefined {
  for (const session of Object.values(sessions)) {
    if (!ACTIVE_SESSION_STATUSES.has(session.status)) continue
    if (payload.terminalId && session.terminalId && session.terminalId === payload.terminalId) {
      return session
    }
    const wsId = payload.workspaceListId || payload.workspaceId
    if (wsId && session.workspaceId && session.workspaceId === wsId) {
      return session
    }
  }
  return undefined
}

export function findSessionByWorkspaceRemoved(
  sessions: Record<string, ReviewSession>,
  payload: {
    workspaceId: string
    workspaceListId?: string
    path: string
  }
): ReviewSession | undefined {
  for (const session of Object.values(sessions)) {
    if (!ACTIVE_SESSION_STATUSES.has(session.status)) continue
    if (
      session.workspaceId &&
      (session.workspaceId === payload.workspaceId ||
        (payload.workspaceListId && session.workspaceId === payload.workspaceListId))
    ) {
      return session
    }
    if (session.workspacePath && payload.path && session.workspacePath === payload.path) {
      return session
    }
  }
  return undefined
}

export function mapAgentStateToSessionStatus(
  state: 'working' | 'blocked' | 'waiting' | 'done'
): SessionStatus {
  if (state === 'working') return 'running'
  if (state === 'blocked' || state === 'waiting') return 'blocked'
  return 'completed'
}
