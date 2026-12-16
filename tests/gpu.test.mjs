import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

const home = mkdtempSync(join(tmpdir(), 'fleet-gpu-'))
process.env.HOME = home
delete process.env.REMOTE_FLEET_CONFIG
after(() => rmSync(home, { recursive: true, force: true }))
const { change } = await import('../src/registry.mjs')
const { scanGpu, pickGpu, reserveGpu, releaseGpu } = await import('../src/gpu.mjs')
const gpu = { uuid: 'GPU-a1', index: 0, model: 'A100', used: 200, total: 8000, util: 5 }
const other = { ...gpu, uuid: 'GPU-b2', index: 1, used: 100 }
const host = { name: 'host', gpus: [gpu] }
const pair = { name: 'pair', gpus: [gpu, other] }
const active = (name) => ({ name, active: true })
const fake = {
  route: async (host) => host.name,
  capture: async () => 'GPU-a1, 0, A100, 200, 8000, 5',
}

test('scan resolves a subset through its parent and isolates offline, failed and invalid targets', async () => {
  change('', { name: 'host', target: 'example.org' })
  const rows = Array.from({ length: 9 }, (_, i) => active('box' + i))
  for (const { name } of rows) change('', { name, parent: 'host', container: name })
  rows.push({ name: 'host', active: false })
  const { signal } = new AbortController()
  let busy = 0
  let peak = 0
  let calls = 0
  const result = await scanGpu(rows, signal, undefined, {
    ...fake,
    async capture(route, cmd, received) {
      calls++
      assert.equal(route, 'host')
      assert.equal(received, signal)
      assert.match(
        cmd,
        /docker.*exec.*box\d.*nvidia-smi.*uuid,index,name,memory.used,memory.total,utilization.gpu.*csv,noheader,nounits/,
      )
      peak = Math.max(peak, ++busy)
      await delay(3)
      busy--
      if (cmd.includes('box1')) throw Error('down')
      if (cmd.includes('box2')) return 'GPU-a1, 0, A100, 1, 8000, N/A'
      if (cmd.includes('box3')) return 'GPU-a1, 0, A100, 9000, 8000, 5'
      return fake.capture()
    },
  })
  assert.equal(calls, 9)
  assert.ok(peak > 1 && peak <= 4)
  assert.deepEqual(
    result.map((r) => r.name),
    rows.map((r) => r.name),
  )
  assert.deepEqual(result[0].gpus, [gpu])
  assert.equal(result[1].error, 'down')
  for (const i of [2, 3, 9]) {
    assert.ok(result[i].error)
    assert.deepEqual(result[i].gpus, [])
  }
  assert.deepEqual(result[8].gpus, [gpu])
})

test('scan stays in the supplied inventory, checks Pod UID, and honors cancellation', async () => {
  const inventory = [
    { kind: 'host', name: 'gateway', target: 'example.org' },
    {
      kind: 'cluster',
      name: 'k',
      parent: 'gateway',
      kubeconfig: '/cfg',
      context: 'lab',
      namespace: 'lab',
    },
    { kind: 'pod', name: 'worker', parent: 'k', pod: 'train', container: 'box', uid: 'uid-1' },
  ]
  const calls = []
  const remote = {
    ...fake,
    async capture(route, cmd) {
      calls.push(route)
      assert.match(cmd, /kubectl.*get.*uid-1.*exec.*nvidia-smi/)
      return fake.capture()
    },
  }
  const rows = ['host', 'worker', 'k'].map(active)
  const results = await scanGpu(rows, undefined, inventory, remote)
  assert.ok(results[0].error)
  assert.deepEqual(results[1].gpus, [gpu])
  assert.ok(results[2].error)
  await assert.rejects(scanGpu(rows, AbortSignal.abort(), inventory, remote), { name: 'AbortError' })
  assert.deepEqual(calls, ['gateway'])
})

test('recommend enough distinct GPUs on one target with most free MiB then lowest load', () => {
  const quiet = { ...other, util: 1 }
  const box = { name: 'box', gpus: [quiet] }
  assert.deepEqual(pickGpu([host, pair, box]), box)
  assert.deepEqual(pickGpu([host, pair, box], { count: 2, minFree: 7800, maxUtil: 5 }), {
    name: 'pair',
    gpus: [other, gpu],
  })
  assert.equal(pickGpu([host, box], { count: 2 }), null)
  assert.equal(pickGpu([host], { minFree: 7801 }), null)
  assert.equal(pickGpu([host], { maxUtil: 4 }), null)
  assert.equal(pickGpu([{ ...host, gpus: [gpu, { ...gpu, index: 1 }] }], { count: 2 }), null)
  assert.equal(pickGpu([{ ...host, gpus: [gpu, { ...other, index: 0 }] }], { count: 2 }), null)
  assert.equal(pickGpu([{ ...host, gpus: [{ ...gpu, used: gpu.total }] }]), null)
  assert.equal(pickGpu([{ ...host, gpus: [{ ...gpu, reservedUntil: Date.now() + 60000 }] }]), null)
  for (const opts of [{ count: 0 }, { count: 1.5 }, { minFree: -1 }, { maxUtil: 101 }])
    assert.throws(() => pickGpu([host], opts))
})

test('leases cover aliases, expire, and cannot be released with a previous token', async (t) => {
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const alias = { ...host, name: 'alias' }
  await assert.rejects(() => reserveGpu([host], { minutes: 0 }))
  const first = await reserveGpu([host], { minutes: 1 })
  assert.equal(first.expiresAt, now + 60000)
  assert.equal(pickGpu([alias]), null)
  assert.equal(await reserveGpu([alias]), null)
  const [scan] = await scanGpu([active('host')], undefined, [active('host')], fake)
  assert.deepEqual(scan.gpus, [{ ...gpu, reservedUntil: first.expiresAt }])
  Date.now.mock.mockImplementation(() => now + 60000)
  const second = await reserveGpu([alias])
  assert.notEqual(first.token, second.token)
  assert.equal(await releaseGpu(first.token), false)
  assert.equal(pickGpu([alias]), null)
  assert.equal(await releaseGpu(second.token), true)
  assert.equal(await releaseGpu(second.token), false)
  assert.deepEqual(pickGpu([host]), host)
})

test('processes racing for the same pair cannot split or double book it', async () => {
  const url = new URL('../src/gpu.mjs', import.meta.url)
  const code = `import { reserveGpu } from ${JSON.stringify(url.href)}
    console.log(JSON.stringify(await reserveGpu(${JSON.stringify([pair])}, { count: 2 })))`
  const run = async () =>
    JSON.parse((await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code])).stdout)
  const winners = (await Promise.all(Array.from({ length: 6 }, run))).filter(Boolean)
  assert.equal(winners.length, 1)
  assert.deepEqual(winners[0].gpus, [other, gpu])
  assert.equal(pickGpu([pair]), null)
  assert.equal(await releaseGpu(winners[0].token), true)
  assert.equal(pickGpu([pair], { count: 2 }).gpus.length, 2)
})
