// Worker persistence helpers for orca.storage, plugin settings, and MCP settings mirror.
import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  ActivityEvent,
  OutriderConfig,
  ReviewSession,
  TaskSettings
} from '../protocol'
import { writeJsonAtomic } from '../outrider-cli'
import { normalizeConfig, resolveRepoTaskSettings } from '../state'

export const KEY_CONFIG = 'outrider.config'
export const KEY_SESSIONS = 'outrider.sessions'
export const KEY_DISMISSED = 'outrider.dismissed'
export const KEY_EVENTS = 'outrider.events'
export const KEY_SCAN = 'outrider.scanState'

export interface ScanState {
  lastScan: number | null
  scanPartial: boolean
  scanError: string
}

export interface PluginSettings {
  pollIntervalSeconds: number
  maxSessions: number
  defaultAgent: string
  autoLaunch: boolean
  lookbackHours: number
  candidateLimit: number
  outriderBin: string
  openWorkspaceOnStart: boolean
}

export function toJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export async function readSettings(orca: OrcaWorkerApi): Promise<PluginSettings> {
  const all = await orca.settings.get()
  const num = (k: string, fallback: number): number =>
    typeof all[k] === 'number' && Number.isFinite(all[k] as number) ? (all[k] as number) : fallback
  const bool = (k: string, fallback: boolean): boolean =>
    typeof all[k] === 'boolean' ? (all[k] as boolean) : fallback
  const str = (k: string, fallback: string): string =>
    typeof all[k] === 'string' ? (all[k] as string) : fallback

  return {
    pollIntervalSeconds: Math.max(15, Math.floor(num('pollIntervalSeconds', 60))),
    maxSessions: Math.min(20, Math.max(1, Math.floor(num('maxSessions', 2)))),
    defaultAgent: str('defaultAgent', 'auto') || 'auto',
    autoLaunch: bool('autoLaunch', false),
    lookbackHours: Math.max(1, Math.floor(num('lookbackHours', 168))),
    candidateLimit: Math.max(1, Math.floor(num('candidateLimit', 50))),
    outriderBin: str('outriderBin', ''),
    openWorkspaceOnStart: bool('openWorkspaceOnStart', true)
  }
}

export async function loadConfig(orca: OrcaWorkerApi): Promise<OutriderConfig> {
  return normalizeConfig(await orca.storage.get(KEY_CONFIG))
}

export async function loadSessions(orca: OrcaWorkerApi): Promise<Record<string, ReviewSession>> {
  const raw = await orca.storage.get(KEY_SESSIONS)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  return raw as unknown as Record<string, ReviewSession>
}

export async function loadDismissed(orca: OrcaWorkerApi): Promise<Record<string, number>> {
  const raw = await orca.storage.get(KEY_DISMISSED)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  return raw as unknown as Record<string, number>
}

export async function loadEvents(orca: OrcaWorkerApi): Promise<ActivityEvent[]> {
  const raw = await orca.storage.get(KEY_EVENTS)
  return Array.isArray(raw) ? (raw as unknown as ActivityEvent[]) : []
}

export async function loadScanState(orca: OrcaWorkerApi): Promise<ScanState> {
  const raw = await orca.storage.get(KEY_SCAN)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { lastScan: null, scanPartial: false, scanError: '' }
  }
  const obj = raw as Record<string, unknown>
  return {
    lastScan: typeof obj.lastScan === 'number' ? obj.lastScan : null,
    scanPartial: obj.scanPartial === true,
    scanError: typeof obj.scanError === 'string' ? obj.scanError : ''
  }
}

export function mirrorSettingsForMcp(
  stateDir: string,
  config: OutriderConfig,
  settings: PluginSettings
): void {
  try {
    const resolvedRepoSettings: Record<string, TaskSettings> = {}
    for (const repo of config.repos) {
      const merged = resolveRepoTaskSettings(config, repo)
      if (Object.keys(merged).length > 0) {
        resolvedRepoSettings[repo] = merged
      }
    }
    const payload = {
      repos: config.repos,
      paused: config.paused,
      interval: settings.pollIntervalSeconds,
      max_sessions: settings.maxSessions,
      lookback_hours: config.lookbackHours ?? settings.lookbackHours,
      candidate_limit: config.candidateLimit ?? settings.candidateLimit,
      validation_remotes: config.remotes,
      repo_settings: resolvedRepoSettings,
      automatic: config.automatic,
      automatic_since: config.automaticSince
    }
    writeJsonAtomic(path.join(stateDir, 'settings.json'), payload)
  } catch {
    // Non-fatal: MCP mirror is best-effort
  }
}
