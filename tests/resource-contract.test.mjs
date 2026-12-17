import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  ResourceContractError,
  clusterKey,
  containerKey,
  hostKey,
  parseActionPreview,
  parseActionPreviewJson,
  parseActionTarget,
  parseClaimRecord,
  parseResourceSnapshot,
  parseResourceSnapshotJson,
  physicalGpuKey,
  podKey,
  processKey,
  stringifyClaimRecord,
  stringifyActionPreview,
  stringifyResourceSnapshot,
} from '../src/resource-contract.mjs'

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/resource-contract.json', import.meta.url), 'utf8'),
)
const fresh = () => structuredClone(fixture)
const rejects = (run, pattern) =>
  assert.throws(
    run,
    (error) => error instanceof ResourceContractError && pattern.test(error.message),
  )

test('stable identities distinguish host, Pod instance, and process instance', () => {
  const hostA = hostKey('machine-a')
  const hostB = hostKey('machine-b')
  const cluster = clusterKey('issuer.example.test', 'https://api.example.test')
  const uuid = 'GPU-11111111-1111-1111-1111-111111111111'
  assert.notEqual(physicalGpuKey(hostA, uuid), physicalGpuKey(hostB, uuid))
  assert.notEqual(podKey(cluster, 'uid-1'), podKey(cluster, 'uid-2'))

  const first = processKey(hostA, 101, '111', 'pid:ns-1')
  const reused = processKey(hostA, 101, '222', 'pid:ns-1')
  assert.notEqual(first, reused)

  const pod = podKey(cluster, 'uid-1')
  assert.notEqual(
    containerKey(pod, 'train', 'container-instance-1'),
    containerKey(pod, 'train', 'container-instance-2'),
  )
})

test('the serialized read model round-trips through the untrusted-data boundary', () => {
  const serialized = stringifyResourceSnapshot(fixture)
  const parsed = parseResourceSnapshotJson(serialized)
  assert.deepEqual(parsed, parseResourceSnapshot(fixture))
  assert.equal(stringifyResourceSnapshot(parsed), serialized)
  assert.equal(JSON.stringify(parsed), serialized)

  const reordered = Object.fromEntries(Object.entries(fixture).reverse())
  assert.equal(stringifyResourceSnapshot(reordered), serialized)
  assert.equal(parseResourceSnapshot(fixture).schemaVersion, 1)
  rejects(() => parseResourceSnapshotJson('{'), /invalid JSON/)
})

test('observed values, including empty collections, remain distinct from unknown reads', () => {
  const complete = fresh()
  complete.data.physicalGpus = []
  complete.data.pods = []
  complete.data.dockerContainers = []
  complete.data.placements = []
  complete.data.processes = []
  complete.data.claims = []
  const observedEmpty = parseResourceSnapshot(complete)
  assert.deepEqual(observedEmpty.data.physicalGpus, [])
  assert.equal(observedEmpty.coverage.state, 'complete')
  assert.equal(observedEmpty.coverage.omissions.length, 0)

  const unavailable = fresh()
  unavailable.data.hosts = []
  unavailable.data.physicalGpus = []
  unavailable.data.pods = []
  unavailable.data.dockerContainers = []
  unavailable.data.placements = []
  unavailable.data.processes = []
  unavailable.data.claims = []
  unavailable.data.capabilities = [
    {
      capability: 'gpu_telemetry',
      state: 'unavailable',
      reason: 'transport_error',
      observedAt: '2026-12-17T01:00:00.000Z',
    },
  ]
  unavailable.coverage = {
    state: 'unavailable',
    requestedScopes: ['fleet'],
    completedScopes: [],
    omissions: [
      {
        scope: 'fleet',
        reason: 'transport_error',
        attemptId: 'attempt:fleet-1',
      },
    ],
  }
  unavailable.attempts[0].outcome = 'failed'
  unavailable.attempts[0].error = {
    reason: 'transport_error',
    message: 'host unreachable',
    retriable: true,
  }
  const observedUnavailable = parseResourceSnapshot(unavailable)
  assert.equal(observedUnavailable.data.physicalGpus.length, 0)
  assert.equal(observedUnavailable.coverage.state, 'unavailable')
  assert.deepEqual(observedUnavailable.coverage.completedScopes, [])
  assert.equal(observedUnavailable.data.capabilities[0].reason, 'transport_error')

  const partial = fresh()
  partial.coverage = {
    state: 'partial',
    requestedScopes: ['fleet', 'gpu_processes'],
    completedScopes: ['fleet'],
    omissions: [
      {
        scope: 'gpu_processes',
        reason: 'permission_denied',
        attemptId: 'attempt:process-1',
      },
    ],
  }
  partial.attempts.push({
    attemptId: 'attempt:process-1',
    scope: 'gpu_processes',
    source: 'procfs@1',
    startedAt: '2026-12-17T01:00:00.000Z',
    completedAt: '2026-12-17T01:01:00.000Z',
    outcome: 'failed',
    error: {
      reason: 'permission_denied',
      message: 'process namespace denied',
      retriable: false,
    },
  })
  partial.data.capabilities.find((row) => row.capability === 'gpu_processes').state = 'unavailable'
  partial.data.capabilities.find((row) => row.capability === 'gpu_processes').reason =
    'permission_denied'
  partial.data.processes[2].command = {
    state: 'unknown',
    reason: 'permission_denied',
    observedAt: '2026-12-17T01:00:00.000Z',
    source: 'procfs@1',
  }
  partial.freshness.state = 'stale'
  const parsed = parseResourceSnapshot(partial)
  assert.equal(parsed.coverage.state, 'partial')
  assert.equal(parsed.freshness.state, 'stale')
  assert.equal(parsed.data.processes[2].command.state, 'unknown')
  assert.notDeepEqual(parsed.data.processes[2].command, { state: 'value', value: [] })

  const observedEmpties = fresh()
  observedEmpties.data.pods[0].workloadRefs = {
    state: 'value',
    value: [],
    observedAt: '2026-12-17T01:00:00.000Z',
    source: 'kubernetes@1',
  }
  observedEmpties.data.processes[0].gpuBindings = {
    state: 'value',
    value: [],
    observedAt: '2026-12-17T01:00:00.000Z',
    source: 'nvidia-smi@1',
  }
  const measuredEmpty = parseResourceSnapshot(observedEmpties)
  assert.deepEqual(measuredEmpty.data.pods[0].workloadRefs.value, [])
  assert.deepEqual(measuredEmpty.data.processes[0].gpuBindings.value, [])
})

test('duplicate hardware identity stays unresolved instead of entering the exact count', () => {
  const invalid = fresh()
  invalid.data.physicalGpus.push({
    ...structuredClone(invalid.data.physicalGpus[0]),
    key: null,
    identity: { state: 'unresolved', reason: 'duplicate' },
  })
  rejects(() => parseResourceSnapshot(invalid), /duplicated hardware UUID/)

  const duplicate = fresh()
  for (const gpu of duplicate.data.physicalGpus.filter(
    (row) => row.gpuUuid.value === 'GPU-11111111-1111-1111-1111-111111111111',
  )) {
    gpu.key = null
    gpu.identity = { state: 'unresolved', reason: 'duplicate' }
  }
  duplicate.data.physicalGpus.push({
    ...structuredClone(duplicate.data.physicalGpus[0]),
    gpuIndex: {
      state: 'value',
      value: 2,
      observedAt: '2026-12-17T01:00:00.000Z',
      source: 'nvidia-smi@1',
    },
  })
  duplicate.data.placements = []
  duplicate.data.processes = []
  duplicate.data.claims = []
  const parsed = parseResourceSnapshot(duplicate)
  const unresolved = parsed.data.physicalGpus.filter(
    (row) => row.gpuUuid.value === 'GPU-11111111-1111-1111-1111-111111111111',
  )
  assert.equal(unresolved.length, 2)
  assert.ok(unresolved.every((row) => row.key === null && row.identity.state === 'unresolved'))
})

test('Pod replacement changes the key and leaves an old UID claim on the old instance', () => {
  const cluster = fixture.data.pods[0].clusterKey
  const replacementUid = 'uid-new-2'
  const replacementPod = podKey(cluster, replacementUid)
  const replacementContainer = containerKey(replacementPod, 'train', 'container-instance-2')
  const replacement = fresh()
  replacement.data.pods[0].uid = replacementUid
  replacement.data.pods[0].key = replacementPod
  replacement.data.pods[0].containers[0].instanceId.value = 'container-instance-2'
  replacement.data.pods[0].containers[0].key = replacementContainer
  replacement.data.placements[0].podKey = replacementPod
  const oldUidBinding = replacement.data.claims[0].targets[1]
  assert.equal(oldUidBinding.target.podUid, 'uid-new-1')
  oldUidBinding.overlap = { state: 'unknown', reason: 'placement_not_observed' }

  const parsed = parseResourceSnapshot(replacement)
  assert.equal(parsed.data.pods[0].uid, replacementUid)
  assert.notEqual(parsed.data.pods[0].key, podKey(cluster, 'uid-new-1'))
  assert.equal(parsed.data.claims[0].targets[1].target.podUid, 'uid-new-1')
  assert.equal(parsed.data.claims[0].targets[1].overlap.state, 'unknown')
})

test('Docker placement belongs to its host and never creates another physical GPU', () => {
  const parsed = parseResourceSnapshot(fresh())
  const docker = parsed.data.dockerContainers[0]
  const placement = parsed.data.placements.find((row) => row.kind === 'docker_gpu')
  assert.equal(docker.hostKey, parsed.data.hosts[0].key)
  assert.equal(placement.hostKey, docker.hostKey)
  assert.equal(placement.dockerContainerKey, docker.key)
  assert.equal(parsed.data.physicalGpus.length, 2)
  assert.ok(
    parsed.data.physicalGpus.some((row) => row.key === placement.association.physicalGpuKey),
  )
})

test('PID reuse and attribution evidence remain separate facts', () => {
  const parsed = parseResourceSnapshot(fresh())
  const [known, workloadOnly, unknown] = parsed.data.processes
  assert.equal(known.identity.pid, workloadOnly.identity.pid)
  assert.equal(known.identity.pidNamespace, workloadOnly.identity.pidNamespace)
  assert.notEqual(known.identity.startTicks, workloadOnly.identity.startTicks)
  assert.notEqual(known.key, workloadOnly.key)
  assert.equal(known.attribution.state, 'known')
  assert.equal(workloadOnly.attribution.state, 'workload_only')
  assert.equal(unknown.attribution.state, 'unknown')
  assert.deepEqual(unknown.attribution.observedLabels, ['task:task-7'])

  const labelOnly = fresh()
  labelOnly.data.processes[0].attribution = {
    state: 'known',
    task: labelOnly.data.processes[0].attribution.task,
    evidence: ['launch_record'],
  }
  rejects(() => parseResourceSnapshot(labelOnly), /matching process identity/)

  const badKey = fresh()
  badKey.data.processes[0].identity.startTicks = '999'
  rejects(() => parseResourceSnapshot(badKey), /process instance identity/)
})

test('claims are atomic target sets with generations, expiry, and explicit unknown overlap', () => {
  const parsed = parseResourceSnapshot(fresh())
  const [active, expired, released, unknown] = parsed.data.claims
  assert.equal(active.targets.length, 2)
  assert.equal(active.canonicalKeys.length, 1)
  assert.equal(active.generation, 2)
  assert.ok(active.lastRenewedFrom)
  assert.equal(expired.state, 'expired')
  assert.equal(released.state, 'released')
  assert.equal(unknown.targets[0].overlap.state, 'unknown')
  assert.deepEqual(unknown.canonicalKeys, [])

  const expiredWhileActive = fresh()
  expiredWhileActive.data.claims[0].expiresAt = '2026-12-17T01:04:00.000Z'
  rejects(() => parseResourceSnapshot(expiredWhileActive), /active claim has expired/)

  const missingCursor = fresh()
  missingCursor.data.claims[0].generation = 3
  delete missingCursor.data.claims[0].lastRenewedFrom
  rejects(() => parseResourceSnapshot(missingCursor), /previous observation cursor/)

  const conflicting = fresh()
  const claim = conflicting.data.claims[1]
  claim.state = 'active'
  claim.expiresAt = '2026-12-17T01:20:00.000Z'
  claim.targets[0].target.gpuUuid = 'GPU-11111111-1111-1111-1111-111111111111'
  claim.targets[0].overlap.canonicalKey =
    'gpu:0ae2f0ee08998d66f78e0e186c139736ca3e5099a888a5d3bedf63f4d894911e'
  claim.canonicalKeys = [
    'gpu:0ae2f0ee08998d66f78e0e186c139736ca3e5099a888a5d3bedf63f4d894911e',
  ]
  rejects(() => parseResourceSnapshot(conflicting), /two active claims share/)

  const unprovenPod = fresh()
  unprovenPod.data.claims[0].targets[1].target.containerName = 'sidecar'
  rejects(() => parseResourceSnapshot(unprovenPod), /not proven by a placement/)

  const unknownDoesNotBlock = fresh()
  const hostClaim = unknownDoesNotBlock.data.claims[1]
  hostClaim.state = 'active'
  hostClaim.expiresAt = '2026-12-17T01:20:00.000Z'
  const conservative = parseResourceSnapshot(unknownDoesNotBlock)
  assert.equal(conservative.data.claims[1].state, 'active')
  assert.equal(conservative.data.claims[3].targets[0].overlap.state, 'unknown')

  assert.equal(stringifyClaimRecord(parsed.data.claims[0]), JSON.stringify(parseClaimRecord(parsed.data.claims[0])))
  assert.notEqual(active.ownerLabels.displayName, active.owner.subject)
  assert.ok(!stringifyClaimRecord(active).includes('token'))

  const leakedCapability = fresh().data.claims[0]
  leakedCapability.capability = 'private-renewal-secret'
  rejects(() => parseClaimRecord(leakedCapability), /unknown field/)
})

test('boundary parsers reject name-only claims and incomplete action identities', () => {
  const podClaim = fresh().data.claims[0].targets[1].target
  assert.throws(
    () =>
      parseClaimRecord({
        ...fresh().data.claims[0],
        targets: [
          {
            target: {
              kind: 'pod_gpu',
              clusterKey: podClaim.clusterKey,
              podName: 'train-0',
              containerName: 'train',
              gpuUuid: podClaim.gpuUuid,
            },
            overlap: { state: 'proven', canonicalKey: fresh().data.claims[0].canonicalKeys[0] },
          },
        ],
        canonicalKeys: fresh().data.claims[0].canonicalKeys,
      }),
    ResourceContractError,
  )

  const host = fresh().data.hosts[0].key
  const validProcess = {
    kind: 'process',
    key: processKey(host, 101, '111', 'pid:ns-1'),
    hostKey: host,
    pid: 101,
    startTicks: '111',
    pidNamespace: 'pid:ns-1',
  }
  assert.deepEqual(parseActionTarget(validProcess), validProcess)
  rejects(
    () => parseActionTarget({ kind: 'process', pid: 101 }),
    /required field is missing/,
  )
  rejects(
    () =>
      parseActionTarget({
        kind: 'managed_pod',
        clusterKey: podClaim.clusterKey,
        podName: 'train-0',
      }),
    /unknown field/,
  )

  const preview = {
    actionId: 'action:preview-1',
    target: validProcess,
    effect: 'send_signal',
    permission: 'needs_operator_approval',
    safety: {
      state: 'managed_identity_verified',
      evidence: ['managed_launch_record', 'process_identity_match'],
    },
    affectedClaims: [],
    affectedProcesses: [validProcess.key],
    observationCursor: {
      snapshotId: 'snapshot:fixture-complete',
      generatedAt: '2026-12-17T01:05:00.000Z',
    },
  }
  const serializedPreview = stringifyActionPreview(preview)
  assert.deepEqual(parseActionPreviewJson(serializedPreview), parseActionPreview(preview))
  assert.equal(stringifyActionPreview(parseActionPreview(preview)), serializedPreview)
  rejects(
    () =>
      parseActionPreview({
        ...preview,
        safety: { state: 'refused', reasons: ['unmanaged_process'] },
      }),
    /verified managed identity/,
  )
})

test('closed boundary validation rejects unknown fields and invalid snapshot accounting', () => {
  const extra = fresh()
  extra.data.hosts[0].token = 'must not cross the boundary'
  rejects(() => parseResourceSnapshot(extra), /unknown field/)

  const missingScope = fresh()
  missingScope.coverage.requestedScopes = ['fleet', 'processes']
  rejects(() => parseResourceSnapshot(missingScope), /every requested scope/)

  const badReason = fresh()
  badReason.data.processes[0].command.reason = 'secret'
  badReason.data.processes[0].command.state = 'unknown'
  delete badReason.data.processes[0].command.value
  rejects(() => parseResourceSnapshot(badReason), /expected one of/)
})
