// Unit tests for the Outrider Orca sidebar panel.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import type { DoctorReport, OutriderSnapshot } from './protocol'

let view: TestPanel | undefined
afterEach(() => view?.unmount())

function makeSnapshot(overrides: Partial<OutriderSnapshot> = {}): OutriderSnapshot {
  return {
    config: {
      repos: ['appetizers-io/outrider', 'open-component-model/ocm'],
      paused: false,
      projectIds: { 'appetizers-io/outrider': 'proj-1' },
      remotes: { 'appetizers-io/outrider': 'origin' },
      repoSettings: {},
      automatic: {},
      automaticSince: {},
      repoAgents: {},
      globalSettings: {
        triggers: {
          own_prs: { enabled: true },
          opt_in: { enabled: true, reaction: 'eyes' },
          review_replies: { enabled: true },
          mentions: { enabled: true }
        },
        workflows: []
      },
      groups: {
        OCM: { automatic: null, agent: 'codex', settings: {} }
      },
      repoGroups: { 'open-component-model/ocm': 'OCM' }
    },
    items: [
      {
        id: 'a'.repeat(64),
        repo: 'appetizers-io/outrider',
        pr: 7,
        title: 'Support Orca native plugin',
        url: 'https://github.com/appetizers-io/outrider/pull/7',
        head: 'b'.repeat(40),
        trigger: 'opt-in reaction',
        created: '2026-12-15T09:00:00Z',
        session: null
      },
      {
        id: 'c'.repeat(64),
        repo: 'open-component-model/ocm',
        pr: 88,
        title: 'OCM controller fix',
        url: 'https://github.com/open-component-model/ocm/pull/88',
        head: 'd'.repeat(40),
        trigger: 'mention',
        created: '2026-12-15T08:00:00Z',
        session: null
      }
    ],
    sessions: {},
    activeSessions: 0,
    maxSessions: 2,
    pollIntervalSeconds: 60,
    defaultAgent: 'claude',
    autoLaunch: false,
    lookbackHours: 168,
    candidateLimit: 50,
    openWorkspaceOnStart: true,
    outriderBin: '',
    scanning: false,
    lastScan: 1_700_000_000_000,
    scanPartial: false,
    scanError: '',
    events: [{ time: 1_700_000_000_000, level: 'info', message: 'Scan completed.' }],
    projects: [
      {
        id: 'proj-1',
        name: 'outrider',
        kind: 'git',
        hostId: 'local',
        path: '/tmp/outrider',
        remotes: [{ name: 'origin', repo: 'appetizers-io/outrider' }]
      },
      {
        id: 'proj-2',
        name: 'ocm-dir',
        kind: 'folder',
        hostId: 'local',
        path: '/tmp/ocm',
        remotes: [{ name: 'upstream', repo: 'open-component-model/ocm' }]
      }
    ],
    ...overrides
  }
}

test('renders queue, filters by repo, clears pending, starts review, and toggles polling', async () => {
  let state = makeSnapshot()
  let startedId = ''
  let clearCalled = false
  const host = mockHost({
    requests: {
      'outrider.state': () => state,
      'outrider.togglePolling': ({ paused }) => {
        state = makeSnapshot({ config: { ...state.config, paused } })
        return state
      },
      'outrider.queue.clearPending': () => {
        clearCalled = true
        state = makeSnapshot({
          items: state.items.map((item) => ({ ...item, dismissed: true }))
        })
        return { cleared: 2, snapshot: state }
      },
      'outrider.startReview': ({ itemId }) => {
        startedId = itemId
        state = makeSnapshot({
          activeSessions: 1,
          items: state.items.map((item) =>
            item.id === itemId
              ? {
                  ...item,
                  session: {
                    itemId,
                    repo: item.repo,
                    pr: item.pr,
                    title: item.title,
                    head: item.head,
                    status: 'running',
                    agent: 'claude',
                    workspaceId: 'ws-7',
                    startedAt: 1_700_000_000_000,
                    updatedAt: 1_700_000_000_000,
                    attempt: 1
                  }
                }
              : item
          )
        })
        return state
      }
    }
  })

  view = await mount(panel, { host })
  assert.ok(view.find({ text: /Support Orca native plugin/ }))
  assert.ok(view.find({ text: /OCM controller fix/ }))

  // Filter to a single repo
  await view.select({ label: 'Filter queue by repository or group' }, 'repo:appetizers-io/outrider')
  assert.ok(view.find({ text: /Support Orca native plugin/ }))

  await view.press({ text: 'Start Review' })
  assert.equal(startedId, 'a'.repeat(64))
  assert.ok(view.find({ text: 'Open' }))

  await view.press({ label: 'Pause polling' })
  assert.ok(view.find({ text: 'Paused' }))

  // Reset filter to all and clear pending
  await view.select({ label: 'Filter queue by repository or group' }, '__all__')
  await view.press({ text: 'Clear pending' })
  assert.equal(clearCalled, true)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('submits a manual PR URL from the Review PR tab', async () => {
  const state = makeSnapshot()
  let submittedUrl = ''
  const report: DoctorReport = {
    ready: true,
    binaryPath: '/Users/test/.local/bin/outrider',
    binaryVersion: '0.3.0',
    stateDir: '/Users/test/.outrider-orca',
    canInstallRuntime: false,
    pinnedVersion: 'v0.4.0',
    checks: [{ name: 'outrider', ready: true, detail: '/Users/test/.local/bin/outrider (v0.3.0)' }]
  }

  const host = mockHost({
    requests: {
      'outrider.state': () => state,
      'outrider.reviewUrl': ({ url }) => {
        submittedUrl = url
        return {
          status: 'started' as const,
          itemId: 'a'.repeat(64),
          repo: 'appetizers-io/outrider',
          pr: 99,
          workspaceId: 'ws-99',
          snapshot: state
        }
      },
      'outrider.doctor': () => report
    }
  })

  view = await mount(panel, {
    host,
    persisted: { plugin: { 'outrider.tab': 'review' } }
  })

  await view.type(
    { testId: 'pr-url-input' },
    'https://github.com/appetizers-io/outrider/pull/99',
    { submit: true }
  )
  assert.equal(submittedUrl, 'https://github.com/appetizers-io/outrider/pull/99')
  assert.ok(view.find({ text: /appetizers-io\/outrider#99: started/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('toggles Form <-> YAML and saves per-repo settings in Repos tab', async () => {
  const state = makeSnapshot()
  let savedRepo = ''
  let convertCalls = 0

  const host = mockHost({
    requests: {
      'outrider.state': () => state,
      'outrider.settings.convert': () => {
        convertCalls++
        return {
          settings: { triggers: { opt_in: { enabled: true, reaction: 'rocket' } } },
          yaml: 'triggers:\n  opt_in:\n    enabled: true\n    reaction: rocket\n'
        }
      },
      'outrider.repos.update': ({ repo }) => {
        savedRepo = repo
        return state
      }
    }
  })

  view = await mount(panel, {
    host,
    persisted: { plugin: { 'outrider.tab': 'repos' } }
  })

  await view.press({ text: 'YAML' })
  assert.equal(convertCalls, 1)

  await view.press({ text: 'Form' })
  assert.equal(convertCalls, 2)

  await view.press({ text: 'Save Repo Settings' })
  assert.equal(savedRepo, 'appetizers-io/outrider')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('edits global workflows and saves plugin settings in Settings tab', async () => {
  const state = makeSnapshot()
  let savedGlobal = false
  let savedPluginSettings = false

  const host = mockHost({
    requests: {
      'outrider.state': () => state,
      'outrider.globalSettings.save': () => {
        savedGlobal = true
        return state
      },
      'outrider.settings.update': () => {
        savedPluginSettings = true
        return state
      }
    }
  })

  view = await mount(panel, {
    host,
    persisted: { plugin: { 'outrider.tab': 'settings' } }
  })

  await view.press({ text: 'Save Plugin Settings' })
  assert.equal(savedPluginSettings, true)

  await view.press({ text: 'Save Global Settings' })
  assert.equal(savedGlobal, true)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('shows Install Outrider Runtime button in Doctor tab and invokes outrider.runtime.install', async () => {
  const state = makeSnapshot()
  let installCalled = false
  const missingReport: DoctorReport = {
    ready: false,
    binaryPath: '',
    binaryVersion: '',
    stateDir: '/Users/test/.outrider-orca',
    canInstallRuntime: true,
    pinnedVersion: 'v0.4.0',
    checks: [
      {
        name: 'outrider',
        ready: false,
        detail: 'Compatible outrider binary not found on PATH or ~/.local/bin',
        help: 'Install the pinned Outrider runtime (v0.4.0) below.'
      },
      { name: 'git', ready: true, detail: 'git version 2.47.0' },
      { name: 'gh', ready: true, detail: 'Authenticated to github.com' }
    ]
  }
  const readyReport: DoctorReport = {
    ready: true,
    binaryPath: '/Users/test/.outrider-orca/runtime/v0.4.0/outrider',
    binaryVersion: '0.4.0',
    stateDir: '/Users/test/.outrider-orca',
    canInstallRuntime: false,
    pinnedVersion: 'v0.4.0',
    checks: [
      {
        name: 'outrider',
        ready: true,
        detail: '/Users/test/.outrider-orca/runtime/v0.4.0/outrider (v0.4.0)'
      },
      { name: 'git', ready: true, detail: 'git version 2.47.0' },
      { name: 'gh', ready: true, detail: 'Authenticated to github.com' }
    ]
  }

  const host = mockHost({
    requests: {
      'outrider.state': () => state,
      'outrider.doctor': () => missingReport,
      'outrider.runtime.install': () => {
        installCalled = true
        return {
          installed: true as const,
          path: '/Users/test/.outrider-orca/runtime/v0.4.0/outrider',
          version: 'v0.4.0',
          doctor: readyReport
        }
      }
    }
  })

  view = await mount(panel, {
    host,
    persisted: { plugin: { 'outrider.tab': 'doctor' } }
  })

  await view.press({ text: 'Run Check' })
  assert.ok(view.find({ text: 'Install Outrider Runtime (v0.4.0)' }))

  await view.press({ text: 'Install Outrider Runtime (v0.4.0)' })
  assert.equal(installCalled, true)
  assert.ok(view.find({ text: /Installed Outrider runtime v0\.4\.0/ }))
  assert.ok(view.find({ text: 'Ready' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})
