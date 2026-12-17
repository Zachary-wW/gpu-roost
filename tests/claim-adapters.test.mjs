import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const root = mkdtempSync(join(tmpdir(), 'fleet-claim-adapters-'))
after(() => rmSync(root, { recursive: true, force: true }))
const { createClaimService } = await import('../src/claim-service.mjs')
const { hostKey, physicalGpuKey } = await import('../src/resource-contract.mjs')
const h = hostKey('machine'), uuid = 'GPU-aabb', key = physicalGpuKey(h, uuid)
const resource = { data: { physicalGpus: [{ hostKey: h, gpuUuid: { state: 'value', value: uuid }, identity: { state: 'resolved' }, key }], placements: [] } }
const row = { name: 'host', kind: 'host', grant: { access: 'execute', key: 'x' } }
const env = { ORCA_AGENT_SESSION_ID: 'agent-1', REMOTE_FLEET_CLAIMS_DB: join(root, 'claims.db') }
const input = { targets: [{ kind: 'host_gpu', hostKey: h, gpuUuid: uuid }], durationMs: 60_000, purpose: { interruptible: false }, idempotencyKey: 'cli-mcp-1' }
const service = () => createClaimService({ rows: [row], env, resources: async () => resource })

test('CLI and MCP adapters dispatch to the same durable claim authority', async () => {
  const acquired = await service().dispatch('acquire', input)
  assert.equal(acquired.status, 'acquired')
  const replay = await service().dispatch('acquire', input)
  assert.equal(replay.claim.claimId, acquired.claim.claimId)
  const cli = fileURLToPath(new URL('../bin/oremote.mjs', import.meta.url))
  const stdout = execFileSync(process.execPath, [cli, 'claims', 'get', acquired.claim.claimId], {
    cwd: new URL('../', import.meta.url), env: { ...process.env, HOME: root, REMOTE_FLEET_CLAIMS_DB: env.REMOTE_FLEET_CLAIMS_DB, ORCA_AGENT_SESSION_ID: env.ORCA_AGENT_SESSION_ID }, encoding: 'utf8',
  })
  assert.equal(JSON.parse(stdout).claimId, acquired.claim.claimId)
  assert.equal(stdout.includes(acquired.capability), false)
})

test('MCP advertises claims and does not expose heuristic placement tools', async () => {
  const { serveMcp } = await import('../src/mcp.mjs')
  const script = `import {serveMcp} from './src/mcp.mjs'; let seen; await serveMcp(async(op,input)=>{seen=op;return {op,input}}); console.error(seen)`
  // Schema is asserted through the server process used by the existing MCP tests.
  const messages = [
    { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  ]
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: new URL('../', import.meta.url), input: messages.map(JSON.stringify).join('\n') + '\n', encoding: 'utf8' })
  const list = JSON.parse(out.trim().split('\n').at(-1)).result.tools
  for (const tool of ['claims_list', 'claims_get', 'claims_acquire', 'claims_renew', 'claims_release']) assert.ok(list.some((x) => x.name === tool))
  assert.equal(list.some((x) => x.name === 'pick' || x.name === 'reserve' || x.name === 'schedule'), false)
})
