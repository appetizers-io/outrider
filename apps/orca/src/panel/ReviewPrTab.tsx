// Review PR tab: paste a GitHub PR URL to capture and launch a review immediately.
import { Button, Card, Field, Input, plugin, read, Row, Select, set, Stack } from 'orca'
import '../protocol'
import type { OutriderSnapshot } from '../protocol'
import { AGENT_OPTIONS, applySnapshot, manualAgent, prUrlInput, runAction } from './state'

async function submitPrUrl(submitted?: string): Promise<void> {
  const url = (typeof submitted === 'string' ? submitted : read(prUrlInput)).trim()
  if (!url) return
  const selectedAgent = read(manualAgent)
  const agent = selectedAgent && selectedAgent !== '__default__' ? selectedAgent : undefined
  await runAction(
    'reviewUrl',
    async () => {
      const payload = agent ? { url, agent } : { url }
      const res = await plugin.request('outrider.reviewUrl', payload, { timeoutMs: 120_000 })
      applySnapshot(res.snapshot)
      set(prUrlInput, '')
      return res
    },
    (res) => `${res.repo}#${res.pr}: ${res.status}`
  )
}

export function ReviewPrTab({ snap, busy }: { snap: OutriderSnapshot; busy: string | null }) {
  const url = read(prUrlInput)
  const agent = read(manualAgent)

  return (
    <Stack gap="md">
      <Card
        title="Review a Pull Request"
        description="Paste a GitHub PR URL to capture its snapshot and launch an isolated Orca review worktree."
      >
        <Stack gap="sm">
          <Field label="GitHub PR URL">
            <Input
              key="pr-url-input"
              label="GitHub PR URL"
              labelHidden
              placeholder="https://github.com/owner/repo/pull/123"
              value={url}
              onChange={(v) => set(prUrlInput, v)}
              onSubmit={(v) => submitPrUrl(v)}
            />
          </Field>
          <Field label="Review Agent" description={`Settings default: ${snap.defaultAgent}`}>
            <Select
              label="Review Agent"
              labelHidden
              value={agent || '__default__'}
              options={AGENT_OPTIONS}
              onChange={(v) => set(manualAgent, v)}
            />
          </Field>
          <Row justify="end">
            <Button
              icon="play"
              disabled={!url.trim() || busy !== null}
              onPress={() => submitPrUrl()}
            >
              {busy === 'reviewUrl' ? 'Starting…' : 'Review PR'}
            </Button>
          </Row>
        </Stack>
      </Card>
    </Stack>
  )
}
