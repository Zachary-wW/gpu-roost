import { Badge, Button, Card, Code, Heading, Row, Stack, Switch, Text } from 'orca'
import type { Board, View } from './protocol'

type Props = {
  view: View
  data: Board | null
  busy: boolean
  live: boolean
  back: () => void
  toggle: (enabled: boolean) => void
  logs: (name: string, id: string) => void
}

export function FleetBoard({ view, data, busy, back, live, toggle, logs }: Props) {
  const snapshot = data?.snapshot || []
  const unique = new Set(snapshot.flatMap((row) => row.gpus.map((g) => g.uuid.toLowerCase()))).size
  const choice = data?.choice
  return (
    <Stack gap="md">
      <Row justify="between" wrap>
        <Button size="sm" icon="collapse" variant="ghost" onPress={back} disabled={busy}>
          全部机器
        </Button>
        <Switch label="自动更新" checked={live} onChange={toggle} />
      </Row>
      <Heading>{view === 'gpu' ? 'GPU 看板' : '跨会话任务'}</Heading>
      <Text muted size="xs">
        {(data ? '更新于 ' + data.updated.slice(11, 19) + ' UTC · ' : '') +
          (live ? '每轮结束 15 秒后更新' : '手动刷新')}
      </Text>
      {view === 'gpu' && data ? (
        <Stack gap="md">
          <Row wrap>
            <Badge>{unique + ' 张独立 GPU'}</Badge>
            <Text size="xs" muted>
              主机与容器按 UUID 去重
            </Text>
          </Row>
          {choice ? (
            <Card>
              <Stack gap="xs">
                <Text weight="semibold">{'推荐 ' + choice.name + ' · GPU ' + choice.gpus[0].index}</Text>
                <Text muted size="xs">
                  利用率 ≤ 10% 且未在本机预留，优先选择可用显存最多的卡。预留时会重新选卡。
                </Text>
                <Code>{'oremote reserve ' + choice.name + ' --minutes 30'}</Code>
              </Stack>
            </Card>
          ) : (
            <Text muted>没有符合条件的 GPU</Text>
          )}
          {snapshot.map((row) => (
            <Card key={row.name}>
              <Stack gap="sm">
                <Row justify="between" wrap>
                  <Text weight="semibold">{row.name}</Text>
                  <Badge tone={row.error ? 'warning' : 'neutral'}>
                    {row.error ? '不可用' : row.gpus.length + ' 张卡'}
                  </Badge>
                </Row>
                {row.error ? (
                  <Text muted size="xs">
                    {row.error.slice(-130)}
                  </Text>
                ) : null}
                {row.gpus.map((g) => (
                  <Stack key={g.uuid} gap="xs">
                    <Row justify="between" wrap>
                      <Text size="sm">{'#' + g.index + '  ' + g.model}</Text>
                      <Badge tone={g.reservedUntil ? 'warning' : g.util <= 10 ? 'success' : 'neutral'}>
                        {(g.reservedUntil ? '已预留 · ' : '') + g.util + '%'}
                      </Badge>
                    </Row>
                    <Text size="xs" muted>
                      {'可用显存 ' + (g.total - g.used) + ' / ' + g.total + ' MiB'}
                    </Text>
                  </Stack>
                ))}
              </Stack>
            </Card>
          ))}
        </Stack>
      ) : null}
      {view === 'tasks' ? (
        <Stack gap="md">
          <Text size="xs" muted>
            仅显示通过本工具启动的任务。时间取自远端，每个目标最多 50 条。
          </Text>
          {(data?.tasks || []).map((row) => (
            <Card key={row.name}>
              <Stack gap="sm">
                <Text weight="semibold">{row.name}</Text>
                {!row.jobs.length ? <Text muted>{row.error || '暂无任务'}</Text> : null}
                {row.jobs.map((job) => (
                  <Stack key={job.id} gap="xs">
                    <Row justify="between" wrap>
                      <Text>{job.label || job.id}</Text>
                      <Badge
                        tone={
                          job.status === 'exit=0'
                            ? 'success'
                            : job.status === 'running'
                              ? 'neutral'
                              : 'warning'
                        }
                      >
                        {job.status}
                      </Badge>
                    </Row>
                    <Text size="xs" muted>
                      {job.time + (job.label ? ' · ' + job.id : '')}
                    </Text>
                    <Button
                      size="sm"
                      disabled={busy}
                      variant="outline"
                      onPress={() => logs(row.name, job.id)}
                    >
                      查看日志
                    </Button>
                  </Stack>
                ))}
              </Stack>
            </Card>
          ))}
        </Stack>
      ) : null}
    </Stack>
  )
}
