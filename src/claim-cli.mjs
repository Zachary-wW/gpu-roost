import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { collectHostGpuSnapshot } from './host-gpu.mjs'
import { defaultClaimDatabase, MAX_DURATION_MS } from './claims.mjs'
import { createClaimService } from './claim-service.mjs'

function parseOptions(args) {
  const options = new Map()
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]
    if (
      !['--gpus', '--duration', '--purpose', '--interruptible'].includes(flag) ||
      options.has(flag) ||
      !args[i + 1]?.trim()
    )
      throw Error('请检查申请参数：' + flag)
    options.set(flag, args[i + 1])
  }
  const gpus = options.get('--gpus')?.split(',') || []
  if (
    !gpus.length ||
    gpus.length > 256 ||
    !gpus.every((id) => /^(0|[1-9]\d{0,8})$/.test(id)) ||
    new Set(gpus).size !== gpus.length
  )
    throw Error('--gpus 请填写不重复的设备编号，例如 0,1')
  const duration = /^([1-9]\d*)([smhd])$/.exec(options.get('--duration'))
  const durationMs =
    duration && Number(duration[1]) * { s: 1000, m: 60000, h: 3600000, d: 86400000 }[duration[2]]
  if (!durationMs || durationMs > MAX_DURATION_MS)
    throw Error('--duration 请填写时长，例如 30m 或 2h，最长 90 天')
  const displayText = options.get('--purpose')?.trim()
  if (!displayText || displayText.length > 512) throw Error('--purpose 请填写用途，最多 512 字符')
  const interruptible = options.get('--interruptible') ?? 'false'
  if (!['true', 'false'].includes(interruptible)) throw Error('--interruptible 使用 true 或 false')
  return {
    indices: gpus.map(Number),
    durationMs,
    purpose: { displayText, interruptible: interruptible === 'true' },
  }
}

function selectDevices(snapshot, name, indices) {
  const hosts = snapshot.data.hosts.filter((host) => host.connectionRefs.includes(name))
  if (hosts.length !== 1 || snapshot.freshness.state !== 'current')
    throw Error('无法确认当前主机和 GPU 状态')
  const hostKey = hosts[0].key
  return indices.map((index) => {
    const candidates = snapshot.data.physicalGpus.filter(
      (g) => g.hostKey === hostKey && g.gpuIndex.state === 'value' && g.gpuIndex.value === index,
    )
    const gpu = candidates[0]
    if (
      candidates.length !== 1 ||
      gpu.identity.state !== 'resolved' ||
      !gpu.key ||
      gpu.gpuUuid.state !== 'value'
    )
      throw Error('无法唯一确认 GPU ' + index)
    return { kind: 'host_gpu', hostKey, gpuUuid: gpu.gpuUuid.value }
  })
}

export async function quickClaim(
  op,
  name,
  args,
  { rows, env = process.env, collect = collectHostGpuSnapshot },
) {
  const dir = defaultClaimDatabase(env) + '.receipts'
  if (op === 'release') {
    if (args.length || !/^claim-[a-f0-9-]{36}$/.test(name))
      throw Error('用法：gpu-roost release CLAIM_ID')
    const file = join(dir, name)
    let receipt
    try {
      receipt = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      throw Error('找不到本地申请凭据，请使用原申请方式释放')
    }
    const result = await createClaimService({ rows, env }).dispatch('release', {
      ...receipt,
      claimId: name,
      idempotencyKey: randomUUID(),
    })
    if (result.status === 'released' || result.error?.code === 'expired') unlinkSync(file)
    return result
  }
  const { indices, durationMs, purpose } = parseOptions(args)
  if (!rows.some((r) => r.name === name && r.kind === 'host'))
    throw Error('请选择已保存的 SSH 主机，不支持容器编号')
  const snapshot = await collect(rows, { references: [name], processDetails: false })
  const targets = selectDevices(snapshot, name, indices)
  const service = createClaimService({ rows, env, resources: async () => snapshot })
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))) {
    throw Error('申请凭据目录必须由当前用户独享')
  }
  const { capability, ...result } = await service.dispatch('acquire', {
    targets,
    durationMs,
    purpose,
    idempotencyKey: randomUUID(),
  })
  if (result.status === 'acquired') {
    const claimId = result.claim.claimId
    const receipt = { expectedGeneration: result.claim.generation, capability, purpose, durationMs }
    try {
      writeFileSync(join(dir, claimId), JSON.stringify(receipt), { flag: 'wx', mode: 0o600 })
    } catch (error) {
      await service.dispatch('release', { ...receipt, claimId, idempotencyKey: randomUUID() })
      throw error
    }
  }
  return result
}
