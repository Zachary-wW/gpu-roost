import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { Machine, Target, Op } from './protocol'

async function fixture(empty = false) {
  const rows: Machine[] = [
    { name: 'a', key: 'test-key', target: 'root@a', active: true, shared: true },
    { name: 'b', target: 'b', active: false },
  ]
  if (empty) rows.length = 0
  const actions: string[] = []
  const host = mockHost({
    requests: {
      'fleet.dashboard': ({ view }: { view: string }) => {
        actions.push('board ' + view)
        const updated = '2026-01-01T10:00:00Z'
        const gpu = { index: 0, uuid: 'GPU-abcd', model: 'Lab GPU', total: 8192, used: 1024, util: 8 }
        return view === 'gpu'
          ? {
              updated,
              snapshot: [
                { name: 'a', gpus: [gpu] },
                { name: 'b', gpus: [gpu] },
              ],
              choice: { name: 'a', gpus: [gpu] },
            }
          : {
              updated,
              tasks: [
                {
                  name: 'a',
                  jobs: [{ time: '12:00', id: 'j-01234567-89a', label: 'compile', status: 'running' }],
                },
              ],
            }
      },
      'fleet.access': ({ name, access, key }: { name: string; access: string; key: string }) => {
        actions.push([name, access, key].join(' '))
        return { message: 'ok' }
      },
      'fleet.list': () => ({ rows, aliases: ['b', 'c'] }),
      'fleet.action': ({ op, name }: { op: Op; name: string }) => {
        actions.push(name + ' ' + op)
        if (op === 'contexts') return { output: 'training' }
        if (op === 'pods')
          return {
            pods: [
              {
                kind: 'pod' as const,
                pod: 'test-0',
                uid: 'uid-1',
                phase: 'Running',
                container: 'worker',
              },
            ],
          }
        if (op === 'containers') return { containers: ['dev'] }
        if (op === 'check') return { output: 'a\nroot\n/app' }
        if (op === 'jobs') return { output: '2026-12-16 11:45 j-01234567-89a exit=0' }
        if (op === 'logs') return { output: 'done' }
        return { message: 'ok' }
      },
      'fleet.remove': ({ name }: { name: string }) => {
        rows.splice(
          rows.findIndex((t) => t.name === name),
          1,
        )
        return {}
      },
      'fleet.save': ({ item, old }: { item: Target; old: string }) => {
        if (old)
          rows.splice(
            rows.findIndex((t) => t.name === old),
            1,
          )
        rows.push({ ...item, active: true })
        return {}
      },
    },
  })
  const view = await mount(panel, { host })
  return {
    view,
    actions,
    rows,
    finish: async () => {
      assert.deepEqual(view.errors, [])
      assert.deepEqual(view.refusals, [])
      assert.deepEqual(view.warnings, [])
      await view.unmount()
    },
  }
}
test('search and open only on user action', async () => {
  const { view, actions, finish } = await fixture()
  assert.deepEqual(actions, [])
  await view.type({ label: '搜索' }, 'root@a')
  assert.equal(view.find({ text: 'b' }), null)
  await view.press({ text: '终端' })
  assert.deepEqual(actions, ['a shell'])
  await finish()
})
test('discover, save, verify Docker and display job logs', async () => {
  const { view, actions, rows, finish } = await fixture()
  await view.press({ text: 'a' })
  assert.equal(view.find({ text: '断开专用连接' }), null)
  await view.press({ text: '发现容器' })
  await view.press({ text: '添加' })
  await view.type({ label: '名称' }, 'devbox')
  await view.press({ text: '保存' })
  assert.equal(rows[2].parent, 'a')
  assert.equal(rows[2].container, 'dev')
  await view.press({ text: '验证' })
  await view.press({ text: '后台任务' })
  await view.press({ text: '查看日志' })
  assert.deepEqual(actions, ['a containers', 'devbox check', 'devbox jobs', 'devbox logs'])
  await finish()
})
test('import, rename, cancel and confirm removal', async () => {
  const { view, rows, finish } = await fixture()
  await view.press({ text: '添加主机' })
  await view.select({ label: '从 SSH 配置选择' }, 'c')
  await view.press({ text: '保存' })
  assert.equal(rows[2].target, 'c')
  await view.press({ text: '编辑' })
  await view.type({ label: '名称' }, 'dev', { replace: true })
  await view.press({ text: '保存' })
  assert.equal(rows[2].name, 'dev')
  await view.press({ text: '移出清单' })
  await view.press({ text: '取消' })
  assert.equal(rows.length, 3)
  await view.press({ text: '移出清单' })
  await view.press({ text: '确认' })
  assert.equal(rows.length, 2)
  await finish()
})
test('cluster opens without a shell, filters Pods, pins exact UID, reads logs only on demand', async () => {
  const { view, actions, rows, finish } = await fixture()
  await view.press({ text: 'a' })
  await view.press({ text: '添加集群' })
  await view.type({ label: '名称' }, 'lab')
  await view.type({ label: '远端 kubeconfig 绝对路径' }, '/lab/config')
  await view.press({ text: '读取上下文' })
  await view.press({ text: '保存' })
  await view.press({ text: '发现 Pod' })
  await view.type({ label: '搜索 Pod' }, 'worker')
  await view.press({ text: '收藏' })
  await view.type({ label: '名称' }, 'dev-pod')
  await view.press({ text: '保存' })
  assert.equal(rows[3].uid, 'uid-1')
  assert.equal(rows[3].parent, 'lab')
  await view.press({ text: 'Pod 日志' })
  assert.deepEqual(actions, ['a contexts', 'lab pods', 'dev-pod pod-logs'])
  await view.press({ text: '返回集群 lab' })
  await view.press({ text: '全部机器' })
  await view.type({ label: '搜索' }, 'test-0')
  await view.press({ label: '进入 dev-pod' })
  assert.equal(actions.at(-1), 'dev-pod shell')
  await finish()
})

test('first run and sample mode keep the real inventory untouched', async () => {
  const { view, actions, rows, finish } = await fixture(true)
  assert.ok(view.find({ text: '连接第一台开发机' }))
  await view.press({ text: '查看示例清单' })
  assert.ok(view.find({ text: 'dev@compute.example.org' }))
  assert.equal(view.find({ label: '刷新' }), null)
  assert.equal(view.find({ text: '添加主机' }), null)
  await view.press({ text: '退出示例' })
  await view.press({ text: '添加主机' })
  assert.ok(view.find({ label: 'SSH 地址' }))
  assert.deepEqual(rows, [])
  assert.deepEqual(actions, [])
  await finish()
})

test('status filters compose with search, and sample mode hides live data', async () => {
  const { view, actions, finish } = await fixture()
  await view.press({ text: '未连接 1' })
  assert.equal(view.find({ text: 'root@a' }), null)
  await view.type({ label: '搜索' }, 'root@a')
  await view.press({ text: '清除筛选' })
  assert.ok(view.find({ text: 'root@a' }))
  await view.press({ text: '查看示例清单' })
  assert.equal(view.find({ text: 'root@a' }), null)
  assert.equal(view.find({ label: '搜索' }), null)
  assert.ok(view.find({ text: '示例模式' }))
  await view.press({ text: '退出示例' })
  assert.ok(view.find({ text: 'root@a' }))
  assert.deepEqual(actions, [])
  await finish()
})

test('dashboards are opt-in, deduplicate shared cards and link to task output', async () => {
  const { view, actions, finish } = await fixture()
  await view.press({ text: 'GPU 看板' })
  assert.ok(view.find({ text: '1 张独立 GPU' }))
  await view.press({ text: '全部机器' })
  await view.press({ text: '跨会话任务' })
  assert.ok(view.find({ text: 'compile' }))
  await view.press({ text: '查看日志' })
  assert.deepEqual(actions, ['board gpu', 'board tasks', 'a logs'])
  await finish()
})

test('granting agent execution requires an explicit second action', async () => {
  const { view, actions, finish } = await fixture()
  await view.press({ text: 'a' })
  await view.press({ text: '允许执行' })
  assert.deepEqual(actions, [])
  await view.press({ text: '确认授权执行' })
  assert.deepEqual(actions, ['a execute test-key'])
  await finish()
})

test('refresh invalidates an outstanding grant confirmation', async () => {
  const { view, rows, actions, finish } = await fixture()
  await view.press({ text: 'a' })
  await view.press({ text: '允许执行' })
  rows[0] = { ...rows[0], key: 'replacement', target: 'other' }
  await view.press({ label: '刷新' })
  assert.equal(view.find({ text: '确认授权执行' }), null)
  assert.deepEqual(actions, [])
  await finish()
})
