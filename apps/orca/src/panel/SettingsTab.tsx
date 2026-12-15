// Settings tab: plugin settings, global triggers & workflows, and named repository groups.
import {
  Box,
  Button,
  Card,
  IconButton,
  Input,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Stack,
  Switch,
  Text
} from 'orca'
import '../protocol'
import type { GroupConfig, OutriderSnapshot } from '../protocol'
import {
  applySnapshot,
  AUTO_OVERRIDE_OPTIONS,
  autoLaunchDraft,
  BASE_AGENTS,
  candidateLimitDraft,
  cloneJson,
  defaultAgentDraft,
  feedback,
  globalDraftSettings,
  globalEditorMode,
  globalYamlText,
  groupDraftAgent,
  groupDraftAuto,
  groupDraftKey,
  groupDraftSettings,
  groupEditorMode,
  groupYamlText,
  INHERIT_AGENT_OPTIONS,
  lookbackHoursDraft,
  maxSessionsDraft,
  newGroupName,
  openWorkspaceDraft,
  pollIntervalDraft,
  resolveSettingsFromEditor,
  runAction,
  selectedGroup,
  switchEditorMode,
  syncGroupDraft
} from './state'
import { TaskSettingsEditor } from './TaskSettingsEditor'

async function saveGlobalTaskSettings(): Promise<void> {
  await runAction(
    'saveGlobal',
    async () => {
      const resolvedSettings = await resolveSettingsFromEditor(
        read(globalEditorMode),
        read(globalDraftSettings),
        read(globalYamlText)
      )
      const snap = await plugin.request('outrider.globalSettings.save', {
        settings: resolvedSettings
      })
      set(globalDraftSettings, cloneJson(snap.config.globalSettings ?? {}))
      applySnapshot(snap)
      return snap
    },
    () => 'Saved global triggers & workflows.'
  )
}

async function savePluginSettings(): Promise<void> {
  const poll = Number.parseInt(read(pollIntervalDraft), 10)
  const maxSess = Number.parseInt(read(maxSessionsDraft), 10)
  const lookback = Number.parseInt(read(lookbackHoursDraft), 10)
  const limit = Number.parseInt(read(candidateLimitDraft), 10)
  if (!Number.isFinite(poll) || poll < 15) {
    set(feedback, { tone: 'danger', message: 'Poll interval must be at least 15 seconds.' })
    return
  }
  if (!Number.isFinite(maxSess) || maxSess < 1 || maxSess > 20) {
    set(feedback, {
      tone: 'danger',
      message: 'Max concurrent sessions must be between 1 and 20.'
    })
    return
  }
  if (!Number.isFinite(lookback) || lookback < 1) {
    set(feedback, { tone: 'danger', message: 'Lookback window must be at least 1 hour.' })
    return
  }
  if (!Number.isFinite(limit) || limit < 1) {
    set(feedback, { tone: 'danger', message: 'Candidate limit must be at least 1.' })
    return
  }

  await runAction(
    'saveSettings',
    async () => {
      const snap = await plugin.request('outrider.settings.update', {
        pollIntervalSeconds: poll,
        maxSessions: maxSess,
        defaultAgent: read(defaultAgentDraft),
        autoLaunch: read(autoLaunchDraft),
        lookbackHours: lookback,
        candidateLimit: limit,
        openWorkspaceOnStart: read(openWorkspaceDraft)
      })
      applySnapshot(snap)
      return snap
    },
    () => 'Saved plugin settings.'
  )
}

async function createGroup(submitted?: string): Promise<void> {
  const name = (typeof submitted === 'string' ? submitted : read(newGroupName)).trim()
  if (!name) return
  await runAction(
    'createGroup',
    async () => {
      const snap = await plugin.request('outrider.groups.save', {
        name,
        group: { automatic: null, agent: null, settings: {} }
      })
      set(newGroupName, '')
      set(selectedGroup, name)
      applySnapshot(snap)
      syncGroupDraft(snap, name)
      return snap
    },
    () => `Created group "${name}"`
  )
}

async function saveSelectedGroup(): Promise<void> {
  const name = read(selectedGroup)
  if (!name) return
  await runAction(
    `saveGroup:${name}`,
    async () => {
      const resolvedSettings = await resolveSettingsFromEditor(
        read(groupEditorMode),
        read(groupDraftSettings),
        read(groupYamlText)
      )
      const auto = read(groupDraftAuto)
      const agent = read(groupDraftAgent)
      const group: GroupConfig = {
        automatic: auto === '__inherit__' ? null : auto === 'true',
        agent: agent === '__inherit__' ? null : agent,
        settings: resolvedSettings
      }
      const snap = await plugin.request('outrider.groups.save', { name, group })
      applySnapshot(snap)
      syncGroupDraft(snap, name)
      return snap
    },
    () => `Saved group "${name}"`
  )
}

async function deleteSelectedGroup(): Promise<void> {
  const name = read(selectedGroup)
  if (!name) return
  await runAction(
    `deleteGroup:${name}`,
    async () => {
      const snap = await plugin.request('outrider.groups.delete', { name })
      set(groupDraftKey, '')
      set(selectedGroup, '')
      applySnapshot(snap)
      return snap
    },
    () => `Deleted group "${name}"`
  )
}

export function SettingsTab({ snap, busy }: { snap: OutriderSnapshot; busy: string | null }) {
  const groupNames = Object.keys(snap.config.groups).sort()
  const activeGroup =
    read(selectedGroup) && snap.config.groups[read(selectedGroup)]
      ? read(selectedGroup)
      : groupNames[0] || ''

  return (
    <Stack gap="md">
      <Card
        title="Plugin Settings"
        description="Core polling, concurrency, and workspace behavior."
      >
        <Stack gap="xs">
          <Input
            label="Poll interval (seconds)"
            value={read(pollIntervalDraft)}
            disabled={busy !== null}
            onChange={(v) => set(pollIntervalDraft, v)}
          />
          <Input
            label="Max concurrent sessions"
            value={read(maxSessionsDraft)}
            disabled={busy !== null}
            onChange={(v) => set(maxSessionsDraft, v)}
          />
          <Select
            label="Default review agent"
            value={read(defaultAgentDraft)}
            options={BASE_AGENTS}
            disabled={busy !== null}
            onChange={(v) => set(defaultAgentDraft, v)}
          />
          <Input
            label="Lookback window (hours)"
            value={read(lookbackHoursDraft)}
            disabled={busy !== null}
            onChange={(v) => set(lookbackHoursDraft, v)}
          />
          <Input
            label="Candidate limit"
            value={read(candidateLimitDraft)}
            disabled={busy !== null}
            onChange={(v) => set(candidateLimitDraft, v)}
          />
          <Switch
            label="Auto-launch reviews"
            checked={read(autoLaunchDraft)}
            disabled={busy !== null}
            onChange={(v) => set(autoLaunchDraft, v)}
          />
          <Switch
            label="Open workspace on start"
            checked={read(openWorkspaceDraft)}
            disabled={busy !== null}
            onChange={(v) => set(openWorkspaceDraft, v)}
          />
          <Row justify="end">
            <Button
              size="sm"
              icon="check"
              disabled={busy !== null}
              onPress={savePluginSettings}
            >
              Save Plugin Settings
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card
        title="Global Triggers & Workflows"
        description="Baseline triggers and workflows inherited by all groups and repositories."
      >
        <Stack gap="sm">
          <TaskSettingsEditor
            scopeKey="global"
            value={read(globalDraftSettings)}
            onChange={(next) => set(globalDraftSettings, next)}
            mode={read(globalEditorMode)}
            yamlText={read(globalYamlText)}
            onYamlChange={(text) => set(globalYamlText, text)}
            onSwitchMode={(nextMode) =>
              void switchEditorMode(
                read(globalEditorMode),
                nextMode,
                globalDraftSettings,
                globalYamlText,
                globalEditorMode
              )
            }
            busy={busy !== null}
          />
          <Row justify="end">
            <Button
              size="sm"
              icon="check"
              disabled={busy !== null}
              onPress={saveGlobalTaskSettings}
            >
              Save Global Settings
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card
        title="Groups"
        description="Named presets (e.g. OCM, Appetizers) that override Global settings for assigned repos."
      >
        <Stack gap="sm">
          <Row gap="xs" align="end">
            <Box grow>
              <Input
                label="New group name"
                placeholder="e.g. OCM or Appetizers"
                value={read(newGroupName)}
                disabled={busy !== null}
                onChange={(v) => set(newGroupName, v)}
                onSubmit={(v) => createGroup(v)}
              />
            </Box>
            <Button
              size="sm"
              icon="add"
              disabled={busy !== null || !read(newGroupName).trim()}
              onPress={() => createGroup()}
            >
              Create
            </Button>
          </Row>

          {groupNames.length === 0 ? (
            <Text size="xs" muted>
              No groups created yet. Create a group above to share workflows and overrides across
              repositories.
            </Text>
          ) : (
            <Stack gap="sm">
              <Separator />
              <Row gap="xs" align="center">
                <Box grow>
                  <Select
                    label="Select group"
                    value={activeGroup}
                    options={groupNames.map((g) => ({ value: g, label: g }))}
                    disabled={busy !== null}
                    onChange={(g) => {
                      set(selectedGroup, g)
                      syncGroupDraft(snap, g)
                    }}
                  />
                </Box>
                <IconButton
                  icon="delete"
                  label={`Delete group ${activeGroup}`}
                  size="sm"
                  variant="ghost"
                  tone="danger"
                  disabled={busy !== null || !activeGroup}
                  onPress={deleteSelectedGroup}
                />
              </Row>

              <Select
                label="Group automatic sessions"
                value={read(groupDraftAuto)}
                options={AUTO_OVERRIDE_OPTIONS}
                disabled={busy !== null}
                onChange={(v) => set(groupDraftAuto, v)}
              />

              <Select
                label="Group review agent"
                value={read(groupDraftAgent)}
                options={INHERIT_AGENT_OPTIONS}
                disabled={busy !== null}
                onChange={(v) => set(groupDraftAgent, v)}
              />

              <TaskSettingsEditor
                scopeKey={`group:${activeGroup}`}
                value={read(groupDraftSettings)}
                onChange={(next) => set(groupDraftSettings, next)}
                mode={read(groupEditorMode)}
                yamlText={read(groupYamlText)}
                onYamlChange={(text) => set(groupYamlText, text)}
                onSwitchMode={(nextMode) =>
                  void switchEditorMode(
                    read(groupEditorMode),
                    nextMode,
                    groupDraftSettings,
                    groupYamlText,
                    groupEditorMode
                  )
                }
                busy={busy !== null}
              />

              <Row justify="end">
                <Button
                  size="sm"
                  icon="check"
                  disabled={busy !== null || !activeGroup}
                  onPress={saveSelectedGroup}
                >
                  Save Group
                </Button>
              </Row>
            </Stack>
          )}
        </Stack>
      </Card>
    </Stack>
  )
}
