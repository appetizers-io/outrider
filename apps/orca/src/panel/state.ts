// Shared panel atoms, constants, draft synchronization, and common RPC actions.
import { atom, plugin, read, set } from 'orca'
import '../protocol'
import type {
  DoctorReport,
  OutriderSnapshot,
  QueueItem,
  SessionStatus,
  TaskSettings
} from '../protocol'

// --- Panel Atoms ---

export const snapshot = atom<OutriderSnapshot | null>(null)
export const doctor = atom<DoctorReport | null>(null)
export const activeTab = atom('outrider.tab', 'queue', { persist: 'plugin' })
export const showHistory = atom('outrider.showHistory', false, { persist: 'plugin' })
export const queueFilter = atom('outrider.queueFilter', '__all__', { persist: 'plugin' })
export const prUrlInput = atom('outrider.prUrl', '', { persist: 'memory' })
export const manualAgent = atom('outrider.manualAgent', '__default__', { persist: 'plugin' })
export const newRepoInput = atom('outrider.newRepo', '', { persist: 'memory' })
export const newRepoGroup = atom('outrider.newRepoGroup', '__none__', { persist: 'memory' })
export const selectedRepo = atom('outrider.selectedRepo', '', { persist: 'plugin' })
export const busyAction = atom<string | null>(null)
export const feedback = atom<{ tone: 'info' | 'success' | 'danger'; message: string } | null>(null)

// Per-repo draft state
export const repoDraftKey = atom<string>('')
export const repoDraftSettings = atom<TaskSettings>({})
export const repoEditorMode = atom<'form' | 'yaml'>('form')
export const repoYamlText = atom<string>('')
export const repoDraftGroup = atom<string>('__none__')
export const repoDraftAuto = atom<string>('__inherit__')
export const repoDraftAgent = atom<string>('__inherit__')
export const repoDraftProject = atom<string>('__auto__')
export const repoDraftRemote = atom<string>('__auto__')

// Global triggers & workflows draft state
export const globalDraftInitialized = atom<boolean>(false)
export const globalDraftSettings = atom<TaskSettings>({})
export const globalEditorMode = atom<'form' | 'yaml'>('form')
export const globalYamlText = atom<string>('')

// Plugin settings draft state
export const settingsDraftInitialized = atom<boolean>(false)
export const pollIntervalDraft = atom<string>('60')
export const maxSessionsDraft = atom<string>('2')
export const defaultAgentDraft = atom<string>('claude')
export const autoLaunchDraft = atom<boolean>(false)
export const lookbackHoursDraft = atom<string>('168')
export const candidateLimitDraft = atom<string>('50')
export const openWorkspaceDraft = atom<boolean>(true)

// Groups draft state
export const newGroupName = atom<string>('')
export const selectedGroup = atom<string>('')
export const groupDraftKey = atom<string>('')
export const groupDraftAuto = atom<string>('__inherit__')
export const groupDraftAgent = atom<string>('__inherit__')
export const groupDraftSettings = atom<TaskSettings>({})
export const groupEditorMode = atom<'form' | 'yaml'>('form')
export const groupYamlText = atom<string>('')

// Standalone Outrider CLI config import state
export const cliConfigPath = atom<string>('')
export const cliConfigYaml = atom<string>('')
export const cliImportTarget = atom<string>('global')
export const cliImportRepos = atom<boolean>(true)

// --- Constants ---

export const BASE_AGENTS = [
  { value: 'auto', label: 'Orca default' },
  { value: 'antigravity', label: 'Antigravity' },
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'kiro', label: 'Kiro' },
  { value: 'gemini', label: 'Gemini CLI' },
  { value: 'cursor', label: 'Cursor' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'copilot', label: 'GitHub Copilot' }
] as const

export const AGENT_OPTIONS = [
  { value: '__default__', label: 'Default (from Settings)' },
  ...BASE_AGENTS
] as const

export const INHERIT_AGENT_OPTIONS = [
  { value: '__inherit__', label: 'Inherit' },
  ...BASE_AGENTS
] as const

export const AUTO_OVERRIDE_OPTIONS = [
  { value: '__inherit__', label: 'Inherit' },
  { value: 'true', label: 'On' },
  { value: 'false', label: 'Off' }
] as const

export const REACTIONS = [
  { value: 'eyes', label: 'Eyes (eyes)' },
  { value: 'rocket', label: 'Rocket (rocket)' },
  { value: '+1', label: 'Thumbs up (+1)' },
  { value: 'heart', label: 'Heart (heart)' },
  { value: 'hooray', label: 'Hooray (hooray)' },
  { value: 'laugh', label: 'Laugh (laugh)' },
  { value: 'confused', label: 'Confused (confused)' }
] as const

export const WORKFLOW_CONDITIONS = [
  { value: 'activity', label: 'PR activity' },
  { value: 'ci_passed', label: 'CI becomes green' },
  { value: 'discussions_resolved', label: 'Discussions become resolved' }
] as const

export const TRIGGER_ITEMS = [
  { key: 'own_prs', label: 'My PR activity' },
  { key: 'opt_in', label: 'Reaction opt-in' },
  { key: 'review_replies', label: 'Replies to my reviews' },
  { key: 'mentions', label: 'Mentions' }
] as const

// --- Pure UI Helpers ---

export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function statusTone(
  status?: SessionStatus
): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  switch (status) {
    case 'preparing':
    case 'running':
      return 'accent'
    case 'blocked':
      return 'warning'
    case 'completed':
      return 'success'
    case 'failed':
    case 'stopped':
      return 'danger'
    default:
      return 'neutral'
  }
}

export function statusLabel(item: QueueItem): string {
  if (item.dismissed) return 'dismissed'
  return item.session?.status ?? 'queued'
}

export function parseQueueFilterValue(raw: string): { repo?: string; group?: string } {
  if (raw.startsWith('repo:')) return { repo: raw.slice(5) }
  if (raw.startsWith('group:')) return { group: raw.slice(6) }
  return {}
}

// --- Draft Synchronization ---

export function syncSettingsDraft(snap: OutriderSnapshot): void {
  set(pollIntervalDraft, String(snap.pollIntervalSeconds))
  set(maxSessionsDraft, String(snap.maxSessions))
  set(defaultAgentDraft, snap.defaultAgent || 'claude')
  set(autoLaunchDraft, snap.autoLaunch)
  set(lookbackHoursDraft, String(snap.lookbackHours))
  set(candidateLimitDraft, String(snap.candidateLimit))
  set(openWorkspaceDraft, snap.openWorkspaceOnStart)
  set(settingsDraftInitialized, true)
}

export function syncGlobalDraft(snap: OutriderSnapshot): void {
  set(globalDraftSettings, cloneJson(snap.config.globalSettings ?? {}))
  set(globalEditorMode, 'form')
  set(globalDraftInitialized, true)
}

export function syncRepoDraft(snap: OutriderSnapshot, repo: string): void {
  set(repoDraftKey, repo)
  set(repoDraftSettings, cloneJson(snap.config.repoSettings[repo] ?? {}))
  set(repoEditorMode, 'form')
  set(repoYamlText, '')
  set(repoDraftGroup, snap.config.repoGroups[repo] || '__none__')
  set(
    repoDraftAuto,
    Object.prototype.hasOwnProperty.call(snap.config.automatic, repo)
      ? String(snap.config.automatic[repo])
      : '__inherit__'
  )
  set(repoDraftAgent, snap.config.repoAgents[repo] || '__inherit__')
  set(repoDraftProject, snap.config.projectIds[repo] || '__auto__')
  set(repoDraftRemote, snap.config.remotes[repo] || '__auto__')
}

export function syncGroupDraft(snap: OutriderSnapshot, name: string): void {
  const grp = snap.config.groups[name]
  set(groupDraftKey, name)
  set(groupDraftSettings, cloneJson(grp?.settings ?? {}))
  set(groupEditorMode, 'form')
  set(groupYamlText, '')
  set(
    groupDraftAuto,
    typeof grp?.automatic === 'boolean' ? String(grp.automatic) : '__inherit__'
  )
  set(groupDraftAgent, grp?.agent || '__inherit__')
}

export function syncDraftsFromSnapshot(snap: OutriderSnapshot): void {
  if (!read(settingsDraftInitialized)) {
    syncSettingsDraft(snap)
  }

  if (!read(globalDraftInitialized)) {
    syncGlobalDraft(snap)
  }

  const currentRepo = read(selectedRepo)
  const targetRepo =
    currentRepo && snap.config.repos.includes(currentRepo)
      ? currentRepo
      : snap.config.repos[0] || ''
  if (targetRepo !== currentRepo) {
    set(selectedRepo, targetRepo)
  }
  if (targetRepo && read(repoDraftKey) !== targetRepo) {
    syncRepoDraft(snap, targetRepo)
  }

  const groupNames = Object.keys(snap.config.groups).sort()
  const currentGroup = read(selectedGroup)
  const targetGroup =
    currentGroup && snap.config.groups[currentGroup] ? currentGroup : groupNames[0] || ''
  if (targetGroup !== currentGroup) {
    set(selectedGroup, targetGroup)
  }
  if (targetGroup && read(groupDraftKey) !== targetGroup) {
    syncGroupDraft(snap, targetGroup)
  }
}

export function applySnapshot(snap: OutriderSnapshot): void {
  set(snapshot, snap)
  syncDraftsFromSnapshot(snap)
}

// --- Shared Panel Actions ---

export async function runAction<T>(
  name: string,
  fn: () => Promise<T>,
  successMessage?: (res: T) => string
): Promise<T | undefined> {
  set(busyAction, name)
  set(feedback, null)
  try {
    const res = await fn()
    if (successMessage) {
      set(feedback, { tone: 'success', message: successMessage(res) })
    }
    return res
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    set(feedback, { tone: 'danger', message: msg })
    return undefined
  } finally {
    set(busyAction, null)
  }
}

export async function refreshState(): Promise<void> {
  try {
    const snap = await plugin.request('outrider.state')
    applySnapshot(snap)
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    set(feedback, { tone: 'danger', message: msg })
  }
}

export async function scanNow(): Promise<void> {
  await runAction(
    'scan',
    async () => {
      const snap = await plugin.request('outrider.scan', undefined, { timeoutMs: 120_000 })
      applySnapshot(snap)
      return snap
    },
    (snap) => (snap.scanError ? `Scan error: ${snap.scanError}` : 'Scan completed.')
  )
}

export async function togglePolling(active: boolean): Promise<void> {
  await runAction('polling', async () => {
    const snap = await plugin.request('outrider.togglePolling', { paused: !active })
    applySnapshot(snap)
    return snap
  })
}

export async function switchEditorMode(
  currentMode: 'form' | 'yaml',
  nextMode: 'form' | 'yaml',
  settingsAtom: typeof repoDraftSettings,
  yamlAtom: typeof repoYamlText,
  modeAtom: typeof repoEditorMode
): Promise<void> {
  if (currentMode === nextMode) return
  await runAction(`mode:${nextMode}`, async () => {
    const content = nextMode === 'yaml' ? JSON.stringify(read(settingsAtom)) : read(yamlAtom)
    const converted = await plugin.request('outrider.settings.convert', { content })
    set(settingsAtom, converted.settings)
    set(yamlAtom, converted.yaml)
    set(modeAtom, nextMode)
  })
}

export async function resolveSettingsFromEditor(
  mode: 'form' | 'yaml',
  settingsVal: TaskSettings,
  yamlVal: string
): Promise<TaskSettings> {
  if (mode === 'yaml') {
    const converted = await plugin.request('outrider.settings.convert', { content: yamlVal })
    return converted.settings
  }
  return settingsVal
}
