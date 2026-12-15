// Doctor tab: environment diagnostics and recent activity log.
import {
  Badge,
  Box,
  Button,
  Card,
  Code,
  Heading,
  plugin,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Stack,
  Text
} from 'orca'
import '../protocol'
import type { OutriderSnapshot } from '../protocol'
import { doctor, runAction } from './state'

async function refreshDoctor(): Promise<void> {
  await runAction('doctor', async () => {
    const report = await plugin.request('outrider.doctor')
    set(doctor, report)
    return report
  })
}

export function DoctorTab({ snap, busy }: { snap: OutriderSnapshot; busy: string | null }) {
  const report = read(doctor)

  return (
    <Stack gap="md">
      <Card
        title="Environment Doctor"
        description="Verify outrider CLI, Git, GitHub CLI authentication, and config."
      >
        <Stack gap="sm">
          <Row justify="between" align="center">
            {report ? (
              <Badge tone={report.ready ? 'success' : 'warning'}>
                {report.ready ? 'Ready' : 'Action Needed'}
              </Badge>
            ) : (
              <Text size="xs" muted>
                Not checked yet
              </Text>
            )}
            <Button
              size="sm"
              variant="outline"
              icon="refresh"
              disabled={busy !== null}
              onPress={refreshDoctor}
            >
              {busy === 'doctor' ? 'Checking…' : 'Run Check'}
            </Button>
          </Row>

          {report ? (
            <Stack gap="xs">
              {report.checks.map((check) => (
                <Box key={check.name} border radius="sm" padding="xs">
                  <Stack gap="xs">
                    <Row justify="between" align="center">
                      <Text size="xs" weight="semibold">
                        {check.name}
                      </Text>
                      <Badge tone={check.ready ? 'success' : 'danger'}>
                        {check.ready ? 'OK' : 'Missing'}
                      </Badge>
                    </Row>
                    <Text size="xs" muted>
                      {check.detail}
                    </Text>
                    {check.help ? (
                      <Text size="xs" tone="warning">
                        {check.help}
                      </Text>
                    ) : null}
                  </Stack>
                </Box>
              ))}
              <Text size="xs" muted>
                State dir: <Code>{report.stateDir}</Code>
              </Text>
            </Stack>
          ) : null}
        </Stack>
      </Card>

      <Separator />

      <Stack gap="xs">
        <Heading level={3}>Activity Log</Heading>
        {snap.events.length === 0 ? (
          <Text size="xs" muted>
            No activity recorded yet.
          </Text>
        ) : (
          <Stack gap="xs">
            {snap.events.slice(0, 30).map((ev, idx) => (
              <Box key={`${ev.time}-${idx}`} border radius="sm" padding="xs">
                <Stack gap="xs">
                  <Row justify="between" align="center">
                    <Badge
                      tone={
                        ev.level === 'error'
                          ? 'danger'
                          : ev.level === 'warning'
                            ? 'warning'
                            : 'neutral'
                      }
                    >
                      {ev.level}
                    </Badge>
                    <Text size="xs" muted>
                      <RelativeTime at={ev.time} />
                    </Text>
                  </Row>
                  <Text size="xs">{ev.message}</Text>
                </Stack>
              </Box>
            ))}
          </Stack>
        )}
      </Stack>
    </Stack>
  )
}
