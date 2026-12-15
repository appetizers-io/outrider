// Repos tab: manage watched repositories, Orca project/remote mappings, per-repo settings, and CLI config import.
import {
  Box,
  Button,
  Card,
  Checkbox,
  Collapsible,
  EmptyState,
  IconButton,
  Input,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Stack,
  Text,
  Textarea
} from 'orca'
import '../protocol'
import type { OutriderSnapshot } from '../protocol'
import {
  applySnapshot,
  AUTO_OVERRIDE_OPTIONS,
  cliConfigPath,
  cliConfigYaml,
  cliImportRepos,
  cliImportTarget,
  globalDraftInitialized,
  groupDraftKey,
  INHERIT_AGENT_OPTIONS,
  newRepoGroup,
  newRepoInput,
  repoDraftAgent,
  repoDraftAuto,
  repoDraftGroup,
  repoDraftKey,
  repoDraftProject,
  repoDraftRemote,
  repoDraftSettings,
  repoEditorMode,
  repoYamlText,
  resolveSettingsFromEditor,
  runAction,
  selectedRepo,
  switchEditorMode,
  syncRepoDraft
} from './state'
import { TaskSettingsEditor } from './TaskSettingsEditor'

async function addRepository(submitted?: string): Promise<void> {
  const repo = (typeof submitted === 'string' ? submitted : read(newRepoInput)).trim()
  if (!repo) return
  const grp = read(newRepoGroup)
  await runAction(
    'addRepo',
    async () => {
      const payload: { repo: string; group?: string } = { repo }
      if (grp && grp !== '__none__') payload.group = grp
      const snap = await plugin.request('outrider.repos.add', payload)
      applySnapshot(snap)
      set(newRepoInput, '')
      const added =
        snap.config.repos.find((r) => r.toLowerCase() === repo.toLowerCase()) ||
        snap.config.repos[snap.config.repos.length - 1]
      if (added) {
        set(selectedRepo, added)
        syncRepoDraft(snap, added)
      }
      return snap
    },
    () => `Added ${repo}`
  )
}

async function removeRepository(repo: string): Promise<void> {
  await runAction(
    `remove:${repo}`,
    async () => {
      const snap = await plugin.request('outrider.repos.remove', { repo })
      set(repoDraftKey, '')
      applySnapshot(snap)
      return snap
    },
    () => `Removed ${repo}`
  )
}

async function saveSelectedRepo(): Promise<void> {
  const repo = read(selectedRepo)
  if (!repo) return
  await runAction(
    `saveRepo:${repo}`,
    async () => {
      const resolvedSettings = await resolveSettingsFromEditor(
        read(repoEditorMode),
        read(repoDraftSettings),
        read(repoYamlText)
      )
      const grp = read(repoDraftGroup)
      const auto = read(repoDraftAuto)
      const agent = read(repoDraftAgent)
      const proj = read(repoDraftProject)
      const remote = read(repoDraftRemote)
      const snap = await plugin.request('outrider.repos.update', {
        repo,
        group: grp === '__none__' ? null : grp,
        automatic: auto === '__inherit__' ? null : auto === 'true',
        agent: agent === '__inherit__' ? null : agent,
        projectId: proj === '__auto__' ? null : proj,
        remote: remote === '__auto__' ? null : remote,
        settings: resolvedSettings
      })
      applySnapshot(snap)
      syncRepoDraft(snap, repo)
      return snap
    },
    () => `Saved settings for ${repo}`
  )
}

async function loadDefaultCliConfig(): Promise<void> {
  await runAction(
    'cliLoadDefault',
    async () => {
      const res = await plugin.request('outrider.cli.loadDefault')
      set(cliConfigPath, res.path)
      set(cliConfigYaml, res.content)
      if (!res.found) {
        throw new Error(`Default Outrider config not found at ${res.path}`)
      }
      return res
    },
    (res) => `Loaded ${res.path}`
  )
}

async function importCliConfig(): Promise<void> {
  const rawTarget = read(cliImportTarget)
  const content = read(cliConfigYaml)
  const pathVal = read(cliConfigPath).trim()
  const importRepos = read(cliImportRepos)

  let target: 'global' | 'repo' | 'group' = 'global'
  let repo: string | undefined
  let group: string | undefined
  if (rawTarget.startsWith('repo:')) {
    target = 'repo'
    repo = rawTarget.slice(5)
  } else if (rawTarget.startsWith('group:')) {
    target = 'group'
    group = rawTarget.slice(6)
  }

  await runAction(
    'cliImport',
    async () => {
      const payload: {
        content?: string
        path?: string
        target: 'global' | 'repo' | 'group'
        repo?: string
        group?: string
        importRepos: boolean
      } = { target, importRepos }
      if (content.trim()) payload.content = content
      if (pathVal) payload.path = pathVal
      if (repo) payload.repo = repo
      if (group) payload.group = group
      const res = await plugin.request('outrider.cli.import', payload)
      set(globalDraftInitialized, false)
      set(repoDraftKey, '')
      set(groupDraftKey, '')
      applySnapshot(res.snapshot)
      return res
    },
    (res) =>
      `Imported CLI config into ${rawTarget}${res.importedRepos.length > 0 ? ` (+${res.importedRepos.length} repo(s))` : ''}.`
  )
}

export function ReposTab({ snap, busy }: { snap: OutriderSnapshot; busy: string | null }) {
  const newRepo = read(newRepoInput)
  const newGrp = read(newRepoGroup)
  const currentRepo = read(selectedRepo)
  const activeRepo =
    currentRepo && snap.config.repos.includes(currentRepo)
      ? currentRepo
      : snap.config.repos[0] || ''

  const groupNames = Object.keys(snap.config.groups).sort()
  const groupOptions = [
    { value: '__none__', label: 'None (Global defaults only)' },
    ...groupNames.map((g) => ({ value: g, label: g }))
  ]

  const projectOptions = [
    { value: '__auto__', label: 'Auto-match by Git remote' },
    ...snap.projects.map((p) => {
      const tag = p.kind === 'folder' ? ' [folder]' : ''
      const preferred =
        p.remotes.find((r) => activeRepo && r.repo.toLowerCase() === activeRepo.toLowerCase()) ||
        p.remotes.find((r) => r.name === 'upstream') ||
        p.remotes.find((r) => r.name === 'origin') ||
        p.remotes[0]
      const remoteHint = preferred ? ` (${preferred.repo})` : ''
      return { value: p.id, label: `${p.name}${tag}${remoteHint}` }
    })
  ]

  const mappedProjectId = read(repoDraftProject)
  const selectedProject =
    mappedProjectId !== '__auto__'
      ? snap.projects.find((p) => p.id === mappedProjectId)
      : snap.projects.find((p) =>
          p.remotes.some((r) => r.repo.toLowerCase() === activeRepo.toLowerCase())
        )

  const detectedRemotes = selectedProject?.remotes ?? []
  const remoteOptions = [
    { value: '__auto__', label: 'Auto (prefer upstream, then origin)' },
    ...detectedRemotes.map((r) => ({
      value: r.name,
      label: `${r.name} · ${r.repo}`
    }))
  ]
  const currentRemoteVal = read(repoDraftRemote)
  const effectiveRemoteVal = remoteOptions.some((o) => o.value === currentRemoteVal)
    ? currentRemoteVal
    : '__auto__'

  const importTargetOptions = [
    { value: 'global', label: 'Global defaults' },
    ...groupNames.map((g) => ({ value: `group:${g}`, label: `Group: ${g}` })),
    ...snap.config.repos.map((r) => ({ value: `repo:${r}`, label: `Repo: ${r}` }))
  ]

  return (
    <Stack gap="md">
      <Card title="Add Repository">
        <Stack gap="xs">
          <Input
            label="Repository"
            labelHidden
            placeholder="owner/repo or https://github.com/owner/repo"
            value={newRepo}
            onChange={(v) => set(newRepoInput, v)}
            onSubmit={(v) => addRepository(v)}
          />
          {groupNames.length > 0 ? (
            <Select
              label="Initial group"
              value={groupOptions.some((o) => o.value === newGrp) ? newGrp : '__none__'}
              options={groupOptions}
              onChange={(v) => set(newRepoGroup, v)}
            />
          ) : null}
          <Row justify="end">
            <Button
              size="sm"
              icon="add"
              disabled={!newRepo.trim() || busy !== null}
              onPress={() => addRepository()}
            >
              Add Repo
            </Button>
          </Row>
        </Stack>
      </Card>

      {snap.config.repos.length === 0 ? (
        <EmptyState
          icon="folder"
          title="No watched repositories"
          description="Add a GitHub repository above or import from Outrider CLI config below."
        />
      ) : (
        <Card title="Repository Configuration">
          <Stack gap="sm">
            <Row gap="xs" align="center">
              <Box grow>
                <Select
                  label="Select repository"
                  value={activeRepo}
                  options={snap.config.repos.map((r) => ({
                    value: r,
                    label: snap.config.repoGroups[r] ? `${r} [${snap.config.repoGroups[r]}]` : r
                  }))}
                  onChange={(repo) => {
                    set(selectedRepo, repo)
                    syncRepoDraft(snap, repo)
                  }}
                />
              </Box>
              <IconButton
                icon="delete"
                label={`Remove ${activeRepo}`}
                size="sm"
                variant="ghost"
                tone="danger"
                disabled={busy !== null || !activeRepo}
                onPress={() => removeRepository(activeRepo)}
              />
            </Row>

            <Select
              label="Group"
              value={
                groupOptions.some((o) => o.value === read(repoDraftGroup))
                  ? read(repoDraftGroup)
                  : '__none__'
              }
              options={groupOptions}
              disabled={busy !== null}
              onChange={(v) => set(repoDraftGroup, v)}
            />

            <Select
              label="Orca project"
              value={
                projectOptions.some((o) => o.value === mappedProjectId)
                  ? mappedProjectId
                  : '__auto__'
              }
              options={projectOptions}
              disabled={busy !== null}
              onChange={(v) => {
                set(repoDraftProject, v)
                set(repoDraftRemote, '__auto__')
              }}
            />

            <Select
              label="Git remote"
              value={effectiveRemoteVal}
              options={remoteOptions}
              disabled={busy !== null}
              onChange={(v) => set(repoDraftRemote, v)}
            />

            <Select
              label="Automatic sessions"
              value={read(repoDraftAuto)}
              options={AUTO_OVERRIDE_OPTIONS}
              disabled={busy !== null}
              onChange={(v) => set(repoDraftAuto, v)}
            />

            <Select
              label="Review agent"
              value={read(repoDraftAgent)}
              options={INHERIT_AGENT_OPTIONS}
              disabled={busy !== null}
              onChange={(v) => set(repoDraftAgent, v)}
            />

            <Separator />

            <Text size="xs" muted>
              Per-repo triggers & workflows override Global and Group settings.
            </Text>

            <TaskSettingsEditor
              scopeKey={`repo:${activeRepo}`}
              value={read(repoDraftSettings)}
              onChange={(next) => set(repoDraftSettings, next)}
              mode={read(repoEditorMode)}
              yamlText={read(repoYamlText)}
              onYamlChange={(text) => set(repoYamlText, text)}
              onSwitchMode={(nextMode) =>
                void switchEditorMode(
                  read(repoEditorMode),
                  nextMode,
                  repoDraftSettings,
                  repoYamlText,
                  repoEditorMode
                )
              }
              busy={busy !== null}
            />

            <Row justify="end">
              <Button
                size="sm"
                icon="check"
                disabled={busy !== null || !activeRepo}
                onPress={saveSelectedRepo}
              >
                Save Repo Settings
              </Button>
            </Row>
          </Stack>
        </Card>
      )}

      <Collapsible
        title="Import Outrider CLI Config"
        description="Import watched repos & task settings from ~/.config/outrider/config.yaml."
      >
        <Stack gap="sm">
          <Row justify="between" align="center" wrap>
            <Button
              size="xs"
              variant="outline"
              icon="download"
              disabled={busy !== null}
              onPress={loadDefaultCliConfig}
            >
              Load default config.yaml
            </Button>
          </Row>
          <Input
            label="Config file path (optional)"
            placeholder="~/.config/outrider/config.yaml"
            value={read(cliConfigPath)}
            disabled={busy !== null}
            onChange={(v) => set(cliConfigPath, v)}
          />
          <Textarea
            label="Outrider CLI YAML"
            rows={6}
            placeholder="Paste Outrider config.yaml content or click Load default config.yaml"
            value={read(cliConfigYaml)}
            disabled={busy !== null}
            onChange={(v) => set(cliConfigYaml, v)}
          />
          <Select
            label="Import settings into"
            value={
              importTargetOptions.some((o) => o.value === read(cliImportTarget))
                ? read(cliImportTarget)
                : 'global'
            }
            options={importTargetOptions}
            disabled={busy !== null}
            onChange={(v) => set(cliImportTarget, v)}
          />
          <Checkbox
            label="Also import watched repositories from repos.include"
            checked={read(cliImportRepos)}
            disabled={busy !== null}
            onChange={(v) => set(cliImportRepos, v)}
          />
          <Row justify="end">
            <Button
              size="sm"
              icon="upload"
              disabled={
                busy !== null || (!read(cliConfigYaml).trim() && !read(cliConfigPath).trim())
              }
              onPress={importCliConfig}
            >
              Import CLI Config
            </Button>
          </Row>
        </Stack>
      </Collapsible>
    </Stack>
  )
}
