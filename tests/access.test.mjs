import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const home = (process.env.HOME = mkdtempSync(join(tmpdir(), 'fleet-access-')))
delete process.env.REMOTE_FLEET_CONFIG
after(() => rmSync(home, { recursive: true, force: true }))
const cli = fileURLToPath(new URL('../bin/oremote.mjs', import.meta.url))
const run = (...args) =>
  execFileSync(process.execPath, [cli, ...args], { cwd: home, encoding: 'utf8', stdio: 'pipe' }).trim()
test('agents start empty, cannot escalate or see owner data and never inherit grants on alias reuse', async () => {
  run('add', 'dev', 'dev@compute.example.org')
  assert.deepEqual(JSON.parse(run('agent', 'discover')), { targets: [], preferred: null })
  run('docker', 'box', 'dev', 'work')
  run('access', 'box', 'read')
  assert.deepEqual(JSON.parse(run('agent', 'gpu')).data.hosts, [])
  assert.throws(() => run('agent', 'gpu', 'dev'), /未授权/)
  const discover = () => JSON.parse(run('agent', 'discover'))
  assert.deepEqual(
    discover().targets.map((t) => t.name),
    ['box'],
  )
  assert.ok(!JSON.stringify(discover()).includes('compute.example.org'))
  assert.throws(
    () => run('agent', 'exec', 'box', '--', 'pwd'),
    (e) => e.stderr.includes('未授权'),
  )
  assert.throws(() => run('agent', 'access', 'box', 'execute'))
  run('bind', 'box')
  assert.equal(discover().preferred, 'box')
  const sub = join(home, 'sub')
  mkdirSync(sub)
  assert.equal(
    execFileSync(process.execPath, [cli, 'which'], { cwd: sub, encoding: 'utf8' }).trim(),
    'box',
  )
  run('access', 'box', 'execute')
  assert.equal(discover().targets[0].access, 'execute')
  run('access', 'box', 'off')
  assert.deepEqual(discover(), { targets: [], preferred: null })
  run('access', 'box', 'read')
  run('remove', 'box')
  run('docker', 'box', 'dev', 'replacement')
  assert.deepEqual(discover(), { targets: [], preferred: null })
  assert.throws(() => run('which'))
  run('unbind')
})

test('remote job IDs and log output stay scoped when two targets mount the same home', async () => {
  const { launch, logs, scopedJobs } = await import('../src/jobs.mjs')
  const a = 'a'.repeat(64),
    b = 'b'.repeat(64)
  const sh = (args) => execFileSync(args[0], args.slice(1), { encoding: 'utf8', stdio: 'pipe' }).trim()
  const id = sh(launch(['printf', 'hello'], a, 'compile'))
  for (let i = 0; i < 40 && !sh(scopedJobs(a)).includes('exit=0'); i++)
    await new Promise((r) => setTimeout(r, 50))
  assert.ok(sh(scopedJobs(a)).includes(id + ' exit=0 compile'))
  assert.equal(sh(scopedJobs(b)), '')
  assert.equal(sh(logs(id, a)), 'hello')
  assert.throws(() => sh(logs(id, b)))
  assert.throws(() => launch(['true'], a, 'bad\nlabel'))
})
