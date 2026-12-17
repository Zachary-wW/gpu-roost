import { physicalGpuKey, podKey } from './resource-contract.mjs'

const dataFrom = (value) => value?.data ?? value

// A claim can share a canonical conflict key only when a resolved physical GPU
// record and an evidence-backed placement name that same physical device.
// Missing records and unresolved placements deliberately return an unknown
// overlap so later coordination code cannot claim exclusivity it did not prove.
export function resolveClaimTargetOverlap(resources, target) {
  const data = dataFrom(resources)
  if (!data || !Array.isArray(data.physicalGpus) || !Array.isArray(data.placements))
    throw Error('需要已验证的资源快照')

  if (target?.kind === 'host_gpu') {
    const expected = physicalGpuKey(target.hostKey, target.gpuUuid)
    const matches = data.physicalGpus.filter(
      (gpu) => gpu.hostKey === target.hostKey && gpu.gpuUuid?.value === target.gpuUuid,
    )
    const resolved = matches.filter(
      (gpu) => gpu.identity?.state === 'resolved' && gpu.key === expected,
    )
    if (resolved.length === 1) return { state: 'proven', canonicalKey: expected }
    if (matches.length) return { state: 'unknown', reason: 'placement_unresolved' }
    return { state: 'unknown', reason: 'placement_not_observed' }
  }

  if (target?.kind === 'pod_gpu') {
    const key = podKey(target.clusterKey, target.podUid)
    const matches = data.placements.filter(
      (placement) =>
        placement.kind === 'pod_gpu' &&
        placement.podKey === key &&
        placement.containerName === target.containerName &&
        placement.gpuUuid === target.gpuUuid,
    )
    const resolved = new Set(
      data.physicalGpus
        .filter(
          (gpu) =>
            gpu.identity?.state === 'resolved' &&
            gpu.key === physicalGpuKey(gpu.hostKey, gpu.gpuUuid?.value),
        )
        .map((gpu) => gpu.key),
    )
    const proven = new Set(
      matches
        .filter((placement) => placement.association?.state === 'observed')
        .map((placement) => placement.association.physicalGpuKey),
    )
    const exact = [...proven].filter((candidate) => resolved.has(candidate))
    if (exact.length === 1 && proven.size === 1)
      return { state: 'proven', canonicalKey: exact[0] }
    if (proven.size > 1 || matches.length)
      return { state: 'unknown', reason: 'placement_unresolved' }
    return { state: 'unknown', reason: 'placement_not_observed' }
  }

  throw Error('需要 host_gpu 或 pod_gpu 目标')
}

// This is the internal form Phase 5 can consume for an atomic target set. A
// conflict key is present only for targets whose physical overlap is proven.
export function resolveClaimTargetSet(resources, targets) {
  if (!Array.isArray(targets) || targets.length === 0) throw Error('需要至少一个目标')
  const bindings = targets.map((target) => ({
    target,
    overlap: resolveClaimTargetOverlap(resources, target),
  }))
  return {
    bindings,
    canonicalKeys: [
      ...new Set(
        bindings
          .filter((binding) => binding.overlap.state === 'proven')
          .map((binding) => binding.overlap.canonicalKey),
      ),
    ].sort(),
  }
}
