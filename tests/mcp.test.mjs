import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

const script = `
  import { serveMcp } from './src/mcp.mjs'
  await serveMcp(async (op, input) => {
    console.error(op)
    if (input.name === 'blocked') throw Error('denied')
    if (input.name === 'huge') return 'x'.repeat(2 ** 21)
    return { op, input }
  })
`
const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, params })
const call = (id, name, args) => request(id, 'tools/call', { name, arguments: args })
const init = request(0, 'initialize', {
  protocolVersion: '2025-11-25',
  capabilities: {},
  clientInfo: { name: 'test', version: '1' },
})
const ready = request(undefined, 'notifications/initialized')

function exchange(messages, calls = []) {
  const lines = messages.map((m) => (typeof m === 'string' ? m : JSON.stringify(m)))
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('../', import.meta.url),
    input: lines.join('\n') + '\n',
    encoding: 'utf8',
    timeout: 5000,
  })
  assert.equal(child.status, 0, child.error?.message || child.stderr)
  assert.deepEqual(child.stderr.trim().split('\n').filter(Boolean), calls)
  return child.stdout
    .trimEnd()
    .split('\n')
    .map((s) => JSON.parse(s))
}

test('negotiate a version, require initialization, advertise only fleet tools', () => {
  const replies = exchange([
    call(1, 'exec', { name: 'host', argv: ['ls'] }),
    request(2, 'initialize', { ...init.params, protocolVersion: 'unknown' }),
    call(3, 'discover'),
    ready,
    request('list', 'tools/list'),
    request(4, 'ping'),
  ])
  assert.deepEqual(
    replies.map((m) => m.id),
    [1, 2, 3, 'list', 4],
  )
  assert.ok(replies.every((m) => m.jsonrpc === '2.0'))
  assert.ok(replies[0].error && replies[2].error)
  assert.equal(replies[1].result.protocolVersion, '2025-11-25')
  assert.deepEqual(Object.keys(replies[1].result.capabilities), ['tools'])
  assert.equal(replies[1].result.serverInfo.name, 'remote-fleet')
  const { tools } = replies[3].result
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'discover',
    'exec',
    'gpu',
    'jobs',
    'logs',
    'pick',
    'run',
  ])
  for (const { inputSchema } of tools) {
    assert.equal(inputSchema.type, 'object')
    assert.equal(inputSchema.additionalProperties, false)
  }
  assert.deepEqual(replies[4].result, {})
})

test('preserve literal argv, optional fields and request IDs over stdio', () => {
  const argv = ['printf', '%s', '中文\n$(echo no)', '']
  const inputs = {
    discover: undefined,
    gpu: {},
    jobs: { name: 'box' },
    logs: { name: 'box', id: 'j-deadbeef-123' },
    exec: { name: 'box', argv },
    run: { name: 'box', argv, label: '任务' },
    pick: { count: 2, minFree: 4096, maxUtil: 0 },
  }
  const requests = Object.entries(inputs).map(([op, args]) => call(op, op, args))
  const replies = exchange([init, ready, ...requests], Object.keys(inputs))
  assert.equal(replies.length, 1 + requests.length)
  for (const [i, op] of Object.keys(inputs).entries()) {
    const { id, result } = replies[i + 1]
    assert.equal(id, op)
    assert.equal(result.content[0].type, 'text')
    assert.deepEqual(JSON.parse(result.content[0].text), { op, input: inputs[op] ?? {} })
  }
})

test('malformed requests, unknown tools, invalid arguments and notifications never dispatch', () => {
  const bad = [
    ['discover', { extra: true }],
    ['gpu', { name: false }],
    ['jobs', { name: '' }],
    ['exec', { argv: ['ls'] }],
    ['exec', { name: 'box', argv: [] }],
    ['exec', { name: 'box', argv: ['ls', 1] }],
    ['exec', { name: 'box', argv: [''] }],
    ['run', { name: 'box', argv: ['ls'], label: 1 }],
    ['logs', { name: 'box' }],
    ['logs', { name: 'box', id: '../x' }],
    ['exec', { name: 'box', argv: ['ls', '\0'] }],
    ['pick', { count: 1.5 }],
    ['pick', { minFree: -1 }],
    ['pick', { maxUtil: 101 }],
    ['discover', JSON.parse('{"__proto__":{}}')],
  ]
  const replies = exchange([
    init,
    ready,
    call(undefined, 'exec', { name: 'box', argv: ['ls'] }),
    '{',
    [],
    request(1, 'shell'),
    call(2, 'constructor'),
    call(3, 'gpu', null),
    ...bad.map(([op, args], i) => call(i + 4, op, args)),
  ])
  assert.deepEqual(
    replies.slice(1, 6).map((m) => m.error.code),
    [-32700, -32600, -32601, -32602, -32602],
  )
  assert.equal(replies.length, 6 + bad.length)
  for (const m of replies.slice(6)) assert.equal(m.result.isError, true)
})

test('discard oversized frames, bound output and recover after denial', () => {
  const replies = exchange(
    [
      init,
      ready,
      ' '.repeat(128 * 1024) + JSON.stringify(call(1, 'discover')),
      call(2, 'jobs', { name: 'blocked' }),
      call(3, 'gpu', { name: 'huge' }),
      call(4, 'discover'),
    ],
    ['jobs', 'gpu', 'discover'],
  )
  assert.deepEqual(
    replies.map((m) => m.id),
    [0, null, 2, 3, 4],
  )
  assert.ok(replies[1].error)
  assert.deepEqual(replies[2].result, { isError: true, content: [{ type: 'text', text: 'denied' }] })
  assert.equal(replies[3].result.isError, true)
  assert.equal(JSON.parse(replies[4].result.content[0].text).op, 'discover')
})

test('malformed handshake and mixed request/response envelopes cannot invoke a tool', () => {
  const replies = exchange(
    [
      request(1, 'initialize', {}),
      ready,
      call(2, 'discover'),
      init,
      ready,
      { ...call(3, 'exec', { name: 'box', argv: ['ls'] }), result: {} },
      call(4, 'discover'),
    ],
    ['discover'],
  )
  assert.equal(replies[0].error.code, -32602)
  assert.ok(replies[1].error)
  assert.equal(replies[3].error.code, -32600)
  assert.equal(replies[4].id, 4)
})
