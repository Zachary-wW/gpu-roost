import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const root = mkdtempSync(join(tmpdir(), 'fleet-claims-'))
after(() => rmSync(root, { recursive: true, force: true }))
const { createClaimAuthority, readClaimList } = await import('../src/claims.mjs')
const { physicalGpuKey, hostKey, clusterKey, podKey } = await import('../src/resource-contract.mjs')
const host = hostKey('machine-1'), uuid = 'GPU-aabb', key = physicalGpuKey(host, uuid)
const cluster = clusterKey('issuer', 'server'), podUid = 'pod-uid'
const clusterKey2 = cluster, podKey2 = podKey(cluster, podUid)
const placement = {
  kind: 'pod_gpu', podKey: podKey2, containerName: 'train', gpuUuid: uuid,
  association: { state: 'observed', physicalGpuKey: key },
}
const resources = (overrides = {}) => ({ data: { physicalGpus: [{ hostKey: host, gpuUuid: { state: 'value', value: uuid }, identity: { state: 'resolved' }, key }], placements: [placement], ...overrides } })
const target = { kind: 'host_gpu', hostKey: host, gpuUuid: uuid }
const pod = { kind: 'pod_gpu', clusterKey: cluster, podUid, containerName: 'train', gpuUuid: uuid }
let now = Date.parse('2026-12-17T00:00:00Z')
const make = (db = 'claims.db', resource = resources()) => createClaimAuthority({ database: join(root, db), clock: () => now, resources: async () => resource })
const owner = principal => ({ issuer: 'orca', subject: principal })
const req = (overrides = {}) => ({ targets: [target], durationMs: 60_000, purpose: { interruptible: false, displayText: 'test' }, idempotencyKey: 'acquire-1', ...overrides })
const renew = (claim, capability, overrides = {}) => ({ claimId: claim.claimId, capability, expectedGeneration: claim.generation, durationMs: 60_000, purpose: { interruptible: false }, idempotencyKey: 'renew-' + Math.random(), ...overrides })
const release = (claim, capability, overrides = {}) => ({ claimId: claim.claimId, capability, expectedGeneration: claim.generation, durationMs: 60_000, purpose: { interruptible: false }, idempotencyKey: 'release-' + Math.random(), ...overrides })

test('exclusive acquisition, aliases, Pod overlap, all-or-nothing and public redaction', async () => {
  const a = make('a.db')
  const first = await a.acquire(req(), owner('one'))
  assert.equal(first.status, 'acquired')
  assert.equal(first.claim.canonicalKeys[0], key)
  assert.equal((await a.acquire(req({ idempotencyKey: 'other' }), owner('two'))).status, 'conflict')
  assert.equal((await a.acquire(req({ targets: [pod], idempotencyKey: 'other-pod' }), owner('two'))).status, 'conflict')
  assert.equal(JSON.stringify(a.list()).includes(first.capability), false)
  assert.equal(JSON.stringify(a.get(first.claim.claimId)).includes(first.capability), false)
  a.close()
})

test('unknown overlap returns typed result and unresolved GPU is excluded', async () => {
  const a = make('unknown.db', resources({ placements: [] }))
  const result = await a.acquire(req({ targets: [pod] }), owner('one'))
  assert.equal(result.status, 'unknown_overlap')
  assert.equal(result.bindings[0].overlap.state, 'unknown')
  assert.equal(a.list().claims.length, 0)
  a.close()
})

test('multi-GPU all-or-nothing rolls back when one target conflicts', async () => {
  const gpu2 = 'GPU-bbcc', key2 = physicalGpuKey(host, gpu2)
  const pairResource = resources({ physicalGpus: [{ hostKey: host, gpuUuid: { state: 'value', value: uuid }, identity: { state: 'resolved' }, key }, { hostKey: host, gpuUuid: { state: 'value', value: gpu2 }, identity: { state: 'resolved' }, key: key2 }] })
  const a = make('multi.db', pairResource)
  await a.acquire(req({ idempotencyKey: 'one' }), owner('one'))
  const result = await a.acquire(req({ targets: [target, { kind: 'host_gpu', hostKey: host, gpuUuid: gpu2 }], idempotencyKey: 'two' }), owner('two'))
  assert.equal(result.status, 'conflict')
  assert.equal(a.list({ state: 'active' }).claims.filter((c) => c.canonicalKeys.includes(key2)).length, 0)
  a.close()
})

test('idempotency replays original result and conflicting reuse is rejected', async () => {
  const a = make('idem.db')
  const first = await a.acquire(req(), owner('one'))
  const again = await a.acquire(req(), owner('one'))
  assert.equal(again.claim.claimId, first.claim.claimId)
  assert.equal(again.replayed, true)
  await assert.rejects(() => a.acquire(req({ durationMs: 120_000 }), owner('one')), /idempotency/)
  a.close()
})

test('expiry permits later acquisition; expired claim cannot renew or be released by delayed request', async () => {
  const a = make('expiry.db')
  const first = await a.acquire(req(), owner('one'))
  now += 61_000
  const second = await a.acquire(req({ idempotencyKey: 'acquire-2' }), owner('two'))
  assert.equal(second.status, 'acquired')
  assert.notEqual(second.claim.claimId, first.claim.claimId)
  assert.equal((await a.renew(renew(first.claim, first.capability), owner('one'))).error.code, 'expired')
  assert.equal((await a.release(release(first.claim, first.capability), owner('one'))).error.code, 'expired')
  assert.equal(a.get(second.claim.claimId).state, 'active')
  a.close()
})

test('renew generation conflicts and delayed release cannot change a later claim', async () => {
  const a = make('generation.db')
  const first = await a.acquire(req(), owner('one'))
  const renewed = await a.renew(renew(first.claim, first.capability), owner('one'))
  assert.equal(renewed.claim.generation, 2)
  assert.equal((await a.renew(renew(first.claim, first.capability), owner('one'))).error.code, 'generation_conflict')
  const stale = release(renewed.claim, first.capability, { expectedGeneration: 1 })
  assert.equal((await a.release(stale, owner('one'))).error.code, 'generation_conflict')
  a.close()
})

test('owner, capability, persistence and restart invalidation are enforced', async () => {
  const file = join(root, 'restart.db')
  let a = make(file)
  const first = await a.acquire(req(), owner('one'))
  assert.equal((await a.renew(renew(first.claim, first.capability), owner('two'))).error.code, 'not_owner')
  assert.equal((await a.renew(renew(first.claim, 'x'.repeat(43)), owner('one'))).error.code, 'invalid_capability')
  a.close()
  a = make(file)
  assert.equal(a.get(first.claim.claimId).state, 'active')
  assert.equal((await a.renew(renew(first.claim, first.capability), owner('one'))).claim.generation, 2)
  a.close()
})

test('concurrent separate processes serialize one exclusive owner', () => {
  const url = new URL('../src/claims.mjs', import.meta.url)
  const script = (i) => `import {createClaimAuthority} from ${JSON.stringify(url.href)}; const a=createClaimAuthority({database:${JSON.stringify(join(root,'race.db'))},resources:async()=>(${JSON.stringify(resources())})}); console.log(JSON.stringify(await a.acquire(${JSON.stringify(req())}, {issuer:'race',subject:'p${i}'})));`
  const results = Array.from({ length: 6 }, (_, i) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script(i)], { encoding: 'utf8' })))
  assert.equal(results.filter((r) => r.status === 'acquired').length, 1)
  assert.equal(results.filter((r) => r.status === 'conflict').length, 5)
})

test('panel claim reads create no authority files and return public records only', async () => {
  const missing = join(root, 'panel-missing.db')
  assert.deepEqual(readClaimList({ database: missing, clock: () => now }).claims, [])
  assert.equal(existsSync(missing), false)
  assert.equal(existsSync(missing + '.key'), false)

  const file = join(root, 'panel-read.db')
  const authority = make('panel-read.db')
  const acquired = await authority.acquire(req(), owner('one'))
  authority.close()
  const listed = readClaimList({ database: file, clock: () => now })
  assert.equal(listed.claims.length, 1)
  assert.equal(listed.claims[0].claimId, acquired.claim.claimId)
  assert.equal('capability' in listed.claims[0], false)
})
