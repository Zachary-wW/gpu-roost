import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { dir, lookup, readRegistry } from './registry.mjs'
import * as transport from './transport.mjs'

const query = [
  'nvidia-smi',
  '--query-gpu=uuid,index,name,memory.used,memory.total,utilization.gpu',
  '--format=csv,noheader,nounits',
]
const file = join(dir, 'gpu-leases.json')
const key = (gpu) => gpu.uuid.toLowerCase()
const free = (gpu) => gpu.total - gpu.used
const gpuId = /^GPU-[a-f0-9]+(?:-[a-f0-9]+)*$/i
const integer = (n, min, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(n) && n >= min && n <= max

function parse(text) {
  if (!text.trim()) return []
  return text
    .trim()
    .split('\n')
    .map((line) => {
      const [uuid, index, model, used, total, util, extra] = line.split(',').map((s) => s.trim())
      if (
        extra !== undefined ||
        !gpuId.test(uuid) ||
        !model ||
        ![index, used, total, util].every((s) => /^\d+$/.test(s) && Number.isSafeInteger(+s)) ||
        +total === 0 ||
        +used > +total ||
        +util > 100
      )
        throw Error('无法解析 nvidia-smi 输出，请检查显存和利用率')
      return { uuid, index: +index, model, used: +used, total: +total, util: +util }
    })
}

export async function scanGpu(rows, signal, inventory = readRegistry(), remote = transport) {
  const results = []
  const pending = rows.entries()
  async function scanNext() {
    for (const [i, { name, active }] of pending) {
      signal?.throwIfAborted()
      try {
        if (!active) throw Error('目标未连接')
        const { host, item } = lookup(name, inventory)
        const cmd = transport.command({ ...item, cwd: '' }, query)
        const output = await remote.capture(await remote.route(host), cmd, signal)
        results[i] = { name, gpus: parse(output) }
      } catch (e) {
        results[i] = { name, gpus: [], error: e.message }
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, scanNext))
  signal?.throwIfAborted()
  const held = reservations(readLeases())
  for (const { gpus } of results)
    for (const gpu of gpus) if (held.has(key(gpu))) gpu.reservedUntil = held.get(key(gpu))
  return results
}

function readLeases() {
  let leases
  try {
    leases = JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    if (e.code === 'ENOENT') return []
    throw Error('无法读取本机 GPU 预留记录')
  }
  const validLease = (l) =>
    typeof l?.token === 'string' &&
    l.token.length > 0 &&
    integer(l.expiresAt, 1) &&
    Array.isArray(l.uuids) &&
    l.uuids.length &&
    l.uuids.every((id) => typeof id === 'string' && gpuId.test(id))
  if (!Array.isArray(leases) || !leases.every(validLease)) throw Error('GPU 预留文件格式错误')
  const now = Date.now()
  return leases.filter((l) => l.expiresAt > now)
}

function reservations(leases) {
  const held = new Map()
  for (const { uuids, expiresAt } of leases)
    for (const id of uuids) held.set(id.toLowerCase(), expiresAt)
  return held
}

function choose(snapshot, { count = 1, minFree = 0, maxUtil = 10 }, held) {
  if (!integer(count, 1, 64) || !integer(minFree, 0) || !integer(maxUtil, 0, 100))
    throw Error('GPU 数量应为 1 到 64，空闲显存应为非负整数 MiB，利用率应为 0 到 100')
  const now = Date.now()
  let best = null
  let capacity = -1
  let load = Infinity
  for (const row of snapshot) {
    if (row.error) continue
    const candidates = row.gpus
      .filter(
        (g) =>
          gpuId.test(g.uuid) &&
          !held.has(key(g)) &&
          !(g.reservedUntil > now) &&
          free(g) > 0 &&
          free(g) >= minFree &&
          g.util <= maxUtil,
      )
      .sort((a, b) => free(b) - free(a) || a.util - b.util || a.index - b.index)
    const gpus = []
    for (const g of candidates) {
      if (gpus.some((x) => key(x) === key(g) || x.index === g.index)) continue
      gpus.push(g)
      if (gpus.length === count) break
    }
    if (gpus.length !== count) continue
    const space = gpus.reduce((sum, g) => sum + free(g), 0)
    const util = gpus.reduce((sum, g) => sum + g.util, 0)
    if (space > capacity || (space === capacity && util < load)) {
      best = { name: row.name, gpus }
      capacity = space
      load = util
    }
  }
  return best
}

export function pickGpu(snapshot, options = {}) {
  return choose(snapshot, options, reservations(readLeases()))
}

async function updateLocalLeases(change) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lock = file + '.lock'
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
      break
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      if (attempt >= 100) throw Error('GPU 预留正在更新，请稍后重试或检查 gpu-leases.json.lock')
      await delay(10)
    }
  }
  const tmp = file + '.' + randomUUID()
  try {
    const leases = readLeases()
    const result = change(leases)
    writeFileSync(tmp, JSON.stringify(leases), { flag: 'wx', mode: 0o600 })
    renameSync(tmp, file)
    return result
  } finally {
    rmSync(lock, { force: true })
    rmSync(tmp, { force: true })
  }
}

export function checkDuration(minutes = 30) {
  if (!integer(minutes, 1, 1440)) throw Error('GPU 预留时长应为 1 到 1440 分钟的整数')
}
export async function reserveGpu(snapshot, { minutes = 30, ...options } = {}) {
  checkDuration(minutes)
  return updateLocalLeases((leases) => {
    const choice = choose(snapshot, options, reservations(leases))
    if (!choice) return null
    const token = randomUUID()
    const expiresAt = Date.now() + minutes * 60000
    leases.push({ token, expiresAt, uuids: choice.gpus.map(key) })
    return { ...choice, token, expiresAt }
  })
}

export async function releaseGpu(token) {
  return updateLocalLeases((leases) => {
    const index = leases.findIndex((l) => l.token === token)
    if (index < 0) return false
    leases.splice(index, 1)
    return true
  })
}
