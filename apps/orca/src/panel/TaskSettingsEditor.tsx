// Reusable Form <-> YAML triggers and ordered workflows editor.
import {
  Box,
  Button,
  Checkbox,
  Field,
  IconButton,
  Input,
  Row,
  Select,
  Separator,
  Stack,
  Text,
  Textarea
} from 'orca'
import type { TaskSettings, WorkflowCondition, WorkflowConfig } from '../protocol'
import { REACTIONS, TRIGGER_ITEMS, WORKFLOW_CONDITIONS } from './state'

export interface TaskSettingsEditorProps {
  scopeKey: string
  value: TaskSettings
  onChange: (next: TaskSettings) => void
  mode: 'form' | 'yaml'
  yamlText: string
  onYamlChange: (text: string) => void
  onSwitchMode: (nextMode: 'form' | 'yaml') => void
  busy: boolean
}

export function TaskSettingsEditor({
  scopeKey,
  value,
  onChange,
  mode,
  yamlText,
  onYamlChange,
  onSwitchMode,
  busy
}: TaskSettingsEditorProps) {
  const triggers = value.triggers ?? {}
  const workflows: WorkflowConfig[] = Array.isArray(value.workflows) ? value.workflows : []
  const optInEnabled = triggers.opt_in?.enabled !== false

  function updateTrigger(
    key: 'own_prs' | 'opt_in' | 'review_replies' | 'mentions',
    patch: Record<string, unknown>
  ): void {
    const current = triggers[key] ?? {}
    onChange({
      ...value,
      triggers: {
        ...triggers,
        [key]: { ...current, ...patch }
      }
    })
  }

  function updateWorkflow(index: number, patch: Partial<WorkflowConfig>): void {
    const next = workflows.map((wf, i) => (i === index ? { ...wf, ...patch } : wf))
    onChange({ ...value, workflows: next })
  }

  function moveWorkflow(index: number, delta: -1 | 1): void {
    const target = index + delta
    if (target < 0 || target >= workflows.length) return
    const next = [...workflows]
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved)
    onChange({ ...value, workflows: next })
  }

  function removeWorkflow(index: number): void {
    onChange({
      ...value,
      workflows: workflows.filter((_, i) => i !== index)
    })
  }

  function addWorkflow(): void {
    onChange({
      ...value,
      workflows: [
        ...workflows,
        {
          name: `review-${workflows.length + 1}`,
          on: 'activity',
          match: [{}],
          steps: [
            'Inspect the changed code for correctness.',
            'Summarize findings and remaining uncertainties.'
          ]
        }
      ]
    })
  }

  return (
    <Stack gap="sm">
      <Row gap="xs" align="center">
        <Button
          size="xs"
          variant={mode === 'form' ? 'solid' : 'outline'}
          disabled={busy}
          onPress={() => onSwitchMode('form')}
        >
          Form
        </Button>
        <Button
          size="xs"
          variant={mode === 'yaml' ? 'solid' : 'outline'}
          disabled={busy}
          onPress={() => onSwitchMode('yaml')}
        >
          YAML
        </Button>
      </Row>

      {mode === 'yaml' ? (
        <Stack gap="xs">
          <Field
            label="Settings YAML"
            description="Standalone Outrider settings fields (triggers, workflows, prompts, ignore_authors, overrides)."
          >
            <Textarea
              key={`${scopeKey}-yaml`}
              label="Settings YAML"
              labelHidden
              rows={12}
              value={yamlText}
              disabled={busy}
              onChange={onYamlChange}
            />
          </Field>
        </Stack>
      ) : (
        <Stack gap="sm">
          <Stack gap="xs">
            <Text size="xs" weight="semibold">
              Triggers
            </Text>
            {TRIGGER_ITEMS.map(({ key, label }) => {
              const checked = triggers[key]?.enabled !== false
              return (
                <Stack key={`${scopeKey}-trig-${key}`} gap="xs">
                  <Checkbox
                    label={label}
                    checked={checked}
                    disabled={busy}
                    onChange={(enabled) => updateTrigger(key, { enabled })}
                  />
                  {key === 'opt_in' ? (
                    <Select
                      label="Opt-in reaction"
                      value={String(triggers.opt_in?.reaction || 'eyes')}
                      options={REACTIONS}
                      disabled={busy || !optInEnabled}
                      onChange={(reaction) => updateTrigger('opt_in', { reaction })}
                    />
                  ) : null}
                </Stack>
              )
            })}
          </Stack>

          <Separator />

          <Stack gap="xs">
            <Row justify="between" align="center">
              <Text size="xs" weight="semibold">
                Workflows ({workflows.length})
              </Text>
              <Button size="xs" variant="outline" icon="add" disabled={busy} onPress={addWorkflow}>
                Add workflow
              </Button>
            </Row>

            {workflows.length === 0 ? (
              <Text size="xs" muted>
                No workflows defined at this level.
              </Text>
            ) : (
              <Stack gap="xs">
                {workflows.map((wf, index) => (
                  <Box key={`${scopeKey}-wf-${index}`} border radius="sm" padding="xs">
                    <Stack gap="xs">
                      <Row justify="between" align="center" gap="xs">
                        <Text size="xs" weight="semibold">
                          Workflow {index + 1}
                        </Text>
                        <Row gap="xs">
                          <IconButton
                            icon="collapse"
                            label={`Move workflow ${index + 1} up`}
                            size="xs"
                            variant="ghost"
                            disabled={busy || index === 0}
                            onPress={() => moveWorkflow(index, -1)}
                          />
                          <IconButton
                            icon="expand"
                            label={`Move workflow ${index + 1} down`}
                            size="xs"
                            variant="ghost"
                            disabled={busy || index === workflows.length - 1}
                            onPress={() => moveWorkflow(index, 1)}
                          />
                          <IconButton
                            icon="delete"
                            label={`Remove workflow ${index + 1}`}
                            size="xs"
                            variant="ghost"
                            tone="danger"
                            disabled={busy}
                            onPress={() => removeWorkflow(index)}
                          />
                        </Row>
                      </Row>
                      <Input
                        label="Workflow name"
                        value={wf.name || ''}
                        disabled={busy}
                        onChange={(name) => updateWorkflow(index, { name })}
                      />
                      <Select
                        label="Trigger condition"
                        value={wf.on || 'activity'}
                        options={WORKFLOW_CONDITIONS}
                        disabled={busy}
                        onChange={(on) => updateWorkflow(index, { on: on as WorkflowCondition })}
                      />
                      <Textarea
                        label="Steps (one per line)"
                        rows={4}
                        value={Array.isArray(wf.steps) ? wf.steps.join('\n') : ''}
                        disabled={busy}
                        onChange={(text) =>
                          updateWorkflow(index, {
                            steps: text.split('\n')
                          })
                        }
                      />
                    </Stack>
                  </Box>
                ))}
              </Stack>
            )}
          </Stack>
        </Stack>
      )}
    </Stack>
  )
}
