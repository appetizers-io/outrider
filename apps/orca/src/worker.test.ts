// Unit tests for the Outrider Orca plugin worker.
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { discoverOutrider, type CommandRunner } from './exec'
import {
  getBinaryName,
  getPlatformKey,
  getPrivateRuntimePath,
  installPinnedRuntime,
  readRuntimeRelease,
  type FetchFn,
  type RuntimeReleaseManifest
} from './runtime'
import { buildScanConfig } from './outrider-cli'
import {
  defaultConfig,
  resolveRepoAgent,
  resolveRepoAutomatic,
  resolveRepoTaskSettings
} from './state'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeFakeBin(dir: string): string {
  const bin = path.join(dir, process.platform === 'win32' ? 'outrider.exe' : 'outrider')
  fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  return bin
}

function seedQueueItem(stateDir: string, item: Record<string, unknown>): void {
  const queueDir = path.join(stateDir, 'inbox', 'queue')
  fs.mkdirSync(queueDir, { recursive: true })
  fs.writeFileSync(path.join(queueDir, `${String(item.id)}.json`), JSON.stringify(item))
}

function makeDiscoveryRunner(
  extra?: (
    cmd: string,
    args: string[],
    options?: { cwd?: string; input?: string }
  ) => { code: number; stdout: string; stderr: string } | null
): CommandRunner {
  return async (cmd, args, options) => {
    if (args.includes('scan') && args.includes('--help')) {
      return { code: 0, stdout: 'Usage: --state-dir', stderr: '' }
    }
    if (args.includes('session-prompt') && args.includes('--help')) {
      return { code: 0, stdout: 'PR ownership metadata', stderr: '' }
    }
    if (args.includes('capture') && args.includes('--help')) {
      return { code: 0, stdout: 'Usage: --pr', stderr: '' }
    }
    if (args.includes('--version')) {
      return { code: 0, stdout: 'outrider 0.3.0', stderr: '' }
    }
    if (args[0] === 'config' && args[1] === 'check') {
      return { code: 0, stdout: 'ok', stderr: '' }
    }
    if (extra) {
      const handled = extra(cmd, args, options)
      if (handled) return handled
    }
    return { code: 0, stdout: '', stderr: '' }
  }
}

afterEach(() => {
  main.resetWorkerTestHooks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('toggles polling, adds/removes repos, and updates status bar', async () => {
  const stateDir = makeTempDir('outrider-orca-test-')
  const fakeBin = makeFakeBin(stateDir)
  main.setWorkerTestHooks({ runner: makeDiscoveryRunner(), stateDir })

  const host = mockHost({
    settings: { outriderBin: fakeBin, maxSessions: 2, defaultAgent: 'claude' },
    results: {
      'project.list': { projects: [], truncated: false }
    }
  })

  const worker = await mountWorker(main, { host })

  const added = await worker.request('outrider.repos.add', {
    repo: 'https://github.com/appetizers-io/outrider.git'
  })
  assert.deepEqual(added.config.repos, ['appetizers-io/outrider'])

  const paused = await worker.request('outrider.togglePolling', { paused: true })
  assert.equal(paused.config.paused, true)

  const cmdOut = await worker.command('outrider.togglePolling')
  assert.equal(cmdOut, 'Outrider polling active.')

  const removed = await worker.request('outrider.repos.remove', {
    repo: 'appetizers-io/outrider'
  })
  assert.deepEqual(removed.config.repos, [])
  assert.deepEqual(worker.refusals, [])

  await worker.deactivate()
})

test('merges 3-tier Global -> Group -> Per-Repo triggers, workflows, agent, and automatic overrides', () => {
  const cfg = defaultConfig()
  cfg.repos = ['org/global-only', 'org/in-group', 'org/overridden']
  cfg.globalSettings = {
    triggers: {
      own_prs: { enabled: true },
      opt_in: { enabled: true, reaction: 'eyes' },
      mentions: { enabled: true }
    },
    workflows: [
      { name: 'global-wf', on: 'activity', steps: ['Global step'] }
    ]
  }
  cfg.groups = {
    OCM: {
      automatic: true,
      agent: 'codex',
      settings: {
        triggers: {
          opt_in: { reaction: 'rocket' },
          mentions: { enabled: false }
        },
        workflows: [
          { name: 'ocm-wf', on: 'ci_passed', steps: ['Group step'] }
        ]
      }
    }
  }
  cfg.repoGroups = {
    'org/in-group': 'OCM',
    'org/overridden': 'OCM'
  }
  cfg.repoSettings = {
    'org/overridden': {
      triggers: {
        opt_in: { reaction: 'heart' }
      },
      workflows: [
        { name: 'repo-wf', on: 'discussions_resolved', steps: ['Repo step'] }
      ]
    }
  }
  cfg.automatic = { 'org/overridden': false }
  cfg.repoAgents = { 'org/overridden': 'kiro' }

  // Global-only repo
  const gResolved = resolveRepoTaskSettings(cfg, 'org/global-only')
  assert.equal(gResolved.triggers?.opt_in?.reaction, 'eyes')
  assert.equal(gResolved.workflows?.[0]?.name, 'global-wf')
  assert.equal(resolveRepoAutomatic(cfg, 'org/global-only', false), false)
  assert.equal(resolveRepoAgent(cfg, 'org/global-only', 'claude'), 'claude')

  // Group repo inherits Global own_prs, overrides opt_in.reaction & mentions & workflows & agent & automatic
  const grpResolved = resolveRepoTaskSettings(cfg, 'org/in-group')
  assert.equal(grpResolved.triggers?.own_prs?.enabled, true)
  assert.equal(grpResolved.triggers?.opt_in?.enabled, true)
  assert.equal(grpResolved.triggers?.opt_in?.reaction, 'rocket')
  assert.equal(grpResolved.triggers?.mentions?.enabled, false)
  assert.equal(grpResolved.workflows?.[0]?.name, 'ocm-wf')
  assert.equal(resolveRepoAutomatic(cfg, 'org/in-group', false), true)
  assert.equal(resolveRepoAgent(cfg, 'org/in-group', 'claude'), 'codex')

  // Per-repo overrides Group and Global
  const repoResolved = resolveRepoTaskSettings(cfg, 'org/overridden')
  assert.equal(repoResolved.triggers?.opt_in?.reaction, 'heart')
  assert.equal(repoResolved.triggers?.mentions?.enabled, false)
  assert.equal(repoResolved.workflows?.[0]?.name, 'repo-wf')
  assert.equal(resolveRepoAutomatic(cfg, 'org/overridden', false), false)
  assert.equal(resolveRepoAgent(cfg, 'org/overridden', 'claude'), 'kiro')

  // buildScanConfig emits merged layers for all repos
  const scanCfg = buildScanConfig(cfg, { lookbackHours: 168, candidateLimit: 50 })
  const overrides = scanCfg.overrides as Record<string, unknown>[]
  assert.equal(overrides.length, 3)
  assert.deepEqual(overrides[0].match, [{ repo: 'org/global-only' }])
  assert.deepEqual(overrides[1].match, [{ repo: 'org/in-group' }])
  assert.deepEqual(overrides[2].match, [{ repo: 'org/overridden' }])
})

test('launches review in Orca workspace and frees concurrency on agent done & workspace removed', async () => {
  const stateDir = makeTempDir('outrider-orca-launch-')
  const fakeBin = makeFakeBin(stateDir)
  const itemId1 = '1'.repeat(64)
  const itemId2 = '2'.repeat(64)

  seedQueueItem(stateDir, {
    id: itemId1,
    repo: 'appetizers-io/outrider',
    pr: 101,
    title: 'First PR',
    url: 'https://github.com/appetizers-io/outrider/pull/101',
    head: 'a'.repeat(40),
    trigger: 'opt-in',
    created: '2026-12-15T08:00:00Z',
    scope: null
  })
  seedQueueItem(stateDir, {
    id: itemId2,
    repo: 'appetizers-io/outrider',
    pr: 102,
    title: 'Second PR',
    url: 'https://github.com/appetizers-io/outrider/pull/102',
    head: 'b'.repeat(40),
    trigger: 'mention',
    created: '2026-12-15T08:10:00Z',
    scope: null
  })

  const runner = makeDiscoveryRunner((_cmd, args) => {
    if (args[0] === 'crew' && args[1] === 'session-prompt') {
      return {
        code: 0,
        stdout: JSON.stringify({
          prompt: 'Review PR carefully.',
          own: true,
          author: 'mbruns',
          fork: false,
          head_mine: true,
          base_ref: 'main'
        }),
        stderr: ''
      }
    }
    return null
  })
  main.setWorkerTestHooks({ runner, stateDir })

  let createCounter = 0
  const host = mockHost({
    storage: {
      'outrider.config': {
        repos: ['appetizers-io/outrider'],
        paused: false,
        projectIds: { 'appetizers-io/outrider': 'proj-outrider' },
        remotes: { 'appetizers-io/outrider': 'origin' },
        repoSettings: {},
        automatic: {},
        automaticSince: {},
        repoAgents: {},
        globalSettings: {},
        groups: {},
        repoGroups: {}
      }
    },
    settings: {
      outriderBin: fakeBin,
      maxSessions: 1,
      defaultAgent: 'claude',
      openWorkspaceOnStart: true
    },
    results: {
      'project.list': {
        projects: [
          {
            id: 'proj-outrider',
            name: 'outrider',
            kind: 'git',
            hostId: 'ssh:dev',
            path: '/remote/outrider'
          }
        ],
        truncated: false
      },
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.create': () => ({ workspaceId: `ws-${++createCounter}` }),
      'workspace.rename': ({ name }: { name: string }) => ({ name }),
      'workspace.open': { opened: true },
      'agent.launch': () => ({ terminalId: `term-${createCounter}` }),
      'notifications.show': { delivered: true }
    }
  })

  const worker = await mountWorker(main, { host })

  const started1 = await worker.request('outrider.startReview', { itemId: itemId1 })
  assert.equal(started1.activeSessions, 1)
  assert.equal(started1.sessions[itemId1]?.status, 'running')
  assert.equal(started1.sessions[itemId1]?.workspaceId, 'ws-1')
  assert.equal(started1.sessions[itemId1]?.terminalId, 'term-1')

  // Concurrency limit (maxSessions: 1) blocks launching PR #102 while #101 is running
  await assert.rejects(
    () => worker.request('outrider.startReview', { itemId: itemId2 }),
    /Maximum concurrent sessions/
  )

  // Agent finishes PR #101 -> frees concurrency slot
  await worker.emit('agent.status.changed', {
    workspaceId: 'ws-1',
    paneKey: 'pane-1',
    terminalId: 'term-1',
    state: 'done',
    receivedAt: Date.now()
  })

  const afterDone = await worker.request('outrider.state')
  assert.equal(afterDone.activeSessions, 0)
  assert.equal(afterDone.sessions[itemId1]?.status, 'completed')

  // Now PR #102 can start
  const started2 = await worker.request('outrider.startReview', { itemId: itemId2 })
  assert.equal(started2.activeSessions, 1)
  assert.equal(started2.sessions[itemId2]?.workspaceId, 'ws-2')

  // Removing workspace ws-2 marks session stopped and frees slot
  await worker.emit('workspace.removed', {
    workspaceId: 'ws-2',
    kind: 'worktree',
    path: '/remote/outrider-ws-2'
  })

  const afterRemove = await worker.request('outrider.state')
  assert.equal(afterRemove.activeSessions, 0)
  assert.equal(afterRemove.sessions[itemId2]?.status, 'stopped')
  assert.deepEqual(worker.refusals, [])

  await worker.deactivate()
})

test('reuses existing PR workspace when still present in workspace.list and passes merged settings to session-prompt', async () => {
  const stateDir = makeTempDir('outrider-orca-reuse-')
  const fakeBin = makeFakeBin(stateDir)
  const oldItemId = 'a'.repeat(64)
  const newItemId = 'b'.repeat(64)

  seedQueueItem(stateDir, {
    id: newItemId,
    repo: 'appetizers-io/outrider',
    pr: 55,
    title: 'Updated PR #55',
    url: 'https://github.com/appetizers-io/outrider/pull/55',
    head: 'c'.repeat(40),
    trigger: 'review reply',
    created: '2026-12-15T10:00:00Z',
    scope: null
  })

  let capturedPromptPayload: Record<string, unknown> | null = null
  const runner = makeDiscoveryRunner((_cmd, args, options) => {
    if (args[0] === 'crew' && args[1] === 'session-prompt') {
      capturedPromptPayload = JSON.parse(options?.input || '{}') as Record<string, unknown>
      return {
        code: 0,
        stdout: JSON.stringify({
          prompt: 'Review PR #55.',
          own: true,
          author: 'mbruns',
          fork: false,
          head_mine: true,
          base_ref: 'main'
        }),
        stderr: ''
      }
    }
    return null
  })
  main.setWorkerTestHooks({ runner, stateDir })

  let workspaceCreateCalls = 0
  let launchedWorkspaceId = ''
  let launchedAgent = ''
  const host = mockHost({
    storage: {
      'outrider.config': {
        repos: ['appetizers-io/outrider'],
        paused: false,
        projectIds: { 'appetizers-io/outrider': 'proj-1' },
        remotes: { 'appetizers-io/outrider': 'origin' },
        repoSettings: {},
        automatic: {},
        automaticSince: {},
        repoAgents: {},
        globalSettings: {
          triggers: { opt_in: { enabled: true, reaction: 'eyes' } }
        },
        groups: {
          Appetizers: {
            agent: 'codex',
            settings: {
              workflows: [{ name: 'app-wf', on: 'activity', steps: ['Check tests'] }]
            }
          }
        },
        repoGroups: { 'appetizers-io/outrider': 'Appetizers' }
      },
      'outrider.sessions': {
        [oldItemId]: {
          itemId: oldItemId,
          repo: 'appetizers-io/outrider',
          pr: 55,
          title: 'Initial PR #55',
          head: '1'.repeat(40),
          status: 'completed',
          agent: 'claude',
          workspaceId: 'ws-existing-55',
          startedAt: 1_700_000_000_000,
          updatedAt: 1_700_000_001_000,
          attempt: 1
        }
      }
    },
    settings: { outriderBin: fakeBin, maxSessions: 2, defaultAgent: 'claude' },
    results: {
      'project.list': {
        projects: [
          {
            id: 'proj-1',
            name: 'outrider',
            kind: 'git',
            hostId: 'ssh:dev',
            path: '/remote/outrider'
          }
        ],
        truncated: false
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-existing-55',
            kind: 'worktree',
            name: 'outrider#55',
            projectId: 'proj-1',
            path: '/remote/outrider-ws-55',
            branch: 'review/outrider-pr-55',
            hostId: 'ssh:dev'
          }
        ],
        truncated: false
      },
      'workspace.create': () => {
        workspaceCreateCalls++
        return { workspaceId: 'ws-new' }
      },
      'workspace.rename': ({ name }: { name: string }) => ({ name }),
      'workspace.open': { opened: true },
      'agent.launch': ({ workspaceId, agent }: { workspaceId: string; agent: string }) => {
        launchedWorkspaceId = workspaceId
        launchedAgent = agent
        return { terminalId: 'term-reused' }
      },
      'notifications.show': { delivered: true }
    }
  })

  const worker = await mountWorker(main, { host })

  const snap = await worker.request('outrider.startReview', { itemId: newItemId })
  assert.equal(workspaceCreateCalls, 0)
  assert.equal(launchedWorkspaceId, 'ws-existing-55')
  assert.equal(launchedAgent, 'codex')
  assert.equal(snap.sessions[newItemId]?.workspaceId, 'ws-existing-55')

  const sentSettings = (capturedPromptPayload as { settings?: Record<string, unknown> } | null)?.settings
  assert.ok(sentSettings)
  assert.equal(
    ((sentSettings?.workflows as { name: string }[] | undefined)?.[0])?.name,
    'app-wf'
  )

  await worker.deactivate()
})

test('clears pending queue items without affecting active sessions or completed history', async () => {
  const stateDir = makeTempDir('outrider-orca-clear-')
  const fakeBin = makeFakeBin(stateDir)
  const pending1 = '1'.repeat(64)
  const pending2 = '2'.repeat(64)
  const activeId = '3'.repeat(64)

  seedQueueItem(stateDir, {
    id: pending1,
    repo: 'org/repo-a',
    pr: 1,
    title: 'Pending A',
    url: 'https://github.com/org/repo-a/pull/1',
    head: 'a'.repeat(40),
    trigger: 'opt-in',
    created: '2026-12-15T08:00:00Z'
  })
  seedQueueItem(stateDir, {
    id: pending2,
    repo: 'org/repo-b',
    pr: 2,
    title: 'Pending B',
    url: 'https://github.com/org/repo-b/pull/2',
    head: 'b'.repeat(40),
    trigger: 'mention',
    created: '2026-12-15T08:05:00Z'
  })
  seedQueueItem(stateDir, {
    id: activeId,
    repo: 'org/repo-a',
    pr: 3,
    title: 'Active A',
    url: 'https://github.com/org/repo-a/pull/3',
    head: 'c'.repeat(40),
    trigger: 'opt-in',
    created: '2026-12-15T08:10:00Z'
  })

  main.setWorkerTestHooks({ runner: makeDiscoveryRunner(), stateDir })
  const host = mockHost({
    storage: {
      'outrider.config': {
        ...defaultConfig(),
        repos: ['org/repo-a', 'org/repo-b']
      },
      'outrider.sessions': {
        [activeId]: {
          itemId: activeId,
          repo: 'org/repo-a',
          pr: 3,
          title: 'Active A',
          head: 'c'.repeat(40),
          status: 'running',
          agent: 'claude',
          workspaceId: 'ws-3',
          startedAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          attempt: 1
        }
      }
    },
    settings: { outriderBin: fakeBin },
    results: { 'project.list': { projects: [], truncated: false } }
  })

  const worker = await mountWorker(main, { host })

  // Clear only org/repo-a pending items: pending1 is cleared, activeId stays untouched, pending2 stays untouched
  const res1 = await worker.request('outrider.queue.clearPending', { repo: 'org/repo-a' })
  assert.equal(res1.cleared, 1)
  const p1 = res1.snapshot.items.find((i) => i.id === pending1)
  const p2 = res1.snapshot.items.find((i) => i.id === pending2)
  const act = res1.snapshot.items.find((i) => i.id === activeId)
  assert.equal(p1?.dismissed, true)
  assert.equal(p2?.dismissed, false)
  assert.equal(act?.dismissed, false)

  // Clear remaining all pending
  const res2 = await worker.request('outrider.queue.clearPending', {})
  assert.equal(res2.cleared, 1)
  assert.equal(res2.snapshot.items.find((i) => i.id === pending2)?.dismissed, true)
  assert.equal(res2.snapshot.items.find((i) => i.id === activeId)?.dismissed, false)

  await worker.deactivate()
})

test('manages global settings, groups, plugin settings, and standalone CLI config import', async () => {
  const stateDir = makeTempDir('outrider-orca-groups-')
  const fakeBin = makeFakeBin(stateDir)
  const runner = makeDiscoveryRunner((_cmd, args) => {
    if (args[0] === 'crew' && args[1] === 'import-settings') {
      return {
        code: 0,
        stdout: JSON.stringify({
          settings: {
            triggers: { opt_in: { enabled: true, reaction: 'rocket' } },
            workflows: [{ name: 'imported-wf', on: 'activity', steps: ['Step 1'] }]
          }
        }),
        stderr: ''
      }
    }
    return null
  })
  main.setWorkerTestHooks({ runner, stateDir })

  const host = mockHost({
    settings: { outriderBin: fakeBin, maxSessions: 2, pollIntervalSeconds: 60 },
    results: {
      'project.list': {
        projects: [
          {
            id: 'folder-proj',
            name: 'my-folder',
            kind: 'folder',
            hostId: 'ssh:dev',
            path: '/remote/folder'
          }
        ],
        truncated: false
      }
    }
  })

  const worker = await mountWorker(main, { host })

  // Verify folder projects are supported in state snapshot
  const initial = await worker.request('outrider.state')
  assert.equal(initial.projects.length, 1)
  assert.equal(initial.projects[0].kind, 'folder')

  // Save global settings
  const afterGlobal = await worker.request('outrider.globalSettings.save', {
    settings: {
      triggers: { own_prs: { enabled: true }, opt_in: { enabled: true, reaction: 'eyes' } }
    }
  })
  assert.equal(afterGlobal.config.globalSettings.triggers?.opt_in?.reaction, 'eyes')

  // Create group and assign repo
  const afterGroup = await worker.request('outrider.groups.save', {
    name: 'OCM',
    group: { automatic: true, agent: 'codex', settings: {} }
  })
  assert.equal(afterGroup.config.groups.OCM?.agent, 'codex')

  // Update plugin settings via orca.settings.set
  const afterSettings = await worker.request('outrider.settings.update', {
    maxSessions: 4,
    pollIntervalSeconds: 120,
    autoLaunch: true
  })
  assert.equal(afterSettings.maxSessions, 4)
  assert.equal(afterSettings.pollIntervalSeconds, 120)
  assert.equal(afterSettings.autoLaunch, true)

  // Import standalone Outrider CLI config YAML with repos.include
  const imported = await worker.request('outrider.cli.import', {
    content: 'repos:\n  include:\n    - appetizers-io/outrider\n    - open-component-model/ocm\n',
    target: 'global',
    importRepos: true
  })
  assert.deepEqual(imported.importedRepos, ['appetizers-io/outrider', 'open-component-model/ocm'])
  assert.equal(imported.snapshot.config.repos.length, 2)
  assert.equal(imported.snapshot.config.globalSettings.workflows?.[0]?.name, 'imported-wf')

  // Delete group cleans up cleanly
  const afterDelete = await worker.request('outrider.groups.delete', { name: 'OCM' })
  assert.equal(afterDelete.config.groups.OCM, undefined)

  await worker.deactivate()
})

function buildTestRuntimeArchive(version: string): {
  archiveBytes: Buffer
  sha256: string
  manifest: RuntimeReleaseManifest
  platformKey: string
} {
  const tmp = makeTempDir('outrider-archive-')
  const binName = getBinaryName()
  const binPath = path.join(tmp, binName)
  fs.writeFileSync(binPath, '#!/bin/sh\necho "outrider"\n', { mode: 0o755 })

  const platformKey = getPlatformKey()
  const semver = version.slice(1)
  const ext = platformKey.startsWith('windows_') ? 'zip' : 'tar.gz'
  const archiveName = `outrider_${semver}_${platformKey}.${ext}`
  const archivePath = path.join(tmp, archiveName)

  if (ext === 'zip') {
    execFileSync('tar', ['-a', '-cf', archivePath, '-C', tmp, binName])
  } else {
    execFileSync('tar', ['-czf', archivePath, '-C', tmp, binName])
  }

  const archiveBytes = fs.readFileSync(archivePath)
  const sha256 = crypto.createHash('sha256').update(archiveBytes).digest('hex')
  const manifest: RuntimeReleaseManifest = {
    version,
    artifacts: {
      [platformKey]: { name: archiveName, sha256 }
    }
  }
  return { archiveBytes, sha256, manifest, platformKey }
}

test('installPinnedRuntime verifies SHA-256, rejects tampered downloads, and deduplicates concurrent installs', async () => {
  const stateDir = makeTempDir('outrider-runtime-install-')
  const { archiveBytes, manifest } = buildTestRuntimeArchive('v0.4.0')

  // Tampered download must fail closed and leave nothing installed
  const tamperedBytes = Buffer.from(archiveBytes)
  tamperedBytes[tamperedBytes.length - 1] ^= 0xff
  const tamperedFetch: FetchFn = async () => new Response(tamperedBytes, { status: 200 })

  await assert.rejects(
    () => installPinnedRuntime(stateDir, makeDiscoveryRunner(), tamperedFetch, { manifest }),
    /SHA-256 checksum mismatch/
  )
  const expectedPath = getPrivateRuntimePath(stateDir, manifest)
  assert.ok(expectedPath)
  assert.equal(fs.existsSync(expectedPath), false)

  // Valid download succeeds and concurrent calls share a single fetch
  let fetchCalls = 0
  const validFetch: FetchFn = async () => {
    fetchCalls++
    return new Response(archiveBytes, { status: 200 })
  }
  const [res1, res2] = await Promise.all([
    installPinnedRuntime(stateDir, makeDiscoveryRunner(), validFetch, { manifest }),
    installPinnedRuntime(stateDir, makeDiscoveryRunner(), validFetch, { manifest })
  ])
  assert.equal(fetchCalls, 1)
  assert.equal(res1.path, expectedPath)
  assert.equal(res2.path, expectedPath)
  assert.equal(res1.version, 'v0.4.0')
  assert.equal(fs.existsSync(expectedPath), true)
})

test('discoverOutrider falls back to pinned private runtime when not on PATH', async () => {
  const stateDir = makeTempDir('outrider-discover-private-')
  const release = readRuntimeRelease()
  const privatePath = getPrivateRuntimePath(stateDir, release)
  assert.ok(privatePath)
  fs.mkdirSync(path.dirname(privatePath), { recursive: true })
  fs.writeFileSync(privatePath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })

  // Runner only treats the private runtime path as compatible (simulating missing/incompatible host binaries)
  const runner: CommandRunner = async (cmd, args) => {
    if (cmd !== privatePath) {
      return { code: 1, stdout: '', stderr: 'not compatible' }
    }
    if (args.includes('scan') && args.includes('--help')) {
      return { code: 0, stdout: 'Usage: --state-dir', stderr: '' }
    }
    if (args.includes('session-prompt') && args.includes('--help')) {
      return { code: 0, stdout: 'PR ownership metadata', stderr: '' }
    }
    if (args.includes('capture') && args.includes('--help')) {
      return { code: 0, stdout: 'Usage: --pr', stderr: '' }
    }
    if (args.includes('--version')) {
      return { code: 0, stdout: 'outrider 0.4.0', stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }

  const prevOutriderBin = process.env.OUTRIDER_BIN
  delete process.env.OUTRIDER_BIN
  try {
    const found = await discoverOutrider('', runner, stateDir)
    assert.equal(found.ready, true)
    assert.equal(found.path, privatePath)
    assert.equal(found.version, '0.4.0')
  } finally {
    if (prevOutriderBin !== undefined) process.env.OUTRIDER_BIN = prevOutriderBin
  }
})

test('outrider.runtime.install RPC handler installs pinned runtime and returns updated doctor report', async () => {
  const stateDir = makeTempDir('outrider-rpc-install-')
  const release = readRuntimeRelease()
  const platformKey = getPlatformKey()
  const pinned = release.artifacts[platformKey]
  assert.ok(pinned, `Expected pinned artifact for ${platformKey}`)

  // 1. Fail-closed when downloaded bytes do not match pinned SHA-256
  main.setWorkerTestHooks({
    runner: makeDiscoveryRunner(),
    fetchFn: async () => new Response(Buffer.from('not-a-valid-tarball'), { status: 200 }),
    stateDir
  })

  const host = mockHost({
    settings: { outriderBin: '' },
    results: { 'project.list': { projects: [], truncated: false } }
  })

  const worker = await mountWorker(main, { host })

  await assert.rejects(
    () => worker.request('outrider.runtime.install'),
    /SHA-256 checksum mismatch/
  )

  // 2. Succeeds when archive matches manifest SHA-256 and returns { installed: true, path, version, doctor }
  const { archiveBytes, manifest } = buildTestRuntimeArchive(release.version)
  main.setWorkerTestHooks({
    runner: makeDiscoveryRunner(),
    fetchFn: async () => new Response(archiveBytes, { status: 200 }),
    stateDir,
    runtimeManifest: manifest
  })

  const result = await worker.request('outrider.runtime.install')
  assert.equal(result.installed, true)
  assert.equal(result.version, release.version)
  assert.equal(result.path, getPrivateRuntimePath(stateDir, manifest))
  assert.equal(fs.existsSync(result.path), true)
  assert.equal(result.doctor.pinnedVersion, release.version)
  assert.equal(result.doctor.checks.find((c) => c.name === 'outrider')?.ready, true)

  await worker.deactivate()
})
