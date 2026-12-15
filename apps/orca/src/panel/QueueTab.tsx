// Queue tab: shows pending/active/historical PR review items with filtering and session actions.
import {
  Badge,
  Box,
  Button,
  Card,
  EmptyState,
  Link,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Stack,
  Switch,
  Text
} from 'orca'
import '../protocol'
import type { OutriderSnapshot } from '../protocol'
import { selectVisibleQueue } from '../state'
import {
  activeTab,
  applySnapshot,
  parseQueueFilterValue,
  queueFilter,
  runAction,
  scanNow,
  showHistory,
  statusLabel,
  statusTone
} from './state'

async function startReview(itemId: string, retry = false): Promise<void> {
  await runAction(
    `start:${itemId}`,
    async () => {
      const snap = await plugin.request(
        'outrider.startReview',
        { itemId, retry },
        { timeoutMs: 120_000 }
      )
      applySnapshot(snap)
      return snap
    },
    () => 'Review session started in Orca.'
  )
}

async function openSession(workspaceId: string): Promise<void> {
  await runAction(`open:${workspaceId}`, async () => {
    await plugin.request('outrider.openSession', { workspaceId })
  })
}

async function dismissItem(itemId: string): Promise<void> {
  await runAction(`dismiss:${itemId}`, async () => {
    const snap = await plugin.request('outrider.dismissItem', { itemId })
    applySnapshot(snap)
    return snap
  })
}

async function clearPendingQueue(): Promise<void> {
  const filter = parseQueueFilterValue(read(queueFilter))
  await runAction(
    'clearPending',
    async () => {
      const res = await plugin.request('outrider.queue.clearPending', filter)
      applySnapshot(res.snapshot)
      return res
    },
    (res) => `Cleared ${res.cleared} pending item(s).`
  )
}

export function QueueTab({ snap, busy }: { snap: OutriderSnapshot; busy: string | null }) {
  const history = read(showHistory)
  const filterVal = read(queueFilter)
  const parsedFilter = parseQueueFilterValue(filterVal)
  const { visible, pendingCount } = selectVisibleQueue(snap.items, history, {
    ...parsedFilter,
    repoGroups: snap.config.repoGroups
  })

  const groupNames = Object.keys(snap.config.groups).sort()
  const filterOptions = [
    { value: '__all__', label: 'All repositories' },
    ...groupNames.map((g) => ({ value: `group:${g}`, label: `Group: ${g}` })),
    ...snap.config.repos.map((r) => ({ value: `repo:${r}`, label: r }))
  ]
  const effectiveFilter = filterOptions.some((o) => o.value === filterVal) ? filterVal : '__all__'

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" wrap>
        <Text size="xs" muted>
          {pendingCount} queued · {snap.activeSessions}/{snap.maxSessions} active
          {snap.lastScan ? (
            <>
              {' '}
              · last scan <RelativeTime at={snap.lastScan} />
            </>
          ) : null}
        </Text>
        <Switch label="History" checked={history} onChange={(v) => set(showHistory, v)} />
      </Row>

      <Row gap="xs" align="center" wrap>
        <Box grow>
          <Select
            label="Filter queue by repository or group"
            labelHidden
            value={effectiveFilter}
            options={filterOptions}
            onChange={(v) => set(queueFilter, v)}
          />
        </Box>
        {pendingCount > 0 ? (
          <Button
            size="xs"
            variant="outline"
            tone="warning"
            icon="delete"
            disabled={busy !== null}
            onPress={clearPendingQueue}
          >
            Clear pending
          </Button>
        ) : null}
      </Row>

      {snap.scanError ? (
        <Box border="danger" radius="sm" padding="sm">
          <Text size="xs" tone="danger">
            {snap.scanError}
          </Text>
        </Box>
      ) : null}

      {visible.length === 0 ? (
        <EmptyState
          icon="branch"
          title={snap.config.repos.length === 0 ? 'No repositories watched' : 'Queue is clear'}
          description={
            snap.config.repos.length === 0
              ? 'Add repositories in the Repos tab to start watching PRs.'
              : 'New PR mentions, review replies, and opt-in reactions will appear here.'
          }
        >
          {snap.config.repos.length === 0 ? (
            <Button size="sm" onPress={() => set(activeTab, 'repos')}>
              Configure Repos
            </Button>
          ) : (
            <Button
              size="sm"
              icon="refresh"
              disabled={snap.scanning || busy !== null}
              onPress={scanNow}
            >
              Scan Now
            </Button>
          )}
        </EmptyState>
      ) : (
        <Stack gap="xs">
          {visible.map((item) => {
            const st = item.session?.status
            const isActive = st === 'preparing' || st === 'running' || st === 'blocked'
            const canRetry = st === 'failed' || st === 'stopped' || st === 'completed'
            const createdMs = Date.parse(item.created)

            return (
              <Card key={item.id}>
                <Stack gap="xs">
                  <Row justify="between" align="center" gap="xs">
                    <Text size="xs" muted truncate>
                      {item.repo}#{item.pr}
                    </Text>
                    <Badge tone={statusTone(st)}>{statusLabel(item)}</Badge>
                  </Row>
                  <Text size="sm" weight="medium">
                    {item.title}
                  </Text>
                  <Row justify="between" align="center" gap="xs" wrap>
                    <Text size="xs" muted>
                      {item.trigger}
                      {Number.isFinite(createdMs) ? (
                        <>
                          {' '}
                          · <RelativeTime at={createdMs} />
                        </>
                      ) : null}
                    </Text>
                    <Link href={item.url}>GitHub</Link>
                  </Row>
                  {item.session?.error ? (
                    <Text size="xs" tone="danger">
                      {item.session.error}
                    </Text>
                  ) : null}
                  <Row gap="xs" wrap>
                    {item.session?.workspaceId ? (
                      <Button
                        size="xs"
                        variant="solid"
                        icon="open-external"
                        disabled={busy !== null}
                        onPress={() => openSession(item.session!.workspaceId!)}
                      >
                        Open
                      </Button>
                    ) : null}
                    {!isActive && !item.dismissed ? (
                      <Button
                        size="xs"
                        variant={item.session?.workspaceId ? 'outline' : 'solid'}
                        icon="play"
                        disabled={busy !== null}
                        onPress={() => startReview(item.id, canRetry)}
                      >
                        {canRetry ? 'Retry' : 'Start Review'}
                      </Button>
                    ) : null}
                    {!isActive && !item.dismissed ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        icon="close"
                        disabled={busy !== null}
                        onPress={() => dismissItem(item.id)}
                      >
                        Dismiss
                      </Button>
                    ) : null}
                  </Row>
                </Stack>
              </Card>
            )
          })}
        </Stack>
      )}
    </Stack>
  )
}
