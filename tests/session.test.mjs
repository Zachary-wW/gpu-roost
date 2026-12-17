import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, cpSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
const repo = fileURLToPath(new URL('../', import.meta.url))
function isolatedCli(t) {
  const root = realpathSync(mkdtempSync('/tmp/roost-session-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = {
    ...process.env,
    HOME: root,
    GPU_ROOST_CONFIG: join(root, 'targets.json'),
    PATH: root + ':' + process.env.PATH,
  }
  for (const path of ['src', 'bin', 'orca-plugin.json'])
    cpSync(join(repo, path), join(root, path), { recursive: true })
  const transport = join(root, 'src/transport.mjs')
  writeFileSync(
    transport,
    readFileSync(transport, 'utf8').replace('/usr/bin/ssh', join(root, 'test-ssh')),
  )
  const run = (...args) =>
    execFileSync(process.execPath, ['bin/gpu-roost.mjs', ...args], {
      cwd: root,
      env,
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 8000,
    }).trim()
  return { root, run, env }
}

test('CLI sessions reuse shared and dedicated SSH masters until disconnected', (t) => {
  const { root, run } = isolatedCli(t)
  writeFileSync(
    join(root, 'test-ssh'),
    `#!/bin/sh
if [ "$1" = -G ]; then
  for arg do [ "$arg" != shared-host ] || echo "controlpath $HOME/ready"; done
  exit 0
fi
args="$*"
while [ "$#" -gt 0 ]; do
  case "$1" in
    -S) shift; socket="$1" ;;
    -O) [ "$2" = check ] && [ -f "$socket" ]; exit $? ;;
    -fN) echo "$args" >> "$HOME/logins"; touch "$socket"; exit $? ;;
  esac
  shift
done
exit 1`,
    { mode: 0o700 },
  )
  writeFileSync(join(root, 'ready'), '')
  run('add', 'shared', 'shared-host')
  run('add', 'dedicated', 'private-host')
  run('connect', 'shared')
  assert.throws(() => run('disconnect', 'shared'), /系统共享/)
  run('connect', 'dedicated')
  run('connect', 'dedicated')
  const logins = () => readFileSync(join(root, 'logins'), 'utf8').trim().split('\n')
  assert.equal(logins().length, 1)
  const [login] = logins()
  assert.match(login, /ControlMaster=auto/)
  assert.match(login, /ControlPersist=8h/)
  assert.match(login, /-fN -- private-host$/)
  const rows = () => JSON.parse(run('list', '--json'))
  assert.deepEqual(
    Object.fromEntries(rows().map((r) => [r.name, [r.active, r.shared]])),
    { shared: [true, true], dedicated: [true, false] },
  )
  const socket = login.match(/-S (\S+\/mux-[a-f0-9]+)/)[1]
  assert.ok(socket.startsWith(root + '/'))
  rmSync(socket)
  assert.equal(rows().find((r) => r.name === 'dedicated').active, false)
  run('connect', 'dedicated')
  assert.deepEqual(logins(), [login, login])
})

test('route changes block shared reuse until a new master appears', (t) => {
  const { root, run } = isolatedCli(t)
  const config = join(root, 'config')
  const socket = join(root, 'master')
  writeFileSync(
    join(root, 'test-ssh'),
    `#!/bin/sh
if [ "$1" = -G ]; then
  echo "controlpath $HOME/master"
  cat "$HOME/config"
  exit
fi
for arg do
  if [ "$arg" = check ]; then test ! -f "$HOME/offline"; exit $?; fi
done
exit 9`,
    { mode: 0o700 },
  )
  run('add', 'gpu', 'dev')
  const status = () => JSON.parse(run('list', '--json'))[0]
  writeFileSync(config, 'proxycommand example --token private-value')
  writeFileSync(socket, '')
  assert.equal(status().method, 'ProxyCommand')
  assert.equal(status().active, true)
  assert.ok(!run('list', '--json').includes('private-value'))
  writeFileSync(config, 'proxyjump gateway')
  assert.equal(status().method, 'ProxyJump')
  assert.equal(status().active, false)
  assert.throws(() => run('connect', 'gpu'), /SSH 配置已更改/)
  rmSync(socket)
  writeFileSync(socket, '')
  assert.equal(status().active, true)
  writeFileSync(config, 'proxyjump gateway\nhostname other.example.org')
  assert.match(status().issue, /SSH 配置已更改/)
  writeFileSync(join(root, 'offline'), '')
  assert.match(status().notice, /无响应/)
  assert.equal(status().active, false)
})

test('login distinguishes configuration, authentication, proxy and direct connection errors', (t) => {
  const { root, run } = isolatedCli(t)
  writeFileSync(
    join(root, 'test-ssh'),
    `#!/bin/sh
for host do :; done
if [ "$1" = -G ]; then
  case "$host" in
    bad) echo secret >&2; exit 1 ;;
    jump) echo 'proxyjump gateway' ;;
    proxy) echo 'proxycommand example' ;;
  esac
  exit 0
fi
if [ "$host" = auth ]; then echo 'Permission denied (publickey).' >&2; fi
exit 255`,
    { mode: 0o700 },
  )
  for (const [name, message] of [
    ['bad', /无法读取 SSH 配置/],
    ['auth', /认证失败/],
    ['jump', /代理连接失败/],
    ['proxy', /代理连接失败/],
    ['direct', /SSH 连接失败/],
  ]) {
    run('add', name, name)
    assert.throws(() => run('connect', name), message)
  }
  assert.ok(!run('list', '--json').includes('secret'))
})

test('two CLI processes and MCP share a task, scoped grants and a GPU reservation', async (t) => {
  const { root, env, run } = isolatedCli(t)
  writeFileSync(
    join(root, 'test-ssh'),
    `#!/bin/sh
if [ "$1" = -G ];then echo "controlpath $HOME/ready";exit;fi
for arg do [ "$arg" != check ] || exit 0; done
arg=$(printf '%s' "$arg" | sed \
  -e "s|/etc/machine-id|$HOME/fake-machine-id|g" \
  -e "s|/var/lib/dbus/machine-id|$HOME/fake-machine-id|g" \
  -e "s|/sys/class/dmi/id/product_uuid|$HOME/fake-product-uuid|g")
exec sh -c "$arg"`,
    { mode: 0o700 },
  )
  writeFileSync(join(root, 'ready'), '')
  writeFileSync(join(root, 'fake-machine-id'), '0123456789abcdef0123456789abcdef\n')
  writeFileSync(join(root, 'fake-product-uuid'), '11111111-2222-3333-4444-555555555555\n')
  writeFileSync(
    join(root, 'nvidia-smi'),
    `#!/bin/sh
case "$*" in
  *query-compute-apps*) echo "GPU-aabb, 123, 512" ;;
  *query-gpu=uuid*) echo "GPU-aabb, 0, 1024, 8192, 2, 0000:3b:00.0" ;;
  *) echo "GPU-aabb, 0, Test, 1024, 8192, 2" ;;
esac`,
    { mode: 0o700 },
  )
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
    const encoded = execFileSync(process.execPath, ['bin/gpu-roost.mjs', 'mcp', ...flags], {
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
  const cliGpu = json('gpu', 'lab')
  assert.equal(cliGpu.data.hosts.length, 1)
  assert.equal(cliGpu.data.physicalGpus.length, 1)
  const mcpGpu = JSON.parse(mcp('gpu', { name: 'lab' }).content[0].text)
  assert.equal(mcpGpu.snapshotId.startsWith('snapshot:'), true)
  assert.equal(mcpGpu.data.physicalGpus[0].memory.value.usedBytes, 1024 * 1024 * 1024)
  assert.throws(() => run('release'), /CLAIM_ID/)
  assert.throws(() => run('jobs', 'lab', '--unexpected'), /gpu-roost jobs/)
  assert.throws(() => run('logs', 'lab', id, '--unexpected'), /gpu-roost logs/)
  run('access', 'lab', 'off')
  assert.deepEqual(JSON.parse(mcp('discover').content[0].text).targets, [])
  assert.equal(mcp('logs', { name: 'lab', id }).isError, true)
})
