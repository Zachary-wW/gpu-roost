import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'fleet-ui-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const src = join(root, 'src')
  cpSync(new URL('../src', import.meta.url), src, { recursive: true })
  const registry = join(src, 'registry.mjs')
  writeFileSync(
    registry,
    readFileSync(registry, 'utf8')
      .replace('home = homedir()', 'home = ' + JSON.stringify(root))
      .replace('process.env.REMOTE_FLEET_CONFIG || ', ''),
  )
  assert.match(readFileSync(registry, 'utf8'), /const file = join\(dir, 'targets.json'\)/)
  const transport = join(src, 'transport.mjs')
  writeFileSync(
    transport,
    readFileSync(transport, 'utf8')
      .replace('export async function route(', 'async function unusedRoute(')
      .replace('export async function capture(', 'async function unusedCapture(') +
      `
export const route = h => h
export const capture = (h, cmd) => {
  if (cmd.includes('docker') && cmd.includes('lab') && cmd.includes('nvidia-smi'))
    return 'GPU-aabb, 0, 1024, 8192, 2, 0000:3b:00.0, Test'
  if (h.name !== 'gpu' || cmd !== command({...h, cwd:''}, ['docker','ps','-a','--format','{{json .}}'])) throw Error('wrong command')
  return ['running','exited'].map(state => JSON.stringify({Names:'c-'+state, Image:'cuda', State:state, Labels:'private'})).join('\\n')
}
`,
  )
  const { default: activate } = await import(pathToFileURL(join(src, 'worker.mjs')))
  const { change, identity, readRegistry, home } = await import(pathToFileURL(registry))
  assert.equal(home, root)
  change('', { name: 'gpu', target: 'gpu.example.org', cwd: '/work' })
  change('', { name: 'lab', parent: 'gpu', container: 'lab' })
  const workspace = { id: 'w', hostId: 'local', path: join(root, 'repo'), name: 'repo' }
  mkdirSync(workspace.path)
  const handlers = {}
  activate({
    panels: {
      handle: (id, fn) => {
        handlers[id] = fn
      },
    },
    host: {
      call: async (method) =>
        method === 'workspace.readContext'
          ? { workspaceId: workspace.id }
          : { workspaces: [workspace] },
    },
  })
  const { dispatch } = await import(pathToFileURL(join(src, 'agent.mjs')))
  return { workspace, handlers, dispatch, labKey: identity('lab', readRegistry()), key: identity('gpu', readRegistry()) }
}

test('project binding uses current local workspace and current target identity', async (t) => {
  const { workspace, handlers, key } = await setup(t)
  const project = handlers['fleet.project']
  const bind = handlers['fleet.bind']
  const input = { workspaceId: 'w', name: 'gpu', key, path: '/not-a-real-project' }
  assert.deepEqual(await project(), { workspaceId: 'w', preferred: null, name: 'repo' })
  await assert.rejects(bind({ ...input, key: 'stale' }))
  await assert.rejects(bind({ ...input, workspaceId: 'other' }))
  await bind(input)
  assert.equal((await project()).preferred, 'gpu')
  workspace.hostId = 'ssh:other'
  assert.deepEqual(await project(), {})
  await assert.rejects(bind({ ...input, name: null }))
  workspace.hostId = 'local'
  await bind({ workspaceId: 'w', name: null })
  assert.equal((await project()).preferred, null)
})

test('Docker reports running and stopped containers for a saved host only', async (t) => {
  const { handlers } = await setup(t)
  const docker = handlers['fleet.docker']
  assert.deepEqual(await docker({ name: 'gpu' }, {}), {
    containers: [
      { name: 'c-running', image: 'cuda', state: 'running' },
      { name: 'c-exited', image: 'cuda', state: 'exited' },
    ],
  })
  await assert.rejects(docker({ name: 'lab' }, {}))
  await assert.rejects(docker({ name: 'missing' }, {}))
})

test('a container grant exposes only container GPU measurements, including via MCP', async (t) => {
  const { handlers, labKey, dispatch } = await setup(t)
  const input = { name: 'lab', key: labKey }
  handlers['fleet.access']({ ...input, access: 'read' })
  const panel = await handlers['fleet.gpus'](input, {})
  assert.equal(panel.devices[0].model, 'Test')
  assert.deepEqual(await dispatch('gpu', { name: 'lab' }), { name: 'lab', ...panel })
  assert.deepEqual((await dispatch('gpu')).data.hosts, [])
  await assert.rejects(dispatch('gpu', { name: 'gpu' }), /未授权/)
})
