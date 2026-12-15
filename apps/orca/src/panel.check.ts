// Scenarios rendered by `orca plugin check` against a fresh mock host.
import { defineCheck } from 'orca/testing'
import type { OutriderSnapshot } from './protocol'

const baseSnapshot: OutriderSnapshot = {
  config: {
    repos: ['appetizers-io/outrider', 'open-component-model/ocm'],
    paused: false,
    projectIds: { 'appetizers-io/outrider': 'proj-1' },
    remotes: { 'appetizers-io/outrider': 'origin' },
    repoSettings: {
      'appetizers-io/outrider': {
        triggers: {
          own_prs: { enabled: true },
          opt_in: { enabled: true, reaction: 'rocket' }
        }
      }
    },
    automatic: { 'appetizers-io/outrider': true },
    automaticSince: {},
    repoAgents: { 'appetizers-io/outrider': 'codex' },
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
      OCM: {
        automatic: false,
        agent: 'claude',
        settings: {
          triggers: { opt_in: { enabled: true, reaction: 'eyes' } },
          workflows: [
            {
              name: 'ocm-review',
              on: 'discussions_resolved',
              steps: ['Verify all threads are resolved.']
            }
          ]
        }
      }
    },
    repoGroups: {
      'open-component-model/ocm': 'OCM'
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
      name: 'outrider',
      kind: 'git',
      hostId: 'local',
      path: '/tmp/outrider',
      remotes: [{ name: 'origin', repo: 'appetizers-io/outrider' }]
    },
    {
      id: 'proj-2',
      name: 'ocm-folder',
      kind: 'folder',
      hostId: 'local',
      path: '/tmp/ocm',
      remotes: [{ name: 'upstream', repo: 'open-component-model/ocm' }]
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
            repo: 'appetizers-io/outrider',
            pr: 42,
            title: 'Add native Orca plugin support',
            url: 'https://github.com/appetizers-io/outrider/pull/42',
            head: 'b'.repeat(40),
            trigger: 'opt-in reaction',
            created: '2026-12-15T08:00:00Z',
            session: {
              itemId: 'a'.repeat(64),
              repo: 'appetizers-io/outrider',
              pr: 42,
              title: 'Add native Orca plugin support',
              head: 'b'.repeat(40),
              status: 'running',
              agent: 'claude',
              workspaceId: 'ws-42',
              terminalId: 'term-42',
              startedAt: 1_700_000_000_000,
              updatedAt: 1_700_000_000_000,
              attempt: 1
            }
          },
          {
            id: 'c'.repeat(64),
            repo: 'open-component-model/ocm',
            pr: 43,
            title: 'Fix concurrency limit handling',
            url: 'https://github.com/open-component-model/ocm/pull/43',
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
  }
})
