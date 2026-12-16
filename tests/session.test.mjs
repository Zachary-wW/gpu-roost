import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, cpSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
const repo = fileURLToPath(new URL('../', import.meta.url))
test('two CLI processes and MCP share a task, scoped grants and a GPU reservation', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-session-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = {
    ...process.env,
    HOME: root,
    REMOTE_FLEET_CONFIG: join(root, 'targets.json'),
    PATH: root + ':' + process.env.PATH,
  }
  for (const path of ['src', 'bin', 'orca-plugin.json'])
    cpSync(join(repo, path), join(root, path), { recursive: true })
  const transport = join(root, 'src/transport.mjs')
  writeFileSync(
    transport,
    readFileSync(transport, 'utf8').replace('/usr/bin/ssh', join(root, 'test-ssh')),
  )
  writeFileSync(
    join(root, 'test-ssh'),
    `#!/bin/sh
if [ "$1" = -G ];then echo "controlpath $HOME/ready";exit;fi
for arg do [ "$arg" != check ] || exit 0; done
exec sh -c "$arg"`,
    { mode: 0o700 },
  )
  writeFileSync(join(root, 'ready'), '')
  writeFileSync(join(root, 'nvidia-smi'), '#!/bin/sh\necho "GPU-aabb, 0, Test, 1024, 8192, 2"', {
    mode: 0o700,
  })
  const run = (...args) =>
    execFileSync(process.execPath, ['bin/oremote.mjs', ...args], {
      cwd: root,
      env,
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 8000,
    }).trim()
  const json = (...args) => JSON.parse(run(...args))
  const mcp = (name, args = {}, flags = []) => {
    const requests = [
      {
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'test', version: '1' },
        },
      },
      { method: 'notifications/initialized' },
      { id: 1, method: 'tools/call', params: { name, arguments: args } },
    ]
    const input = requests.map((r) => JSON.stringify({ ...r, jsonrpc: '2.0' })).join('\n') + '\n'
    const encoded = execFileSync(process.execPath, ['bin/oremote.mjs', 'mcp', ...flags], {
      input,
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 8000,
    })
    const reply = JSON.parse(encoded.trim().split('\n').at(-1))
    assert.equal(reply.id, 1)
    return reply.result
  }
  run('add', 'lab', 'test-host', root)
  run('add', 'hidden', 'test-host')
  assert.deepEqual(JSON.parse(mcp('discover').content[0].text).targets, [])
  run('access', 'lab', 'read')
  assert.equal(mcp('exec', { name: 'lab', argv: ['pwd'] }).isError, true)
  assert.equal(mcp('logs', { name: 'hidden', id: 'j-01234567-89a' }).isError, true)
  assert.equal(json('agent', 'pick', '--min-free', '2048').name, 'lab')
  const denied = mcp('logs', { name: 'lab', id: 'j-01234567-89a' })
  assert.equal(denied.isError, true)
  assert.equal(denied.content[0].text, '无法读取该任务的日志，请核对任务和连接')
  run('access', 'lab', 'execute')
  assert.equal(mcp('exec', { name: 'lab', argv: ['pwd'] }, ['--read-only']).isError, true)
  assert.equal(
    JSON.parse(mcp('discover', {}, ['--read-only']).content[0].text).targets[0].access,
    'read',
  )
  assert.deepEqual(JSON.parse(mcp('discover', {}, ['--only', 'hidden']).content[0].text).targets, [])
  assert.equal(mcp('exec', { name: 'lab', argv: ['pwd'] }, ['--only', 'hidden']).isError, true)
  assert.equal(
    JSON.parse(mcp('exec', { name: 'lab', argv: ['pwd'] }, ['--only', 'lab']).content[0].text).output,
    root,
  )
  assert.throws(() => run('mcp', '--read-onyl'))
  assert.equal(JSON.parse(mcp('exec', { name: 'lab', argv: ['cat'] }).content[0].text).output, '')
  run('bind', 'lab')
  const id = run('run', '.', '--label', 'build', '--', 'printf', 'hello')
  assert.match(id, /^j-/)
  const tasks = json('tasks', 'lab').tasks
  assert.equal(tasks[0].jobs[0].label, 'build')
  assert.equal(JSON.parse(mcp('logs', { name: 'lab', id }).content[0].text).output, 'hello')
  assert.deepEqual(json('tasks', 'hidden').tasks[0].jobs, [])
  assert.throws(
    () => run('schedule', 'lab', '--minutes', '0', '--', 'true'),
    (e) => e.stderr.includes('预留时长'),
  )
  const planned = json('schedule', 'lab', '--min-free', '4096', '--', 'printenv', 'CUDA_VISIBLE_DEVICES')
  assert.equal(planned.name, 'lab')
  assert.equal(planned.id, undefined)
  assert.equal(json('tasks', 'lab').tasks[0].jobs.length, 1)
  const scheduled = json(
    'schedule',
    'lab',
    '--min-free',
    '4096',
    '--apply',
    '--',
    'printenv',
    'CUDA_VISIBLE_DEVICES',
  )
  assert.equal(run('logs', 'lab', scheduled.id), 'GPU-aabb')
  assert.equal(json('pick', 'lab'), null)
  assert.equal(json('release', scheduled.token).released, true)
  assert.equal(json('pick', 'lab').name, 'lab')
  run('access', 'lab', 'off')
  assert.deepEqual(JSON.parse(mcp('discover').content[0].text).targets, [])
  assert.equal(mcp('logs', { name: 'lab', id }).isError, true)
})
