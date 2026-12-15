// Shared types and panel <-> worker RPC contract for the Outrider Orca plugin.

export type SessionStatus =
  | 'preparing'
  | 'running'
  | 'blocked'
  | 'completed'
  | 'stopped'
  | 'failed'

export type ReactionType =
  | 'eyes'
  | 'rocket'
  | '+1'
  | 'heart'
  | 'hooray'
  | 'laugh'
  | 'confused'

export type WorkflowCondition = 'activity' | 'ci_passed' | 'discussions_resolved'

export interface TriggerConfig {
  own_prs?: { enabled?: boolean; check?: boolean }
  opt_in?: {
    enabled?: boolean
    reaction?: ReactionType | string
    where?: string[]
    on_change?: { check?: boolean; ignore_own_activity?: boolean }
  }
  review_replies?: {
    enabled?: boolean
    check?: boolean
    scope?: string
    fresh_within_hours?: number | null
  }
  mentions?: {
    enabled?: boolean
    check?: boolean
    scope?: string
    fresh_within_hours?: number | null
  }
}

export interface WorkflowConfig {
  name: string
  on: WorkflowCondition
  match?: Record<string, unknown>[]
  post?: boolean
  steps: string[]
}

export interface TaskSettings {
  triggers?: TriggerConfig
  workflows?: WorkflowConfig[]
  ignore_authors?: string[]
  prompts?: { extra?: string }
  launch_check?: Record<string, unknown>
  others_prs?: Record<string, unknown>
  push?: unknown
  github_writes?: unknown
  overrides?: Record<string, unknown>[]
  [key: string]: unknown
}

export interface GroupConfig {
  settings?: TaskSettings
  automatic?: boolean | null
  agent?: string | null
}

export interface QueueItem {
  id: string
  repo: string
  pr: number
  title: string
  url: string
  head: string
  trigger: string
  created: string
  workflow?: string
  scope?: unknown
  dismissed?: boolean
  session?: ReviewSession | null
}

export interface ReviewSession {
  itemId: string
  repo: string
  pr: number
  title: string
  head: string
  status: SessionStatus
  agent: string
  workspaceId?: string
  workspacePath?: string
  terminalId?: string
  sessionId?: string
  startedAt: number
  updatedAt: number
  attempt: number
  error?: string
  withheldConfig?: string[]
}

export interface ActivityEvent {
  time: number
  level: 'info' | 'warning' | 'error'
  message: string
}

export interface OrcaProjectInfo {
  id: string
  name: string
  kind: 'git' | 'folder'
  hostId: string | null
  path: string
  remotes: { name: string; repo: string }[]
}

export interface OutriderConfig {
  repos: string[]
  paused: boolean
  projectIds: Record<string, string>
  remotes: Record<string, string>
  repoSettings: Record<string, TaskSettings>
  automatic: Record<string, boolean>
  automaticSince: Record<string, string>
  repoAgents: Record<string, string>
  globalSettings: TaskSettings
  groups: Record<string, GroupConfig>
  repoGroups: Record<string, string>
  lookbackHours?: number
  candidateLimit?: number
  importedFrom?: string
}

export interface PluginSettingsUpdate {
  pollIntervalSeconds?: number
  maxSessions?: number
  defaultAgent?: string
  autoLaunch?: boolean
  lookbackHours?: number
  candidateLimit?: number
  openWorkspaceOnStart?: boolean
  outriderBin?: string
}

export interface DoctorCheck {
  name: string
  ready: boolean
  detail: string
  help?: string
}

export interface DoctorReport {
  ready: boolean
  binaryPath: string
  binaryVersion: string
  stateDir: string
  canInstallRuntime: boolean
  pinnedVersion: string
  checks: DoctorCheck[]
}

export interface RuntimeInstallResult {
  installed: true
  path: string
  version: string
  doctor: DoctorReport
}

export interface OutriderSnapshot {
  config: OutriderConfig
  items: QueueItem[]
  sessions: Record<string, ReviewSession>
  activeSessions: number
  maxSessions: number
  pollIntervalSeconds: number
  defaultAgent: string
  autoLaunch: boolean
  lookbackHours: number
  candidateLimit: number
  openWorkspaceOnStart: boolean
  outriderBin: string
  scanning: boolean
  lastScan: number | null
  scanPartial: boolean
  scanError: string
  events: ActivityEvent[]
  projects: OrcaProjectInfo[]
}

export interface ReviewUrlResult {
  status: 'started' | 'queued' | 'existing'
  itemId: string
  repo: string
  pr: number
  workspaceId?: string
  snapshot: OutriderSnapshot
}

export interface ClearPendingResult {
  cleared: number
  snapshot: OutriderSnapshot
}

export interface SettingsConvertResult {
  settings: TaskSettings
  yaml: string
}

export interface CliDefaultConfigResult {
  found: boolean
  path: string
  content: string
}

export interface CliImportResult {
  importedRepos: string[]
  settings: TaskSettings
  snapshot: OutriderSnapshot
}

declare module 'orca' {
  interface PluginRequests {
    'outrider.state': { output: OutriderSnapshot }
    'outrider.doctor': { output: DoctorReport }
    'outrider.runtime.install': { output: RuntimeInstallResult }
    'outrider.scan': { output: OutriderSnapshot }
    'outrider.togglePolling': {
      input: { paused: boolean }
      output: OutriderSnapshot
    }
    'outrider.startReview': {
      input: { itemId: string; retry?: boolean; agent?: string }
      output: OutriderSnapshot
    }
    'outrider.openSession': {
      input: { workspaceId: string }
      output: { opened: true }
    }
    'outrider.dismissItem': {
      input: { itemId: string }
      output: OutriderSnapshot
    }
    'outrider.queue.clearPending': {
      input?: { repo?: string; group?: string }
      output: ClearPendingResult
    }
    'outrider.reviewUrl': {
      input: { url: string; agent?: string }
      output: ReviewUrlResult
    }
    'outrider.repos.add': {
      input: { repo: string; projectId?: string; remote?: string; group?: string }
      output: OutriderSnapshot
    }
    'outrider.repos.remove': {
      input: { repo: string }
      output: OutriderSnapshot
    }
    'outrider.repos.mapProject': {
      input: { repo: string; projectId: string; remote?: string }
      output: OutriderSnapshot
    }
    'outrider.repos.update': {
      input: {
        repo: string
        group?: string | null
        automatic?: boolean | null
        agent?: string | null
        projectId?: string | null
        remote?: string | null
        settings?: TaskSettings
      }
      output: OutriderSnapshot
    }
    'outrider.globalSettings.save': {
      input: { settings: TaskSettings }
      output: OutriderSnapshot
    }
    'outrider.groups.save': {
      input: { name: string; group: GroupConfig; renameFrom?: string }
      output: OutriderSnapshot
    }
    'outrider.groups.delete': {
      input: { name: string }
      output: OutriderSnapshot
    }
    'outrider.settings.update': {
      input: PluginSettingsUpdate
      output: OutriderSnapshot
    }
    'outrider.settings.convert': {
      input: { content: string }
      output: SettingsConvertResult
    }
    'outrider.cli.loadDefault': {
      output: CliDefaultConfigResult
    }
    'outrider.cli.import': {
      input: {
        content?: string
        path?: string
        target: 'global' | 'repo' | 'group'
        repo?: string
        group?: string
        importRepos?: boolean
      }
      output: CliImportResult
    }
  }

  interface PluginPanelEvents {
    'outrider.state': OutriderSnapshot
  }
}
