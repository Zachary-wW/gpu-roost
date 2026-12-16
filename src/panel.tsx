import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  CodeView,
  EmptyState,
  Heading,
  IconButton,
  Input,
  plugin,
  read,
  Row,
  Select,
  Separator,
  Spinner,
  Stack,
  Switch,
  Text,
  set,
  update,
} from 'orca'
import { sample } from './sample'
import { FleetBoard } from './board'
import type { PanelContext } from 'orca'
import type { Access, Board, View, Inventory, Machine, Target, Answer, Op } from './protocol'

const board = atom<View | null>(null)
const boardData = atom<Board | null>(null)
const live = atom(false)
const grantPending = atom<Access | null>(null)
let context: PanelContext
let generation = 0

function watch(enabled: boolean) {
  set(live, enabled)
  const version = ++generation
  if (!enabled) return
  void (async () => {
    while (version === generation && !context.signal.aborted) {
      await plugin.request('fleet.tick')
      if (version !== generation || context.signal.aborted) return
      if (read(context.visible) && !read(busy)) await refresh()
    }
  })().catch(() => {
    if (version === generation && !context.signal.aborted) {
      set(live, false)
      set(error, '自动刷新中断，请手动刷新')
    }
  })
}

function openBoard(view: View) {
  reset()
  set(board, view)
  return refresh()
}
const data = atom<Inventory>({ rows: [], aliases: [] })
const busy = atom('')
const message = atom('')
const error = atom('')
const query = atom('')
const preview = atom(false)
const filter = atom('all')
function showPreview(enabled: boolean) {
  reset()
  set(query, '')
  set(filter, 'all')
  set(preview, enabled)
}
const podFilter = atom('')
const page = atom(0)
const contextsList = atom<string[]>([])
const labelFor = (t: Target) =>
  t.kind === 'pod' ? 'Pod' : t.kind === 'cluster' ? 'Kubernetes 集群' : t.parent ? 'Docker 容器' : '主机'

const selected = atom('')
const draft = atom<Target | null>(null)
const original = atom('')
const result = atom<Answer & { op?: Op }>({})
const confirm = atom<'remove' | 'disconnect' | ''>('')
const allHosts = () => read(data).rows.filter((t) => !t.parent)

function reset(name = '') {
  watch(false)
  set(board, null)
  set(boardData, null)
  set(grantPending, null)
  set(selected, name)
  set(podFilter, '')
  set(page, 0)
  set(contextsList, [])
  set(draft, null)
  set(confirm, '')
  set(result, {})
  set(error, '')
  set(message, '')
}
async function run(label: string, fn: () => Promise<void>) {
  if (read(busy)) return
  set(busy, label)
  set(error, '')
  set(message, '')
  try {
    await fn()
  } catch (e) {
    set(error, e instanceof Error ? e.message : String(e))
  } finally {
    set(busy, '')
  }
}
async function load() {
  set(grantPending, null)
  const inventory = await plugin.request('fleet.list')
  set(data, inventory)
  if (read(selected) && !inventory.rows.some((t) => t.name === read(selected))) reset()
}
function refresh() {
  const view = read(board)
  if (view)
    return run('更新看板', async () => {
      const result = await plugin.request('fleet.dashboard', { view }, { timeoutMs: 90000 })
      set(boardData, result)
    })
  return run('检查 SSH 主连接', async () => {
    set(result, {})
    await load()
  })
}
export function setup(ctx: PanelContext) {
  context = ctx
  void refresh()
}
function edit(item: Target, old = '') {
  reset(old || item.parent)
  set(original, old)
  set(draft, item)
}
function patch(change: Partial<Target>) {
  update(draft, (t) => (t ? { ...t, ...change } : null))
}
function save() {
  const t = read(draft)
  if (!t) return
  return run('保存中', async () => {
    const reply = await plugin.request('fleet.save', { old: read(original), item: t })
    reset(t.name)
    set(query, '')
    set(filter, 'all')
    set(message, reply.message || '')
    await load()
  })
}
function action(t: Machine, op: Op | 'remove', id?: string) {
  return run(op === 'shell' ? '打开终端' : '正在处理', async () => {
    set(confirm, '')
    set(result, {})
    if (op === 'remove') {
      const answer = await plugin.request('fleet.remove', { name: t.name })
      reset()
      set(message, answer.message || '')
    } else {
      const answer = await plugin.request('fleet.action', { name: t.name, op, ...(id ? { id } : {}) })
      set(result, { op, ...answer })
      set(message, answer.message || '')
    }
    await load()
  })
}
function ClusterFields({ item }: { item: Target }) {
  const choices = read(contextsList)
  async function discover() {
    if (!item.parent || !item.kubeconfig) return
    const name = item.parent,
      id = item.kubeconfig
    await run('读取远端上下文', async () => {
      const r = await plugin.request('fleet.action', { name, op: 'contexts', id })
      const items = r.output?.split('\n').filter(Boolean) || []
      if (!items.length) throw Error('未找到上下文')
      set(contextsList, items)
      if (items.length === 1) patch({ context: items[0] })
    })
  }
  return (
    <Stack>
      <Select
        label="开发机"
        value={item.parent}
        options={allHosts().map((h) => ({ label: h.name, value: h.name }))}
        onChange={(parent) => {
          patch({ parent, context: '' })
          set(contextsList, [])
        }}
      />
      <Input
        label="远端 kubeconfig 绝对路径"
        value={item.kubeconfig || ''}
        placeholder="/home/user/.kube/config"
        onChange={(kubeconfig) => {
          patch({ kubeconfig })
          set(contextsList, [])
        }}
      />
      <Button size="sm" variant="outline" disabled={!!read(busy) || !item.kubeconfig} onPress={discover}>
        读取上下文
      </Button>
      {choices.length ? (
        <Select
          label="上下文"
          value={item.context || ''}
          options={choices.map((value) => ({ value, label: value }))}
          onChange={(context) => patch({ context })}
        />
      ) : (
        <Input label="上下文" value={item.context || ''} onChange={(context) => patch({ context })} />
      )}
      <Input
        label="命名空间"
        value={item.namespace || ''}
        onChange={(namespace) => patch({ namespace })}
      />
      <Text muted size="xs">
        仅使用可信配置。kubectl 在开发机上运行，凭据留在远端。
      </Text>
    </Stack>
  )
}
function Form({ item }: { item: Target }) {
  const old = read(original)
  const isBox = !!item.parent
  const disabled = !!read(busy)
  const title = (old ? '编辑' : '添加') + labelFor(item)
  const aliases = read(data).aliases
  return (
    <Stack gap="md">
      <Heading>{title}</Heading>
      {old ? (
        <Text muted size="xs">
          修改名称、路径或连接信息会改变任务分组，并使原有绑定与授权失效。远端任务继续运行。
        </Text>
      ) : null}
      {!isBox && aliases.length > 0 && !old ? (
        <Select
          label="从 SSH 配置选择"
          placeholder="选择 Host 或手动填写"
          options={aliases.map((s) => ({ value: s, label: s }))}
          onChange={(s) =>
            patch({
              target: s,
              name: item.name || s.split('.')[0].slice(0, 63),
              port: '',
              detachProxy: false,
            })
          }
        />
      ) : null}
      <Input
        label="名称"
        value={item.name}
        placeholder={
          item.kind === 'cluster' ? '如 training' : isBox ? '容器别名，如 gpu-dev' : '如 gpu-01'
        }
        onChange={(name) => patch({ name })}
        maxLength={63}
      />
      {item.kind === 'cluster' ? (
        <ClusterFields item={item} />
      ) : item.kind === 'pod' ? (
        <Stack>
          <Text>{item.parent + ' / ' + item.pod + ' / ' + item.container}</Text>
          <Text muted size="xs">
            {'UID ' + item.uid}
          </Text>
          <Text muted size="xs">
            仅收藏此实例。重建后请重新选择。
          </Text>
        </Stack>
      ) : isBox ? (
        <Stack>
          <Select
            label="宿主机"
            value={item.parent}
            options={allHosts().map((t) => ({ label: t.name, value: t.name }))}
            onChange={(parent) => patch({ parent })}
          />
          <Input
            label="Docker 容器名或 ID"
            value={item.container || ''}
            onChange={(container) => patch({ container })}
          />
        </Stack>
      ) : (
        <Stack>
          <Input
            label="SSH 地址"
            value={item.target || ''}
            placeholder="user@host 或 SSH 别名"
            onChange={(target) => patch({ target })}
          />
          <Input
            label="端口（可选）"
            value={item.port || ''}
            placeholder="沿用 SSH 配置"
            onChange={(port) => patch({ port })}
          />
          <Switch
            label="让代理进程独立于终端运行"
            checked={!!item.detachProxy}
            onChange={(detachProxy) => patch({ detachProxy })}
          />
          <Text muted size="xs">
            沿用 SSH 配置。仅在关闭终端导致 ProxyCommand 断开时开启。需要终端输入密码时请关闭。
          </Text>
        </Stack>
      )}
      {item.kind !== 'cluster' ? (
        <Input
          label="默认工作目录（可选）"
          placeholder="/path/to/project"
          value={item.cwd || ''}
          onChange={(cwd) => patch({ cwd })}
        />
      ) : null}
      <Row>
        <Button
          icon="check"
          disabled={
            disabled ||
            !item.name ||
            !(item.kind === 'cluster'
              ? item.namespace && item.context && item.kubeconfig
              : isBox
                ? item.container
                : item.target)
          }
          onPress={save}
        >
          保存
        </Button>
        <Button variant="ghost" disabled={disabled} onPress={() => reset(read(selected))}>
          取消
        </Button>
      </Row>
    </Stack>
  )
}
function ClusterActions({ item: t }: { item: Machine }) {
  const res = read(result),
    disabled = !!read(busy)
  const saved = read(data).rows.filter((p) => p.parent === t.name)
  const search = read(podFilter).trim().toLowerCase()
  const rows = (res.pods || []).filter((p) =>
    [p.pod, p.container, p.phase].some((s) => s.toLowerCase().includes(search)),
  )
  const start = read(page) * 10
  return (
    <Stack gap="md">
      <Text size="xs" muted>
        {'开发机 ' + t.parent}
      </Text>
      <CodeView
        wrap
        code={'Context  ' + t.context + '\nNamespace  ' + t.namespace + '\n' + t.kubeconfig}
      />
      <Row wrap gap="xs">
        <Button
          size="sm"
          disabled={disabled || !t.active}
          onPress={() => {
            set(page, 0)
            return action(t, 'pods')
          }}
          icon="layers"
        >
          发现 Pod
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || !t.active}
          onPress={() => action(t, 'workloads')}
        >
          工作负载
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={disabled || !t.active}
          onPress={() => action(t, 'templates')}
        >
          YAML 文件
        </Button>
      </Row>
      {!t.active ? (
        <Button disabled={disabled} onPress={() => action({ ...t, name: t.parent! }, 'shell')}>
          登录开发机
        </Button>
      ) : null}
      {saved.length ? (
        <Stack gap="xs">
          <Text weight="medium">我的 Pod</Text>
          {saved.map((p) => (
            <Button
              key={p.name}
              icon="star"
              variant="ghost"
              disabled={disabled}
              onPress={() => reset(p.name)}
            >
              {p.name}
            </Button>
          ))}
        </Stack>
      ) : null}
      {res.pods ? (
        <Stack gap="sm">
          <Input
            label="搜索 Pod"
            labelHidden
            type="search"
            placeholder="名称、容器或状态"
            value={read(podFilter)}
            onChange={(s) => {
              set(podFilter, s)
              set(page, 0)
            }}
          />
          <Row justify="between" wrap>
            <Text size="xs" muted>
              {rows.length
                ? String(start + 1) +
                  ' 到 ' +
                  Math.min(rows.length, start + 10) +
                  '，共 ' +
                  rows.length +
                  ' 个容器'
                : '无匹配容器'}
            </Text>
            <Row gap="xs">
              <Button
                disabled={start === 0}
                variant="ghost"
                size="sm"
                onPress={() => update(page, (n) => n - 1)}
              >
                上一页
              </Button>
              <Button
                disabled={start + 10 >= rows.length}
                variant="ghost"
                size="sm"
                onPress={() => update(page, (n) => n + 1)}
              >
                下一页
              </Button>
            </Row>
          </Row>
          {rows.slice(start, start + 10).map((p) => {
            const known = saved.find((x) => x.uid === p.uid && x.container === p.container)
            return (
              <Card key={p.uid + p.container}>
                <Stack gap="xs">
                  <Text weight="medium">{p.pod}</Text>
                  <Row justify="between" wrap gap="xs">
                    <Badge
                      tone={
                        p.phase === 'Running' ? 'success' : p.phase === 'Pending' ? 'warning' : 'neutral'
                      }
                    >
                      {p.phase}
                    </Badge>
                    <Text size="xs" muted>
                      {p.container}
                    </Text>
                    <Button
                      variant="ghost"
                      size="sm"
                      icon="star"
                      disabled={disabled}
                      onPress={() =>
                        known ? reset(known.name) : edit({ ...p, name: '', parent: t.name })
                      }
                    >
                      {known ? '查看' : '收藏'}
                    </Button>
                  </Row>
                </Stack>
              </Card>
            )
          })}
        </Stack>
      ) : null}
      {res.output !== undefined ? <CodeView code={res.output || '无记录'} wrap /> : null}
      <CodeView code={'oremote pods ' + t.name} wrap />
    </Stack>
  )
}
function Permissions({ item: t }: { item: Machine }) {
  const access = t.grant?.access || 'off'
  const pending = read(grantPending)
  const save = (next: Access) =>
    run('更新权限', async () => {
      if (!t.key) throw Error('请刷新目标')
      await plugin.request('fleet.access', { name: t.name, key: t.key, access: next })
      set(grantPending, null)
      await load()
    })
  return (
    <Card>
      <Stack gap="sm">
        <Row justify="between" wrap>
          <Text weight="medium">Agent 访问</Text>
          <Badge tone={access === 'execute' ? 'warning' : 'neutral'}>
            {access === 'execute' ? '可执行' : access === 'read' ? '只读' : '关闭'}
          </Badge>
        </Row>
        <Text size="xs" muted>
          适用于所有本机 MCP 客户端和 oremote agent。拥有本机 Shell 权限的程序仍可独立使用 SSH。
        </Text>
        {pending ? (
          <Callout
            tone="warning"
            title={pending === 'execute' ? '允许任意远程命令？' : '允许读取任务日志？'}
          >
            <Text>
              {pending === 'execute'
                ? '允许读取日志，并以目标账户运行任意程序。仅授权可信客户端。'
                : '允许读取 GPU、任务状态和任务日志。日志可能包含敏感信息。'}
            </Text>
            <Row wrap>
              <Button disabled={!!read(busy)} tone="danger" onPress={() => save(pending)}>
                {pending === 'execute' ? '确认授权执行' : '确认授权只读'}
              </Button>
              <Button variant="ghost" onPress={() => set(grantPending, null)}>
                取消
              </Button>
            </Row>
          </Callout>
        ) : (
          <Row gap="xs" wrap>
            {access !== 'off' ? (
              <Button disabled={!!read(busy)} size="sm" variant="outline" onPress={() => save('off')}>
                撤销授权
              </Button>
            ) : null}
            {access !== 'read' ? (
              <Button
                disabled={!!read(busy)}
                size="sm"
                variant="outline"
                onPress={() => set(grantPending, 'read')}
              >
                设为只读
              </Button>
            ) : null}
            {access !== 'execute' ? (
              <Button
                disabled={!!read(busy)}
                size="sm"
                variant="ghost"
                onPress={() => set(grantPending, 'execute')}
              >
                允许执行
              </Button>
            ) : null}
          </Row>
        )}
      </Stack>
    </Card>
  )
}
function Details({ item: t }: { item: Machine }) {
  const disabled = !!read(busy)
  const pending = read(confirm)
  const res = read(result)
  const containers = res.containers
  const box = !!t.parent
  const hosted = read(data).rows.filter((r) => r.parent === t.name)
  return (
    <Stack gap="md">
      <Row justify="between" wrap>
        <Button icon="collapse" size="sm" variant="ghost" disabled={disabled} onPress={() => reset()}>
          全部机器
        </Button>
        <Button
          size="sm"
          icon="edit"
          variant="ghost"
          disabled={disabled}
          onPress={() => edit(t, t.name)}
        >
          编辑
        </Button>
      </Row>
      <Row justify="between" wrap>
        <Heading>{t.name}</Heading>
        <Badge tone={t.active ? 'success' : 'neutral'}>{t.active ? 'SSH 已连接' : '未连接'}</Badge>
      </Row>
      {t.kind === 'cluster' ? (
        <ClusterActions item={t} />
      ) : (
        <Stack gap="md">
          {t.kind === 'pod' ? (
            <Stack gap="xs">
              <Button
                size="sm"
                variant="ghost"
                icon="layers"
                disabled={disabled}
                onPress={() => reset(t.parent)}
              >
                {'返回集群 ' + t.parent}
              </Button>
              <Text weight="medium">{t.pod}</Text>
              <Text muted size="xs">
                {'UID ' + t.uid}
              </Text>
            </Stack>
          ) : null}
          <Text muted>
            {box ? t.parent + ' / ' + t.container : t.target + (t.port ? ':' + t.port : '')}
          </Text>
          {t.cwd ? <Code>{t.cwd}</Code> : null}
          {t.issue ? <Callout tone="warning">{t.issue}</Callout> : null}
          <Row wrap gap="xs">
            <Button icon="terminal" disabled={disabled} onPress={() => action(t, 'shell')}>
              {t.active ? '打开终端' : '登录并打开终端'}
            </Button>
            <Button
              icon="activity"
              variant="outline"
              disabled={disabled || !t.active}
              onPress={() => action(t, 'check')}
            >
              验证
            </Button>
          </Row>
          <Text muted size="xs">
            {box
              ? '状态取自宿主机。点验证可确认容器、用户和目录。'
              : t.shared
                ? '使用系统共享连接，关闭终端不会切断其他会话。'
                : '通过本机 OpenSSH 登录，支持终端交互认证。'}
          </Text>
          <Permissions item={t} />
          <Separator />
          <Row wrap gap="xs">
            {!box ? (
              <Button
                size="sm"
                icon="layers"
                variant="outline"
                disabled={disabled}
                onPress={() => edit({ kind: 'cluster', name: '', parent: t.name, namespace: 'default' })}
              >
                添加集群
              </Button>
            ) : null}
            {t.kind === 'pod' ? (
              <Button
                size="sm"
                icon="file-text"
                variant="outline"
                disabled={disabled || !t.active}
                onPress={() => action(t, 'pod-logs')}
              >
                Pod 日志
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              disabled={disabled || !t.active}
              onPress={() => action(t, 'gpu')}
            >
              GPU
            </Button>
            {!box ? (
              <Button
                size="sm"
                icon="blocks"
                variant="outline"
                disabled={disabled || !t.active}
                onPress={() => action(t, 'containers')}
              >
                发现容器
              </Button>
            ) : null}
            {!box ? (
              <Button
                size="sm"
                icon="add"
                variant="ghost"
                disabled={disabled}
                onPress={() => edit({ name: '', parent: t.name })}
              >
                添加容器
              </Button>
            ) : null}
            <Button
              size="sm"
              icon="activity"
              variant="outline"
              disabled={disabled || !t.active}
              onPress={() => action(t, 'jobs')}
            >
              后台任务
            </Button>
          </Row>
          {containers ? (
            <Stack>
              <Text weight="semibold">{'运行中 · ' + containers.length}</Text>
              {containers.map((c) => {
                const saved = hosted.find((row) => row.kind !== 'cluster' && row.container === c)
                return (
                  <Row key={c} justify="between" wrap>
                    <Text>{c}</Text>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={disabled}
                      onPress={() =>
                        saved ? reset(saved.name) : edit({ name: '', parent: t.name, container: c })
                      }
                    >
                      {saved ? '查看' : '添加'}
                    </Button>
                  </Row>
                )
              })}
            </Stack>
          ) : null}
          {res.op === 'jobs' ? (
            <Stack>
              <Text weight="semibold">此目标上由 oremote 启动的任务</Text>
              {!res.output ? (
                <Text muted>还没有任务</Text>
              ) : (
                res.output.split('\n').map((row) => {
                  const id = row.match(/j-[0-9a-f]{8}-[0-9a-f]{3}/)?.[0]
                  return (
                    <Stack key={row} gap="xs">
                      <Text size="xs">{row}</Text>
                      {id ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={disabled}
                          onPress={() => action(t, 'logs', id)}
                        >
                          查看日志
                        </Button>
                      ) : null}
                    </Stack>
                  )
                })
              )}
            </Stack>
          ) : res.output !== undefined ? (
            <CodeView
              label={
                res.op === 'pod-logs'
                  ? 'Pod 日志'
                  : res.op === 'gpu'
                    ? 'GPU'
                    : res.op === 'logs'
                      ? '任务日志'
                      : '主机、用户和工作目录'
              }
              code={res.output || '暂无输出'}
              wrap
            />
          ) : null}
          <Text size="xs" muted>
            本机命令
          </Text>
          <CodeView wrap code={'oremote exec ' + t.name + ' -- pwd'} />
        </Stack>
      )}
      <Separator />
      {pending ? (
        <Callout
          tone="warning"
          title={pending === 'remove' ? '从清单移除 ' + t.name + '？' : '关闭这台主机的专用连接？'}
        >
          <Text>
            {pending === 'remove'
              ? '只移除本地记录，保留远端文件和 SSH 配置。'
              : '这会断开该连接上的所有交互终端，包括其容器终端。'}
          </Text>
          <Row>
            <Button tone="danger" disabled={disabled} onPress={() => action(t, pending)}>
              确认
            </Button>
            <Button variant="ghost" disabled={disabled} onPress={() => set(confirm, '')}>
              取消
            </Button>
          </Row>
        </Callout>
      ) : (
        <Row wrap>
          {!t.shared && !box && t.active ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled}
              onPress={() => set(confirm, 'disconnect')}
            >
              断开专用连接
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            tone="danger"
            disabled={disabled}
            onPress={() => set(confirm, 'remove')}
          >
            移出清单
          </Button>
        </Row>
      )}
    </Stack>
  )
}
function Overview() {
  const demo = read(preview)
  const { rows } = demo ? sample : read(data)
  const hosts = rows.filter((t) => !t.parent)
  const connected = hosts.filter((h) => h.active).length
  const mode = read(filter)
  const q = read(query).trim().toLowerCase()
  const matches = (t: Machine) =>
    [t.name, t.target, t.container, t.parent, t.pod, t.namespace].some((x) =>
      x?.toLowerCase().includes(q),
    ) ||
    (t.kind === 'cluster' &&
      rows.some(
        (p) =>
          p.parent === t.name && [p.name, p.pod, p.container].some((x) => x?.toLowerCase().includes(q)),
      ))
  const visible = hosts.filter(
    (h) =>
      (mode === 'all' || (mode === 'online' ? h.active : !h.active)) &&
      (matches(h) || rows.some((t) => t.parent === h.name && matches(t))),
  )
  const disabled = !!read(busy) || demo
  if (!hosts.length)
    return read(busy) || read(error) ? null : (
      <Stack gap="md">
        <Heading>连接第一台开发机</Heading>
        <Text muted>从本机 SSH 配置选取主机，或填写 user@host。保存清单后，点击登录才会发起连接。</Text>
        <Button icon="add" onPress={() => edit({ name: '' })}>
          添加主机
        </Button>
        <Card title="登录后可以做什么">
          <Stack gap="sm">
            <Text weight="medium">Docker 容器</Text>
            <Text muted size="sm">
              在主机详情里发现运行中的容器，收藏常用工作目录。
            </Text>
            <Separator />
            <Text weight="medium">Kubernetes Pod</Text>
            <Text muted size="sm">
              填入开发机上的 kubeconfig 路径，选择命名空间和容器。凭据留在开发机上。
            </Text>
          </Stack>
        </Card>
        <Button variant="outline" onPress={() => showPreview(true)}>
          查看示例清单
        </Button>
      </Stack>
    )
  return (
    <Stack gap="md">
      <Row justify="between" wrap>
        <Heading>{demo ? '示例清单' : '机器清单'}</Heading>
        {demo ? (
          <Button size="sm" variant="outline" onPress={() => showPreview(false)}>
            退出示例
          </Button>
        ) : (
          <Button icon="add" size="sm" disabled={disabled} onPress={() => edit({ name: '' })}>
            添加主机
          </Button>
        )}
      </Row>
      {demo ? (
        <Text muted size="xs">
          仅显示虚构数据。连接与编辑操作已停用。
        </Text>
      ) : null}
      <Row gap="sm" wrap>
        <Badge tone={connected ? 'success' : 'neutral'}>
          {connected + ' / ' + hosts.length + ' SSH 已连接'}
        </Badge>
        <Text muted size="xs">
          {rows.filter((t) => t.parent && t.kind !== 'pod' && t.kind !== 'cluster').length +
            ' Docker · ' +
            rows.filter((t) => t.kind === 'cluster').length +
            ' 集群 · 收藏 ' +
            rows.filter((t) => t.kind === 'pod').length +
            ' 个 Pod 容器'}
        </Text>
      </Row>
      {demo ? null : (
        <Stack gap="sm">
          <Row gap="sm" wrap>
            <Button
              icon="activity"
              size="sm"
              disabled={disabled}
              variant="outline"
              onPress={() => openBoard('gpu')}
            >
              GPU 看板
            </Button>
            <Button
              icon="layers"
              size="sm"
              disabled={disabled}
              variant="outline"
              onPress={() => openBoard('tasks')}
            >
              跨会话任务
            </Button>
          </Row>
          <Input
            type="search"
            labelHidden
            label="搜索"
            placeholder="搜索主机、容器、集群或 Pod"
            value={read(query)}
            onChange={(s) => set(query, s)}
          />
          <Row gap="xs" wrap>
            {[
              ['all', '全部'],
              ['online', '已连接'],
              ['offline', '未连接'],
            ].map(([value, label]) => (
              <Button
                key={value}
                size="sm"
                variant={mode === value ? 'outline' : 'ghost'}
                onPress={() => set(filter, value)}
              >
                {label +
                  ' ' +
                  (value === 'all'
                    ? hosts.length
                    : value === 'online'
                      ? connected
                      : hosts.length - connected)}
              </Button>
            ))}
          </Row>
        </Stack>
      )}
      {visible.map((h) => (
        <Card key={h.name}>
          <Stack gap="sm">
            <Row justify="between" wrap>
              <Button variant="ghost" icon="cloud" disabled={disabled} onPress={() => reset(h.name)}>
                {h.name}
              </Button>
              <Badge tone={h.issue ? 'warning' : h.active ? 'success' : 'neutral'}>
                {h.issue ? '配置异常' : h.active ? '已连接' : '未连接'}
              </Badge>
            </Row>
            <Text size="xs" muted>
              {h.target + (h.port ? ':' + h.port : '')}
            </Text>
            <Row wrap gap="xs">
              <Button
                icon="terminal"
                size="sm"
                variant={h.active ? 'outline' : 'solid'}
                disabled={disabled}
                onPress={() => action(h, 'shell')}
              >
                {h.active ? '终端' : '登录'}
              </Button>
              <Button size="sm" variant="ghost" disabled={disabled} onPress={() => reset(h.name)}>
                管理
              </Button>
            </Row>
            {rows
              .filter((t) => t.parent === h.name && (matches(h) || matches(t)))
              .map((t) => (
                <Stack key={t.name} gap="xs">
                  <Row justify="between" wrap>
                    <Button
                      variant="ghost"
                      icon={t.kind === 'cluster' ? 'layers' : 'blocks'}
                      size="sm"
                      disabled={disabled}
                      onPress={() => reset(t.name)}
                    >
                      {t.name}
                    </Button>
                    {t.kind === 'cluster' ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={disabled}
                        onPress={() => {
                          reset(t.name)
                          if (t.active) return action(t, 'pods')
                        }}
                      >
                        Pod 列表
                      </Button>
                    ) : (
                      <IconButton
                        icon="terminal"
                        label={'进入 ' + t.name}
                        disabled={disabled}
                        onPress={() => action(t, 'shell')}
                      />
                    )}
                  </Row>
                  {t.kind === 'cluster'
                    ? rows
                        .filter(
                          (p) =>
                            p.parent === t.name &&
                            (matches(h) || matches(p) || t.name.toLowerCase().includes(q)),
                        )
                        .map((p) => (
                          <Row key={p.name} justify="between" wrap>
                            <Button
                              icon="star"
                              variant="ghost"
                              size="sm"
                              disabled={disabled}
                              onPress={() => reset(p.name)}
                            >
                              {p.name}
                            </Button>
                            <IconButton
                              icon="terminal"
                              label={'进入 ' + p.name}
                              disabled={disabled}
                              onPress={() => action(p, 'shell')}
                            />
                          </Row>
                        ))
                    : null}
                </Stack>
              ))}
          </Stack>
        </Card>
      ))}
      {!visible.length && !disabled ? (
        <Stack>
          <EmptyState icon="cloud" title="没有匹配的主机" description="试试其他名称、地址或连接状态。" />
          <Button
            variant="outline"
            onPress={() => {
              set(filter, 'all')
              set(query, '')
            }}
          >
            清除筛选
          </Button>
        </Stack>
      ) : null}
      {!demo ? (
        <Stack gap="xs">
          <Text muted size="xs">
            连接状态只反映 SSH 主连接。打开详情可验证目标、查看任务或管理收藏。
          </Text>
          <Button size="sm" variant="ghost" disabled={disabled} onPress={() => showPreview(true)}>
            查看示例清单
          </Button>
        </Stack>
      ) : null}
    </Stack>
  )
}
export default function Panel() {
  const item = read(draft),
    active = read(data).rows.find((t) => t.name === read(selected))
  return (
    <Stack gap="md">
      {!item ? (
        <Row justify="between">
          <Text muted size="xs" weight="medium">
            SSH · DOCKER · KUBERNETES
          </Text>
          {read(preview) ? (
            <Badge>示例模式</Badge>
          ) : (
            <IconButton label="刷新" icon="refresh" disabled={!!read(busy)} onPress={refresh} />
          )}
        </Row>
      ) : null}
      {read(busy) ? <Spinner label={read(busy)} /> : null}
      {!read(preview) && read(error) ? <Callout tone="danger">{read(error)}</Callout> : null}
      {!read(preview) && read(message) ? <Callout tone="success">{read(message)}</Callout> : null}
      {read(board) ? (
        <FleetBoard
          view={read(board)!}
          data={read(boardData)}
          live={read(live)}
          busy={!!read(busy)}
          toggle={watch}
          back={() => reset()}
          logs={(name, id) => {
            const target = read(data).rows.find((t) => t.name === name)
            if (!target) {
              set(error, '目标清单已变更，请返回刷新')
              return
            }
            reset(name)
            return action(target, 'logs', id)
          }}
        />
      ) : item ? (
        <Form item={item} />
      ) : active ? (
        <Details item={active} />
      ) : (
        <Overview />
      )}
    </Stack>
  )
}
