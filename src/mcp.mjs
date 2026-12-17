import { isUtf8 } from 'node:buffer'
import { pipeline } from 'node:stream/promises'
import { readFileSync } from 'node:fs'

const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const name = { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$' }
const argv = {
  type: 'array',
  items: { type: 'string' },
  minItems: 1,
  description: '首项是远端可执行文件，后续各项是独立参数。',
}

function tool(name, description, properties, required = []) {
  const inputSchema = { type: 'object', properties, required, additionalProperties: false }
  return { name, description, inputSchema }
}

const tools = [
  tool('discover', '列出可用的远端目标。', {}),
  tool('gpu', '指定 Docker 或 Pod 名称时只返回容器可见设备。省略名称时仅查询已授权主机。', { name }),
  tool('jobs', '列出指定目标或全部可用目标的后台任务。', { name }),
  tool(
    'logs',
    '读取远端后台任务的末尾日志。',
    {
      name,
      id: { type: 'string', pattern: '^j-[0-9a-f]{8}-[0-9a-f]{3}$' },
    },
    ['name', 'id'],
  ),
  tool('exec', '在指定远端目标执行允许的命令，等待结果。', { name, argv }, ['name', 'argv']),
  tool(
    'run',
    '在指定远端目标启动允许的后台任务。',
    {
      name,
      argv,
      label: { type: 'string' },
    },
    ['name', 'argv'],
  ),
  tool('claims_list', '列出本地 claim authority 的记录，不含 capability。支持 owner、targetKey、state 过滤。', {
    owner: { type: 'object' }, targetKey: { type: 'string' }, state: { type: 'string', enum: ['active', 'expired', 'released'] },
  }),
  tool('claims_get', '读取一个 claim 的公开记录，不含 capability。', { claimId: { type: 'string' } }, ['claimId']),
  tool('claims_acquire', '显式申请一组 host_gpu 或 pod_gpu 目标。所有目标重叠必须被证明，成功时返回一次性 capability。', {
    targets: { type: 'array', items: { type: 'object' }, minItems: 1 }, durationMs: { type: 'integer', minimum: 1 }, purpose: { type: 'object' },
    ownerLabels: { type: 'object' }, idempotencyKey: { type: 'string' },
  }, ['targets', 'durationMs', 'purpose', 'idempotencyKey']),
  tool('claims_renew', '用 claim capability 和当前 generation 显式续期；不会复活过期 claim。', {
    claimId: { type: 'string' }, capability: { type: 'string' }, expectedGeneration: { type: 'integer', minimum: 1 },
    durationMs: { type: 'integer', minimum: 1 }, purpose: { type: 'object' }, idempotencyKey: { type: 'string' },
  }, ['claimId', 'capability', 'expectedGeneration', 'durationMs', 'purpose', 'idempotencyKey']),
  tool('claims_release', '用 claim capability 和 generation 释放 claim。', {
    claimId: { type: 'string' }, capability: { type: 'string' }, expectedGeneration: { type: 'integer', minimum: 1 },
    durationMs: { type: 'integer', minimum: 1 }, purpose: { type: 'object' }, idempotencyKey: { type: 'string' },
  }, ['claimId', 'capability', 'expectedGeneration', 'durationMs', 'purpose', 'idempotencyKey']),
]

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const string = (v) => typeof v === 'string' && !v.includes('\0') && v.isWellFormed()

function valid(value, schema) {
  if (schema.type === 'string')
    return string(value) && (!schema.pattern || new RegExp(schema.pattern).test(value)) && (!schema.enum || schema.enum.includes(value))
  if (schema.type === 'integer')
    return (
      Number.isSafeInteger(value) && value >= schema.minimum && value <= (schema.maximum ?? Infinity)
    )
  if (schema.type === 'array') {
    if (!Array.isArray(value) || !schema.items || value.length < (schema.minItems ?? 0)) return false
    if (schema.items?.type === 'string') return value.every(string) && (!schema.minItems || value.length >= schema.minItems)
    return value.every(object)
  }
  if (schema.type === 'object') return value === null || (typeof value === 'object' && !Array.isArray(value))
  return false
}

const error = (code, message) => ({ error: { code, message } })
const failure = (text) => ({ result: { isError: true, content: [{ type: 'text', text }] } })

async function call(dispatch, { name, arguments: input = {} }) {
  const tool = tools.find((t) => t.name === name)
  if (!tool || !object(input)) return error(-32602, 'Unknown tool or invalid arguments object')
  const { properties, required } = tool.inputSchema
  for (const key of required) {
    if (!Object.hasOwn(input, key)) return failure('缺少参数 ' + key)
  }
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(properties, key) || !valid(value, properties[key]))
      return failure('参数无效 ' + key.slice(0, 64))
  }
  try {
    const text = JSON.stringify(await dispatch(name, input))
    if (Buffer.byteLength(text) > 1024 * 1024) return failure('结果超过 1 MiB，请缩小查询范围。')
    return { result: { content: [{ type: 'text', text }] } }
  } catch (e) {
    return failure(e instanceof Error ? e.message.slice(0, 4096) : '操作失败')
  }
}

function reply(id, body) {
  return JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n'
}

async function* frames(source) {
  const frame = Buffer.alloc(64 * 1024)
  let lineBytes = 0
  for await (const chunk of source) {
    let offset = 0
    while (offset < chunk.length) {
      const end = chunk.indexOf(10, offset)
      const stop = end === -1 ? chunk.length : end
      if (lineBytes + stop - offset <= frame.length) chunk.copy(frame, lineBytes, offset, stop)
      lineBytes += stop - offset
      if (end === -1) break
      yield lineBytes > frame.length ? null : frame.subarray(0, lineBytes)
      lineBytes = 0
      offset = end + 1
    }
  }
}

export async function serveMcp(dispatch) {
  let phase = 'new'
  async function handle({ method, params = {} }) {
    if (!object(params)) return error(-32602, 'Invalid params')
    if (method === 'ping') return { result: {} }
    if (method === 'initialize') {
      if (phase !== 'new') return error(-32600, 'Already initialized')
      const { protocolVersion, clientInfo, capabilities } = params
      if (
        !string(protocolVersion) ||
        !object(capabilities) ||
        !string(clientInfo?.name) ||
        !string(clientInfo?.version)
      )
        return error(-32602, 'Invalid initialization params')
      phase = 'negotiated'
      return {
        result: {
          protocolVersion: versions.includes(protocolVersion) ? protocolVersion : versions[0],
          serverInfo: { name: manifest.id, version: manifest.version },
          capabilities: { tools: {} },
          instructions:
            'Call discover first. Use only returned targets. Confirm the target before exec or run. Never retry an uncertain launch without checking jobs.',
        },
      }
    }
    if (phase !== 'ready') return error(-32002, 'Server not initialized')
    if (method === 'tools/list') return { result: { tools } }
    if (method === 'tools/call') return call(dispatch, params)
    return error(-32601, 'Method not found')
  }

  async function* replies(source) {
    for await (const frame of frames(source)) {
      let msg
      try {
        if (!frame || !isUtf8(frame)) throw Error()
        msg = JSON.parse(frame.toString())
      } catch {
        yield reply(null, error(-32700, 'Invalid or oversized JSON'))
        continue
      }
      if (
        msg?.jsonrpc !== '2.0' ||
        typeof msg.method !== 'string' ||
        'result' in msg ||
        'error' in msg ||
        !(msg.id === undefined || string(msg.id) || Number.isSafeInteger(msg.id))
      ) {
        yield reply(null, error(-32600, 'Invalid request'))
        continue
      }
      if (msg.id === undefined) {
        if (
          phase === 'negotiated' &&
          msg.method === 'notifications/initialized' &&
          (msg.params === undefined || object(msg.params))
        )
          phase = 'ready'
        continue
      }
      yield reply(msg.id, await handle(msg))
    }
  }
  await pipeline(process.stdin, replies, process.stdout, { end: false })
}
