// Scenarios rendered by `orca plugin check` against a fresh mock host.
import { defineCheck } from 'orca/testing'
import type { OutriderSnapshot } from './protocol'

const baseSnapshot: OutriderSnapshot = {
  config: {
    repos: ['acme/payments-api', 'acme/web-app'],
    paused: false,
    projectIds: { 'acme/payments-api': 'proj-1' },
    remotes: { 'acme/payments-api': 'origin' },
    repoSettings: {
      'acme/payments-api': {
        triggers: {
          own_prs: { enabled: true },
          opt_in: { enabled: true, reaction: 'rocket' }
        }
      }
    },
    automatic: { 'acme/payments-api': true },
    automaticSince: {},
    repoAgents: { 'acme/payments-api': 'codex' },
    globalSettings: {
      triggers: {
        own_prs: { enabled: true },
        opt_in: { enabled: true, reaction: 'eyes' },
        review_replies: { enabled: true },
        mentions: { enabled: true }
      },
      workflows: [
        {
          name: 'technical-review',
          on: 'activity',
          steps: ['Review diff for correctness.', 'Summarize risks.']
        }
      ]
    },
    groups: {
      Backend: {
        automatic: false,
        agent: 'claude',
        settings: {
          triggers: { opt_in: { enabled: true, reaction: 'eyes' } },
          workflows: [
            {
              name: 'backend-review',
              on: 'discussions_resolved',
              steps: ['Verify all threads are resolved.']
            }
          ]
        }
      }
    },
    repoGroups: {
      'acme/web-app': 'Backend'
    }
  },
  items: [],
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
  events: [
    {
      time: 1_700_000_000_000,
      level: 'info',
      message: 'Scan completed across 2 repo(s).'
    }
  ],
  projects: [
    {
      id: 'proj-1',
      name: 'payments-api',
      kind: 'git',
      hostId: 'local',
      path: '/tmp/payments-api',
      remotes: [{ name: 'origin', repo: 'acme/payments-api' }]
    },
    {
      id: 'proj-2',
      name: 'web-app',
      kind: 'folder',
      hostId: 'local',
      path: '/tmp/web-app',
      remotes: [{ name: 'upstream', repo: 'acme/web-app' }]
    }
  ]
}

export default defineCheck({
  empty: {
    requests: {
      'outrider.state': () => ({
        ...baseSnapshot,
        config: { ...baseSnapshot.config, repos: [] }
      })
    }
  },
  activeQueue: {
    requests: {
      'outrider.state': () => ({
        ...baseSnapshot,
        activeSessions: 1,
        items: [
          {
            id: 'a'.repeat(64),
            repo: 'acme/payments-api',
            pr: 42,
            title: 'Add idempotency key validation for webhook retries',
            url: 'https://github.com/acme/payments-api/pull/42',
            head: 'b'.repeat(40),
            trigger: 'opt-in reaction',
            created: '2026-12-15T08:00:00Z',
            session: {
              itemId: 'a'.repeat(64),
              repo: 'acme/payments-api',
              pr: 42,
              title: 'Add idempotency key validation for webhook retries',
              head: 'b'.repeat(40),
              status: 'running',
              agent: 'antigravity',
              workspaceId: 'ws-42',
              terminalId: 'term-42',
              startedAt: 1_700_000_000_000,
              updatedAt: 1_700_000_000_000,
              attempt: 1
            }
          },
          {
            id: 'c'.repeat(64),
            repo: 'acme/web-app',
            pr: 118,
            title: 'Fix race condition in checkout state machine',
            url: 'https://github.com/acme/web-app/pull/118',
            head: 'd'.repeat(40),
            trigger: 'review reply',
            created: '2026-12-15T08:30:00Z',
            session: null
          }
        ]
      })
    }
  },
  reposConfig: {
    persisted: { plugin: { 'outrider.tab': 'repos' } },
    requests: {
      'outrider.state': () => baseSnapshot
    }
  },
  settingsAndGroups: {
    persisted: { plugin: { 'outrider.tab': 'settings' } },
    requests: {
      'outrider.state': () => baseSnapshot
    }
  },
  pausedWithError: {
    requests: {
      'outrider.state': () => ({
        ...baseSnapshot,
        config: { ...baseSnapshot.config, paused: true },
        scanError: 'GitHub CLI authentication expired; run gh auth login.'
      })
    }
  },
  doctorTab: {
    persisted: { plugin: { 'outrider.tab': 'doctor' } },
    requests: {
      'outrider.state': () => baseSnapshot,
      'outrider.doctor': () => ({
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
      })
    }
  }
})
