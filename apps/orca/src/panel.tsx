// Outrider native Orca sidebar panel (components UI).
import {
  Badge,
  Box,
  Heading,
  IconButton,
  plugin,
  read,
  Row,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import './protocol'
import {
  activeTab,
  applySnapshot,
  busyAction,
  feedback,
  refreshState,
  scanNow,
  snapshot,
  togglePolling
} from './panel/state'
import { DoctorTab } from './panel/DoctorTab'
import { QueueTab } from './panel/QueueTab'
import { ReposTab } from './panel/ReposTab'
import { ReviewPrTab } from './panel/ReviewPrTab'
import { SettingsTab } from './panel/SettingsTab'

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('outrider.state', (snap) => {
      applySnapshot(snap)
    })
  )
  void refreshState()
}

export default function Panel() {
  const snap = read(snapshot)
  const tab = read(activeTab)
  const busy = read(busyAction)
  const notice = read(feedback)

  if (!snap) {
    return (
      <Stack gap="md" align="center">
        <Spinner label="Loading Outrider…" />
        <Text size="xs" muted>
          Connecting to Outrider worker…
        </Text>
      </Stack>
    )
  }

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center">
          <Heading level={2}>Outrider</Heading>
          <Badge tone={snap.config.paused ? 'warning' : 'success'}>
            {snap.config.paused ? 'Paused' : 'Active'}
          </Badge>
        </Row>
        <Row gap="xs" align="center">
          <IconButton
            icon={snap.config.paused ? 'play' : 'pause'}
            label={snap.config.paused ? 'Resume polling' : 'Pause polling'}
            tooltip={snap.config.paused ? 'Resume polling' : 'Pause polling'}
            size="sm"
            variant="ghost"
            disabled={busy !== null}
            onPress={() => togglePolling(snap.config.paused)}
          />
          <IconButton
            icon="refresh"
            label="Scan now"
            tooltip="Scan GitHub now"
            size="sm"
            variant="outline"
            disabled={snap.scanning || busy !== null}
            onPress={scanNow}
          />
        </Row>
      </Row>

      {notice ? (
        <Box border={notice.tone === 'danger' ? 'danger' : 'accent'} radius="sm" padding="xs">
          <Row justify="between" align="center" gap="xs">
            <Text size="xs" tone={notice.tone === 'danger' ? 'danger' : 'neutral'}>
              {notice.message}
            </Text>
            <IconButton
              icon="close"
              label="Dismiss notice"
              size="xs"
              variant="ghost"
              onPress={() => set(feedback, null)}
            />
          </Row>
        </Box>
      ) : null}

      <Tabs label="Outrider views" value={tab} onChange={(v) => set(activeTab, v)}>
        <Tab value="queue" label="Queue" icon="branch">
          <QueueTab snap={snap} busy={busy} />
        </Tab>
        <Tab value="review" label="Review PR" icon="play">
          <ReviewPrTab snap={snap} busy={busy} />
        </Tab>
        <Tab value="repos" label="Repos" icon="folder">
          <ReposTab snap={snap} busy={busy} />
        </Tab>
        <Tab value="settings" label="Settings" icon="settings">
          <SettingsTab snap={snap} busy={busy} />
        </Tab>
        <Tab value="doctor" label="Doctor" icon="activity">
          <DoctorTab snap={snap} busy={busy} />
        </Tab>
      </Tabs>
    </Stack>
  )
}
