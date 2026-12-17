import { collectResourceSnapshot } from './resource-read.mjs'
import { createClaimAuthority, defaultClaimDatabase, principalFromEnvironment } from './claims.mjs'

// The adapters below share this operation boundary. Permission checks use the
// same authenticated registry grants as exec/run; a claim grant never comes
// from a device utilization reading.
export function createClaimService({
  rows,
  allowed = rows,
  env = process.env,
  database,
  collect = collectResourceSnapshot,
  clock,
  resources,
} = {}) {
  const service = {
    async dispatch(operation, input = {}) {
      const authority = createClaimAuthority({
        database: database || defaultClaimDatabase(env),
        clock,
        resources:
          resources || (async () => collect(rows, { references: allowed.map((row) => row.name) })),
      })
      try {
        if (operation === 'list') return authority.list(input, principalFromEnvironment(env))
        if (operation === 'get') return authority.get(input.claimId, principalFromEnvironment(env))
        if (operation === 'acquire' || operation === 'renew' || operation === 'release')
          return await authority[operation](input, principalFromEnvironment(env))
        throw Error('不支持的 claim 操作')
      } finally {
        authority.close()
      }
    },
  }
  return service
}

export function parseClaimFlags(args) {
  const fields = new Map([
    ['--capability', 'capability'],
    ['--target', 'targets'],
    ['--duration-ms', 'durationMs'],
    ['--purpose', 'purpose'],
    ['--interruptible', 'interruptible'],
    ['--idempotency', 'idempotencyKey'],
    ['--claim', 'claimId'],
    ['--generation', 'expectedGeneration'],
    ['--owner-label', 'label'],
    ['--state', 'state'],
    ['--owner', 'owner'],
    ['--target-key', 'targetKey'],
  ])
  const result = { purpose: {} }
  for (let i = 0; i < args.length; i += 2) {
    const key = fields.get(args[i])
    const value = args[i + 1]
    if (!key || value === undefined) throw Error('claim 参数需要成对、唯一的选项和值')
    if (key === 'targets') {
      result.targets ||= []
      result.targets.push(JSON.parse(value))
    } else if (key === 'label') {
      const at = value.indexOf('=')
      if (at < 1) throw Error('--owner-label 使用 key=value')
      result.ownerLabels ||= {}
      result.ownerLabels[value.slice(0, at)] = value.slice(at + 1)
    } else if (key === 'purpose') result.purpose.displayText = value
    else if (key === 'interruptible') {
      if (!['true', 'false'].includes(value)) throw Error('--interruptible 使用 true 或 false')
      result.purpose.interruptible = value === 'true'
    } else result[key] = /^(durationMs|expectedGeneration)$/.test(key) ? Number(value) : value
  }
  return result
}

// Never substitute an authorized container for a grant on the whole host.
// Filter registry rows *before* any collector can traverse parent connections.
export async function dispatchScopedClaim(
  operation,
  input,
  { rows, allowed, env = process.env, snapshotFor = scopedSnapshot },
) {
  const read = operation === 'list' || operation === 'get'
  const permits = (r) => r.grant?.access === 'execute' || (read && r.grant?.access === 'read')
  const hosts = allowed.filter((r) => r.kind === 'host' && permits(r))
  if (!hosts.length) throw Error('需要对目标 SSH 主机授权才能访问 GPU 申请')
  const pods = allowed.filter((r) => r.kind === 'pod' && permits(r))
  const clusters = rows.filter(
    (r) =>
      r.kind === 'cluster' &&
      hosts.some((h) => h.name === r.parent) &&
      pods.some((p) => p.parent === r.name),
  )
  const pinned = pods.filter((p) => clusters.some((c) => c.name === p.parent))
  const probePodDevices =
    operation === 'acquire' &&
    Array.isArray(input.targets) &&
    input.targets.some((t) => t?.kind === 'pod_gpu')
  const snapshot = await snapshotFor(hosts, clusters, pinned, probePodDevices)
  if (operation === 'acquire' && snapshot.freshness.state !== 'current')
    throw Error('无法确认当前 GPU 状态')
  const visible = (target) => {
    if (target.kind === 'host_gpu') {
      return snapshot.data.hosts.some(
        (h) =>
          h.key === target.hostKey &&
          h.connectionRefs.some((name) => hosts.some((grant) => grant.name === name)),
      )
    }
    if (target.kind === 'pod_gpu') {
      return (
        pinned.some((p) => p.uid === target.podUid && p.container === target.containerName) &&
        snapshot.data.pods.some(
          (p) =>
            p.uid === target.podUid &&
            p.clusterKey === target.clusterKey &&
            p.containers.some((c) => c.name === target.containerName),
        )
      )
    }
    return false
  }
  const inScope = (claim) => claim.targets?.every((b) => visible(b.target))
  const service = createClaimService({ rows, env, resources: async () => snapshot })
  if (operation === 'list') {
    const result = await service.dispatch(operation, input)
    return { ...result, claims: result.claims.filter(inScope) }
  }
  if (operation === 'acquire') {
    if (!Array.isArray(input.targets) || input.targets.some((t) => !t || !visible(t)))
      throw Error('目标未授权或不可验证')
  } else {
    const claim = await service.dispatch('get', { claimId: input.claimId })
    if (!inScope(claim)) return { error: { code: 'not_found', message: '申请不存在或不可访问' } }
    if (operation === 'get') return claim
  }
  const result = await service.dispatch(operation, input)
  if (result.conflicts) {
    return {
      ...result,
      conflicts: result.conflicts.map((c) =>
        inScope(c.claim) ? c : { canonicalKey: c.canonicalKey, overlap: c.overlap },
      ),
    }
  }
  return result
}

async function scopedSnapshot(hosts, clusters, pods, probePodDevices) {
  const { collectHostGpuSnapshot } = await import('./host-gpu.mjs')
  const hostSnapshot = await collectHostGpuSnapshot(hosts, { processDetails: false })
  if (!pods.length) return hostSnapshot
  return collectResourceSnapshot([...hosts, ...clusters, ...pods], {
    hostSnapshot,
    pinnedOnly: true,
    probePodDevices,
  })
}
