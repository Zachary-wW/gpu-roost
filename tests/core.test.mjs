import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
process.env.HOME = mkdtempSync(join(tmpdir(), 'remote-test-'))
delete process.env.GPU_ROOST_CONFIG
after(() => rmSync(process.env.HOME, { recursive: true, force: true }))
const registry = await import('../src/registry.mjs')
const { validate, change, readRegistry, aliases, home } = registry
const { command, sessionArgs, disconnect } = await import('../src/transport.mjs')
const { launch, logs, scopedJobs } = await import('../src/jobs.mjs')
const host = { name: 'gpu', target: 'dev@host' }
const run = (argv) => execFileSync('/bin/sh', ['-c', command(host, argv)], { encoding: 'utf8' }).trim()

test('reject unsafe host, container, port and nonabsolute cwd', () => {
  for (const bad of [
    { target: '-V' },
    { target: 'user@h;ls' },
    { name: '-x' },
    { port: '65536' },
    { cwd: '../../a' },
    { parent: 'gpu', container: '-v' },
  ])
    assert.throws(() => validate({ ...host, ...bad }))
})
test('parse only explicit Host entries', () => {
  mkdirSync(join(home, '.ssh'))
  writeFileSync(join(home, '.ssh/config'), 'Host foo bar # misc\nHostName x\nHost * !foo\nHost="dev"\n')
  assert.deepEqual(aliases(), ['foo', 'bar', 'dev'])
})
test('persistent registry retains links, blocks duplicate and orphan', () => {
  change('', host)
  change('', { name: 'box', parent: 'gpu', container: 'dev' })
  assert.throws(() => change('', host))
  assert.throws(() => change('gpu', null))
  assert.throws(() => change('gpu', { ...host, target: 'other' }))
  change('gpu', { ...host, name: 'server' })
  assert.equal(readRegistry()[1].parent, 'server')
  change('box', null)
  change('server', null)
  assert.deepEqual(readRegistry(), [])
})
test('argv and cwd are literal, even through docker shell quoting', () => {
  const token = "a'b $(echo bad) ; : \n --"
  assert.equal(run(['printf', '%s', token]), token)
  const path = join(home, "dir's $USER")
  mkdirSync(path)
  const cmd = command({ parent: 'a', container: 'box', cwd: path }, ['printf', '%s', token])
  const actual = execFileSync('sh', ['-c', 'docker() { shift 3; "$@"; }; ' + cmd], { encoding: 'utf8' })
  assert.equal(actual, token)
})
test('never terminate shared sockets and never reauthenticate silently', async () => {
  const r = { shared: true, path: '/tmp/not-real', host }
  await assert.rejects(() => disconnect(r), /共享/)
  assert.ok(sessionArgs(r, false, 'true').includes('ProxyCommand=false'))
})
test('background job reports output, exit code and rejects traversal', async () => {
  const key = 'a'.repeat(64)
  const jobs = scopedJobs(key)
  assert.throws(() => scopedJobs())
  assert.throws(() => launch(['true']))
  const id = run(launch(['sh', '-c', 'printf hello; exit 7'], key))
  assert.match(id, /^j-/)
  for (let i = 0; i < 30 && !run(jobs).includes('exit=7'); i++)
    await new Promise((done) => setTimeout(done, 50))
  assert.ok(run(jobs).includes(id + ' exit=7'))
  assert.equal(run(logs(id, key)), 'hello')
  assert.throws(() => logs('../../x'))
})

test('Remote exit code survives arbitrary chunks and binary data; missing trailer fails', async () => {
  const { framed } = await import('../src/status.mjs')
  const { finished } = await import('node:stream/promises')
  const frame = framed("printf '\\000ok'; sh -c 'exit 17'")
  const bytes = execFileSync('/bin/sh', ['-c', frame.script])
  const chunks = []
  frame.stream.on('data', (chunk) => chunks.push(chunk))
  for (const byte of bytes) frame.stream.write(Buffer.from([byte]))
  frame.stream.end()
  await finished(frame.stream)
  assert.equal(frame.stream.code, 17)
  assert.deepEqual(Buffer.concat(chunks), Buffer.from([0, 111, 107]))
  assert.throws(() => frame.decode(bytes.subarray(0, -1)), /退出码/)
  assert.throws(() => framed('true').decode(bytes))
})

test('worker starts only new local terminals and rejects remote workspace', async () => {
  const { default: activate } = await import('../src/worker.mjs')
  const handlers = {},
    opened = []
  let hostId = 'ssh:other'
  activate({
    panels: {
      handle: (name, handler) => {
        handlers[name] = handler
      },
    },
    host: {
      async call(method, params) {
        if (method === 'workspace.readContext') return { workspaceId: 'ws' }
        if (method === 'workspace.list') return { workspaces: [{ id: 'ws', hostId }] }
        if (method === 'terminal.create') {
          opened.push(params)
          return { terminalId: 'term' }
        }
        throw Error('unexpected call ' + method)
      },
    },
  })
  await handlers['roost.save']({ old: '', item: host })
  const shell = () => handlers['roost.action']({ name: host.name, op: 'shell' }, {})
  await assert.rejects(shell, /本地工作区/)
  assert.equal(opened.length, 0)
  hostId = 'local'
  await shell()
  assert.equal(opened.length, 1)
  assert.equal(opened[0].workspaceId, 'ws')
  assert.match(opened[0].command, /gpu-roost\.mjs' 'shell' 'gpu'/)
  await handlers['roost.save']({ old: '', item: cluster })
  await assert.rejects(
    () => handlers['roost.action']({ name: cluster.name, op: 'shell' }, {}),
    /请选择 Pod/,
  )
  assert.equal(opened.length, 1)
  await handlers['roost.remove']({ name: cluster.name })
  await handlers['roost.remove']({ name: 'gpu' })
})

const kube = await import('../src/kube.mjs')
const cluster = {
  kind: 'cluster',
  name: 'k',
  parent: 'gpu',
  kubeconfig: '/a b/cfg',
  context: 'dev ctx',
  namespace: 'train',
}
const pod = {
  kind: 'pod',
  name: 'train',
  parent: 'k',
  pod: 'train-0',
  container: 'worker',
  uid: 'abc-def',
}
test('cluster and Pod relationships survive host renames, reject changed cluster and invalid inputs', () => {
  const { lookup } = registry
  change('', host)
  change('', cluster)
  change('', pod)
  const binding = lookup('train')
  assert.equal(binding.host.name, host.name)
  assert.equal(binding.item.cluster.namespace, 'train')
  assert.throws(() => change('k', { ...cluster, context: 'other' }))
  assert.throws(() => change('k', null))
  assert.throws(() => change('', { ...pod, parent: 'gpu', name: 'wrong' }))
  assert.throws(() => change('', { ...pod, uid: '', name: 'no-uid' }))
  assert.throws(() => validate({ ...cluster, namespace: '-weird' }))
  assert.throws(() => validate({ ...cluster, kubeconfig: '../a' }))
  change('gpu', { ...host, name: 'renamed' })
  assert.equal(lookup('train').host.name, 'renamed')
  change('train', null)
  change('k', null)
  change('renamed', null)
})
test('pod listing keeps each container and phase, rejects malformed output', () => {
  const result = kube.parsePods('train-0\tabc-def\tRunning\tworker sidecar\nq\tuid\tPending\tjob')
  assert.equal(result.length, 3)
  assert.deepEqual(
    result.filter((x) => x.uid === 'abc-def').map((x) => x.container),
    ['worker', 'sidecar'],
  )
  assert.throws(() => kube.parsePods('access denied'))
  assert.deepEqual(kube.parsePods(''), [])
})
test('kubectl invocation passes context, working directory, exact args and actual exit status', () => {
  const mock = join(home, 'kubectl')
  writeFileSync(
    mock,
    [
      '#!/bin/sh',
      'set -eu',
      '[ "$1" = "--kubeconfig=/a b/cfg" ] && [ "$2" = "--context=dev ctx" ] && [ "$3" = "--namespace=train" ] || exit 90',
      'shift 3',
      'if [ "$1" = "--request-timeout=8s" ]; then shift; fi',
      'case "$1" in',
      'get) printf "%s" "$FAKE_UID";;',
      'exec) [ "$2 $3 $4 $5 $6" = "-i train-0 -c worker --" ] || exit 91; shift 6; exec "$@";;',
      'logs) printf "logs:%s" "$4";;',
      '*) exit 93;; esac',
    ].join('\n'),
    { mode: 0o700 },
  )
  const target = { ...pod, cluster, cwd: home }
  const check = (cmd, uid = pod.uid) =>
    execFileSync('sh', ['-c', cmd], {
      env: { ...process.env, PATH: home + ':' + process.env.PATH, FAKE_UID: uid },
      encoding: 'utf8',
      stdio: 'pipe',
    })
  const cmd = command(target, ['printf', '%s', "ok; $(pwd) '"])
  assert.equal(check(cmd), "ok; $(pwd) '")
  assert.equal(check(command(target, ['pwd'])).trim(), home)
  assert.equal(check(kube.podCommand(target, null)), 'logs:worker')
  assert.throws(
    () => check(cmd, 'changed'),
    (e) => e.status === 71,
  )
  assert.throws(
    () => check(kube.podCommand(target, null), 'changed'),
    (e) => e.status === 71,
  )
  assert.throws(
    () => check(command(target, ['sh', '-c', 'exit 17'])),
    (e) => e.status === 17,
  )
})

test('unknown persisted host options fail closed and proxy detachment is explicit', () => {
  assert.throws(() => registry.checkRegistry([{ ...host, customProxy: true }]), /不支持/)
  assert.equal(validate({ ...host, detachProxy: true }).detachProxy, true)
  assert.equal(validate(host).detachProxy, false)
})

test('CLI summary has fixed numeric fields and never prints original data on failure', async () => {
  const { fileURLToPath } = await import('node:url')
  const cli = fileURLToPath(new URL('../bin/gpu-roost.mjs', import.meta.url))
  const config = join(home, 'private.json')
  const run = (...args) =>
    execFileSync(process.execPath, [cli, 'list', ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: { ...process.env, GPU_ROOST_CONFIG: config },
    })
  const empty = {
    hosts: 0,
    connected: 0,
    configurationErrors: 0,
    docker: 0,
    clusters: 0,
    savedPodContainers: 0,
  }
  assert.deepEqual(JSON.parse(run('--summary')), empty)
  const target = {
    kind: 'host',
    name: 'private-alias',
    target: 'user@machine.example.org',
    cwd: '/private/example',
    issue: 'private-error',
  }
  assert.deepEqual(registry.summary([target]), { ...empty, hosts: 1, configurationErrors: 1 })
  writeFileSync(config, JSON.stringify([target]))
  assert.throws(
    () => run('--bad-flag'),
    (e) => !e.stdout && !e.stderr.includes('private-alias'),
  )
  writeFileSync(config, 'private-broken-test')
  assert.throws(
    () => run('--summary'),
    (e) => !e.stdout && !e.stderr.includes('private'),
  )
  assert.throws(
    () => run('--json'),
    (e) => !e.stdout && !e.stderr.includes('private-broken-test'),
  )
})
