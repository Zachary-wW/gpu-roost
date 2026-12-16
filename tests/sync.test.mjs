import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  realpathSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import { fileURLToPath } from 'node:url'

const original = process.cwd()
const repo = fileURLToPath(new URL('../', import.meta.url))
const root = realpathSync(mkdtempSync('/tmp/sync-test-'))
const project = join(root, 'project')
const remote = join(root, "target ' $(touch injected)")
after(() => {
  process.chdir(original)
  rmSync(root, { recursive: true, force: true })
})
for (const dir of [project, remote, join(project, 'src')]) mkdirSync(dir)
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key]
process.env.HOME = root
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.PATH = root + ':' + process.env.PATH
for (const file of ['sync', 'transport', 'registry', 'status', 'shell', 'kube']) {
  const name = file + '.mjs'
  const code = readFileSync(join(repo, 'src', name), 'utf8')
  writeFileSync(join(root, name), code.replaceAll('/usr/bin/ssh', join(root, 'ssh')))
}
function stub(name, body) {
  writeFileSync(join(root, name), '#!/bin/sh\n' + body, { mode: 0o700 })
}
stub(
  'ssh',
  `
touch "$HOME/called"
case "$1" in
-G) echo "controlpath $HOME/called"; exit;;
esac
for arg do
  [ "$arg" != check ] || exit 0
done
exec sh -c "$arg"`,
)
stub('docker', 'test "$1 $2 $3" = "exec -i box" || exit 3; shift 3; exec "$@"')
stub(
  'kubectl',
  `
for arg do
  if [ "$arg" = get ]; then echo live; exit; fi
  shift
  if [ "$arg" = -- ]; then exec "$@"; fi
done
exit 2`,
)
writeFileSync(
  join(root, 'client.mjs'),
  "import {syncProject} from './sync.mjs'; await syncProject(...JSON.parse(process.argv[2]))",
)
async function syncProject(...args) {
  execFileSync(process.execPath, [join(root, 'client.mjs'), JSON.stringify(args)], {
    stdio: 'pipe',
    timeout: 6000,
  })
}
process.chdir(project)
const host = { kind: 'host', name: 'test', target: 'fake', cwd: remote }
const sync = (...args) => syncProject(host, host, args)
const path = "src/a' $(touch injected).bin"
const bytes = Buffer.from([0, 13, 10, 255, 128])
execFileSync('git', ['init', '-q'])
writeFileSync(path, 'old')
writeFileSync('.env', 'secret')
writeFileSync('key.pem', 'secret')
writeFileSync('main', 'hello', { mode: 0o755 })
symlinkSync('main', 'link')
execFileSync('git', ['add', '.'])
writeFileSync(path, bytes)
writeFileSync('untracked', 'secret')

test('preview stays local and invalid selections never connect', async () => {
  await sync()
  for (const bad of ['../main', '/main', '.env', 'key.pem', 'link', 'untracked', '--force'])
    await assert.rejects(sync(bad, '--apply'))
  for (const cwd of ['', '/', './dir', '/a/../b'])
    await assert.rejects(syncProject({ ...host, cwd }, host, ['--apply']))
  assert.ok(!existsSync(join(root, 'called')))
})

test('writes current tracked bytes privately and requires explicit replacement', async () => {
  await sync('--apply')
  assert.deepEqual(readFileSync(join(remote, path)), bytes)
  assert.equal(statSync(join(remote, path)).mode & 0o777, 0o600)
  assert.equal(statSync(join(remote, 'main')).mode & 0o777, 0o700)
  for (const skip of ['.env', 'untracked', 'key.pem', 'link', 'injected'])
    assert.ok(!existsSync(join(remote, skip)))
  assert.ok(!existsSync('injected'))
  writeFileSync(join(remote, 'main'), 'keep')
  await assert.rejects(sync('main', '--apply'))
  assert.equal(readFileSync(join(remote, 'main'), 'utf8'), 'keep')
  await syncProject({ ...host, kind: 'docker', parent: 'test', container: 'box' }, host, [
    'main',
    '--apply',
    '--overwrite',
  ])
  assert.equal(readFileSync(join(remote, 'main'), 'utf8'), 'hello')
})

test('refuses local and remote symlink escapes and stale pods', async () => {
  const alias = join(root, 'alias')
  symlinkSync(remote, alias)
  await assert.rejects(syncProject({ ...host, cwd: alias }, host, ['main', '--apply', '--overwrite']))
  const pod = {
    ...host,
    kind: 'pod',
    parent: 'cluster',
    container: 'box',
    pod: 'test',
    uid: 'old',
    cluster: { kubeconfig: '/config', context: 'test', namespace: 'ns' },
  }
  await assert.rejects(syncProject(pod, host, ['main', '--apply', '--overwrite']), /UID/)
  await syncProject({ ...pod, uid: 'live' }, host, ['main', '--apply', '--overwrite'])
  rmSync(join(remote, 'src'), { recursive: true, force: true })
  symlinkSync(root, join(remote, 'src'))
  await assert.rejects(sync(path, '--apply', '--overwrite'))
  assert.ok(!existsSync(join(root, path.slice(4))))
  rmSync('main')
  symlinkSync('.env', 'main')
  await assert.rejects(sync('main', '--apply', '--overwrite'))
})

test('blocks private key content even in an ordinary tracked file', async () => {
  writeFileSync('docs.txt', ['-----BEGIN OPENSSH', 'PRIVATE KEY-----'].join(' '))
  execFileSync('git', ['add', 'docs.txt'])
  await assert.rejects(sync('docs.txt', '--apply'), /私钥/)
  assert.ok(!existsSync(join(remote, 'docs.txt')))
})
