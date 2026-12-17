import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { quickClaim } from '../src/claim-cli.mjs'
import { dispatchScopedClaim } from '../src/claim-service.mjs'
import { hostKey, physicalGpuKey } from '../src/resource-contract.mjs'

const gpu = (name, index) => {
  const key = hostKey(name)
  const uuid = 'GPU-ab0' + index
  return {
    key: physicalGpuKey(key, uuid),
    hostKey: key,
    gpuIndex: { state: 'value', value: index },
    gpuUuid: { state: 'value', value: uuid },
    identity: { state: 'resolved' },
  }
}
function sample(t) {
  const root = mkdtempSync(join(tmpdir(), 'roost-cli-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const rows = ['red', 'blue'].map((name, i) => ({
    kind: 'host',
    name,
    grant: { access: i ? 'read' : 'execute' },
  }))
  const env = { ORCA_AGENT_SESSION_ID: 'session-a', REMOTE_FLEET_CLAIMS_DB: join(root, 'claims.db') }
  const snapshot = {
    freshness: { state: 'current' },
    data: {
      hosts: rows.map((r) => ({ key: hostKey(r.name), connectionRefs: [r.name] })),
      physicalGpus: [gpu('red', 0), gpu('red', 1), gpu('blue', 0)],
      placements: [],
    },
  }
  return { rows, env, snapshot, collect: async () => snapshot }
}
const args = ['--gpus', '0,1', '--duration', '2h', '--purpose', 'smoke']
test('quick claim hides credentials and requires the same session for release', async (t) => {
  const opts = sample(t)
  const result = await quickClaim('claim', 'red', args, opts)
  assert.equal(result.status, 'acquired')
  assert.equal(result.claim.targets.length, 2)
  assert.equal(result.claim.purpose.interruptible, false)
  assert.equal('capability' in result, false)
  const id = result.claim.claimId
  const file = join(opts.env.REMOTE_FLEET_CLAIMS_DB + '.receipts', id)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal((await quickClaim('claim', 'red', args, opts)).status, 'conflict')
  const other = { ...opts, env: { ...opts.env, ORCA_AGENT_SESSION_ID: 'session-b' } }
  assert.equal((await quickClaim('release', id, [], other)).error.code, 'not_owner')
  assert.equal((await quickClaim('release', id, [], opts)).status, 'released')
  assert.equal(existsSync(file), false)
})
test('quick claim refuses ambiguous or stale device numbers and invalid durations', async (t) => {
  const opts = sample(t)
  for (const a of [
    ['--gpus', '0,0'],
    ['--duration', '92d'],
    ['--duration', '0s'],
  ])
    await assert.rejects(quickClaim('claim', 'red', args.toSpliced(args.indexOf(a[0]), 2, ...a), opts))
  opts.snapshot.freshness.state = 'stale'
  await assert.rejects(quickClaim('claim', 'red', args, opts), /当前主机/)
  opts.snapshot.freshness.state = 'current'
  opts.snapshot.data.physicalGpus.push(gpu('red', 0))
  await assert.rejects(quickClaim('claim', 'red', args, opts), /唯一/)
})
test('MCP claims honor mixed grants, scoped reads and redaction of multi-device conflicts', async (t) => {
  const opts = sample(t)
  const [red, blue] = opts.rows
  const scoped = (operation, input, allowed = opts.rows) =>
    dispatchScopedClaim(operation, input, { ...opts, allowed, snapshotFor: async () => opts.snapshot })
  const blueTarget = { kind: 'host_gpu', hostKey: hostKey('blue'), gpuUuid: 'GPU-ab00' }
  const redTarget = { ...blueTarget, hostKey: hostKey('red') }
  const request = {
    durationMs: 60000,
    purpose: { interruptible: false },
    targets: [blueTarget],
    idempotencyKey: 'k',
  }
  await assert.rejects(scoped('acquire', request), /未授权/)
  const result = await scoped('acquire', { ...request, targets: [redTarget, blueTarget] }, [
    red,
    { ...blue, grant: { access: 'execute' } },
  ])
  assert.equal(result.status, 'acquired')
  assert.equal((await scoped('list', {}, [red])).claims.length, 0)
  assert.equal((await scoped('list', {})).claims.length, 1)
  const claimId = result.claim.claimId
  assert.equal((await scoped('get', { claimId }, [blue])).error.code, 'not_found')
  const change = {
    claimId,
    expectedGeneration: 1,
    capability: result.capability,
    durationMs: 60000,
    purpose: request.purpose,
    idempotencyKey: 'change',
  }
  for (const op of ['release', 'renew'])
    assert.equal((await scoped(op, change)).error.code, 'not_found')
  const blocked = await scoped('acquire', { ...request, targets: [redTarget], idempotencyKey: 'next' })
  assert.equal(blocked.status, 'conflict')
  assert.equal(JSON.stringify(blocked).includes(claimId), false)
})

test('scoped Pod collection skips replacement UIDs and unauthorized containers', async () => {
  const { collectHostGpuSnapshot } = await import('../src/host-gpu.mjs')
  const { collectResourceSnapshot } = await import('../src/resource-read.mjs')
  const hostSnapshot = await collectHostGpuSnapshot([])
  const rows = [
    { kind: 'host', name: 'h', target: 'h', cwd: '' },
    {
      kind: 'cluster',
      name: 'lab',
      context: 'lab',
      namespace: 'train',
      parent: 'h',
      kubeconfig: '/config',
    },
    { kind: 'pod', parent: 'lab', name: 'job', pod: 'job-1', uid: 'pinned-uid', container: 'trainer' },
  ]
  const commands = []
  const remote = {
    route: async (h) => h,
    capture: async (_, cmd) => {
      commands.push(cmd)
      if (cmd.includes('config') && cmd.includes('view'))
        return JSON.stringify({
          contexts: [{ name: 'lab', context: { cluster: 'lab' } }],
          clusters: [
            {
              name: 'lab',
              cluster: {
                server: 'https://test.invalid',
                'certificate-authority-data': Buffer.from(
                  '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
                ).toString('base64'),
              },
            },
          ],
        })
      if (cmd.includes('pods'))
        return JSON.stringify({
          items: ['new-uid', 'pinned-uid'].map((uid) => ({
            metadata: { name: 'job-1', uid, namespace: 'train' },
            spec: {
              containers: [
                { name: 'trainer' },
                { name: 'other', resources: { limits: { 'nvidia.com/gpu': '1' } } },
              ],
            },
            status: { phase: 'Running' },
          })),
        })
      throw Error('unexpected')
    },
  }
  const result = await collectResourceSnapshot(rows, { hostSnapshot, remote, pinnedOnly: true })
  assert.deepEqual(
    result.data.pods.map((p) => [p.uid, p.containers.map((c) => c.name)]),
    [['pinned-uid', ['trainer']]],
  )
  assert.equal(commands.length, 2)
  assert.match(commands[1], /job-1/)
})
