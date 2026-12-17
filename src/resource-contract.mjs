import { createHash } from 'node:crypto'

export const RESOURCE_SCHEMA_VERSION = 1

export const READ_REASONS = Object.freeze([
  'not_collected',
  'unsupported',
  'permission_denied',
  'timeout',
  'transport_error',
  'parse_error',
  'not_found',
  'identity_unresolved',
  'source_unavailable',
])

export const CAPABILITIES = Object.freeze([
  'gpu_telemetry',
  'gpu_processes',
  'docker_inventory',
  'pod_inventory',
  'pod_owner_refs',
  'claim',
  'managed_process_signal',
  'pod_logs',
])

export const OPERATIONS = Object.freeze([
  'resources.list',
  'resources.get',
  'observations.list',
  'claims.list',
  'claims.acquire',
  'claims.renew',
  'claims.release',
  'actions.preview',
  'actions.execute',
])

export class ResourceContractError extends Error {
  constructor(path, message) {
    super(`${path}: ${message}`)
    this.name = 'ResourceContractError'
    this.path = path
  }
}

const fail = (path, message) => {
  throw new ResourceContractError(path, message)
}
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const has = (value, key) => Object.hasOwn(value, key)

function object(value, path, required, optional = []) {
  if (!plain(value)) fail(path, 'expected an object')
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${path}.${key}`, 'unknown field')
  }
  for (const key of required) {
    if (!has(value, key)) fail(`${path}.${key}`, 'required field is missing')
  }
  return value
}

function text(value, path, { max = 4096, empty = false } = {}) {
  if (
    typeof value !== 'string' ||
    (!empty && value.length === 0) ||
    value.length > max ||
    value.includes('\0') ||
    !value.isWellFormed()
  )
    fail(path, 'expected a well-formed string')
  return value
}

function oneOf(value, values, path) {
  if (!values.includes(value)) fail(path, `expected one of ${values.join(', ')}`)
  return value
}

function list(value, path, { min = 0, max = 4096 } = {}) {
  if (!Array.isArray(value) || value.length < min || value.length > max)
    fail(path, `expected an array with ${min}-${max} items`)
  return value
}

function unique(values, path) {
  if (new Set(values).size !== values.length) fail(path, 'items must be unique')
  return values
}

function timestamp(value, path) {
  if (typeof value !== 'string') fail(path, 'expected an ISO timestamp')
  const time = Date.parse(value)
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value)
    fail(path, 'expected a canonical UTC ISO timestamp')
  return time
}

function nonnegativeInteger(value, path, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum)
    fail(path, `expected an integer >= ${minimum}`)
  return value
}

function identityPart(value, path) {
  return text(value, path, { max: 1024 })
}

function digestKey(prefix, parts, optionalEmpty = []) {
  const input = JSON.stringify(
    parts.map((value, index) =>
      optionalEmpty.includes(index)
        ? text(value, `key part ${index}`, { max: 1024, empty: true })
        : identityPart(value, `key part ${index}`),
    ),
  )
  return `${prefix}:${createHash('sha256').update(input).digest('hex')}`
}

export function hostKey(verifiedMachineIdentity) {
  return digestKey('hst', [verifiedMachineIdentity])
}

export function clusterKey(issuer, apiServerIdentity) {
  return digestKey('k8s', [issuer, apiServerIdentity])
}

export function physicalGpuKey(host, gpuUuid) {
  hostIdentity(host, 'hostKey')
  identityPart(gpuUuid, 'gpuUuid')
  return digestKey('gpu', [host, gpuUuid])
}

export function podKey(cluster, podUid) {
  clusterIdentity(cluster, 'clusterKey')
  identityPart(podUid, 'podUid')
  return digestKey('pod', [cluster, podUid])
}

export function nodeKey(cluster, nodeUid) {
  clusterIdentity(cluster, 'clusterKey')
  identityPart(nodeUid, 'nodeUid')
  return digestKey('node', [cluster, nodeUid])
}

export function containerKey(pod, containerName, containerInstanceId) {
  podIdentity(pod, 'podKey')
  identityPart(containerName, 'containerName')
  identityPart(containerInstanceId, 'containerInstanceId')
  return digestKey('ctr', [pod, containerName, containerInstanceId])
}

export function dockerContainerKey(host, runtimeId) {
  hostIdentity(host, 'hostKey')
  identityPart(runtimeId, 'runtimeId')
  return digestKey('dkr', [host, runtimeId])
}

export function workloadKey(apiGroup, kind, namespace, name, controllerUid) {
  identityPart(kind, 'kind')
  identityPart(namespace, 'namespace')
  identityPart(name, 'name')
  identityPart(controllerUid, 'controllerUid')
  return digestKey('wkl', [apiGroup, kind, namespace, name, controllerUid], [0])
}

export function processKey(host, pid, startTicks, pidNamespace) {
  hostIdentity(host, 'hostKey')
  nonnegativeInteger(pid, 'pid', 1)
  if (pid > 4294967295) fail('pid', 'must fit a 32-bit process id')
  identityPart(startTicks, 'startTicks')
  identityPart(pidNamespace, 'pidNamespace')
  return digestKey('proc', [host, String(pid), startTicks, pidNamespace])
}

export function scopedProcessKey(scope, pid, startTicks, pidNamespace) {
  nonnegativeInteger(pid, 'pid', 1)
  identityPart(startTicks, 'startTicks')
  identityPart(pidNamespace, 'pidNamespace')
  if (scope.kind === 'pod_container') {
    podIdentity(scope.podKey, 'scope.podKey')
    identityPart(scope.containerName, 'scope.containerName')
    if (scope.containerKey !== null) {
      containerIdentity(scope.containerKey, 'scope.containerKey')
    }
  } else if (scope.kind === 'docker_container') {
    dockerIdentity(scope.dockerContainerKey, 'scope.dockerContainerKey')
  } else if (scope.kind === 'host_connection') {
    identityPart(scope.connection, 'scope.connection')
  } else fail('scope.kind', 'expected a process source scope')
  return digestKey('proc', [scope.kind, scope.podKey ?? scope.dockerContainerKey ?? scope.connection, scope.containerName ?? '', String(pid), startTicks, pidNamespace])
}

export function taskKey(issuer, taskId) {
  identityPart(issuer, 'issuer')
  identityPart(taskId, 'taskId')
  return digestKey('tsk', [issuer, taskId])
}

const digestPattern = /^[a-z0-9]+:[a-f0-9]{64}$/
const opaquePattern = /^[a-z0-9]+:[A-Za-z0-9][A-Za-z0-9_.:-]{0,153}$/

function digestIdentity(value, path, prefix) {
  if (typeof value !== 'string' || !digestPattern.test(value) || !value.startsWith(prefix + ':'))
    fail(path, `expected a ${prefix} identity`)
  return value
}

function opaqueIdentity(value, path, prefix) {
  if (typeof value !== 'string' || !opaquePattern.test(value) || !value.startsWith(prefix + ':'))
    fail(path, `expected a ${prefix} identifier`)
  return value
}

const hostIdentity = (value, path) => digestIdentity(value, path, 'hst')
const clusterIdentity = (value, path) => digestIdentity(value, path, 'k8s')
const podIdentity = (value, path) => digestIdentity(value, path, 'pod')
const containerIdentity = (value, path) => digestIdentity(value, path, 'ctr')
const dockerIdentity = (value, path) => digestIdentity(value, path, 'dkr')
const workloadIdentity = (value, path) => digestIdentity(value, path, 'wkl')
const processIdentityKey = (value, path) => digestIdentity(value, path, 'proc')
const taskIdentity = (value, path) => digestIdentity(value, path, 'tsk')
const nodeIdentity = (value, path) => opaqueIdentity(value, path, 'node')
const snapshotIdentity = (value, path) => opaqueIdentity(value, path, 'snapshot')
const attemptIdentity = (value, path) => opaqueIdentity(value, path, 'attempt')
const claimIdentity = (value, path) => opaqueIdentity(value, path, 'claim')
const actionIdentity = (value, path) => opaqueIdentity(value, path, 'action')
const placementIdentity = (value, path) => opaqueIdentity(value, path, 'placement')

function physicalIdentity(value, path) {
  return digestIdentity(value, path, 'gpu')
}

function observed(value, path, validateValue, context) {
  const row = object(
    value,
    path,
    ['state', 'observedAt', 'source'],
    ['value', 'reason', 'validity'],
  )
  const time = timestamp(row.observedAt, `${path}.observedAt`)
  text(row.source, `${path}.source`, { max: 256 })
  if (has(row, 'validity')) {
    const validity = object(row.validity, `${path}.validity`, ['validUntil'])
    timestamp(validity.validUntil, `${path}.validity.validUntil`)
  }
  context.observedAt?.push(time)
  if (row.state === 'value') {
    if (!has(row, 'value') || has(row, 'reason')) fail(path, 'value observation needs value and no reason')
    validateValue(row.value, `${path}.value`)
  } else if (row.state === 'unknown') {
    if (has(row, 'value')) fail(path, 'unknown observation cannot contain value')
    oneOf(row.reason, READ_REASONS, `${path}.reason`)
  } else fail(`${path}.state`, 'expected value or unknown')
  return row
}

function safeLabel(value, path) {
  return text(value, path, { max: 512 })
}

function validateHost(raw, path, context) {
  const row = object(raw, path, ['key', 'hostname', 'platform', 'connectionRefs'])
  hostIdentity(row.key, `${path}.key`)
  observed(row.hostname, `${path}.hostname`, (value, at) => safeLabel(value, at), context)
  observed(row.platform, `${path}.platform`, (value, at) => safeLabel(value, at), context)
  list(row.connectionRefs, `${path}.connectionRefs`, { max: 256 })
  for (const [index, value] of row.connectionRefs.entries()) safeLabel(value, `${path}.connectionRefs[${index}]`)
  unique(row.connectionRefs, `${path}.connectionRefs`)
  return row
}

function validateMemory(value, path) {
  const row = object(value, path, ['usedBytes', 'totalBytes'], ['reservedBytes'])
  const used = nonnegativeInteger(row.usedBytes, `${path}.usedBytes`)
  const total = nonnegativeInteger(row.totalBytes, `${path}.totalBytes`)
  if (row.reservedBytes !== undefined) nonnegativeInteger(row.reservedBytes, `${path}.reservedBytes`)
  if (used > total) fail(`${path}.usedBytes`, 'cannot exceed totalBytes')
}

function validateUtilization(value, path) {
  const row = object(value, path, ['percent', 'scope'], ['intervalMs'])
  if (typeof row.percent !== 'number' || !Number.isFinite(row.percent) || row.percent < 0 || row.percent > 100)
    fail(`${path}.percent`, 'expected a number from 0 through 100')
  oneOf(row.scope, ['device', 'compute_instance'], `${path}.scope`)
  if (row.intervalMs !== undefined)
    nonnegativeInteger(row.intervalMs, `${path}.intervalMs`, 1)
}

function validatePhysicalGpu(raw, path, context) {
  const row = object(raw, path, [
    'key',
    'hostKey',
    'identity',
    'gpuUuid',
    'gpuIndex',
    'pciAddress',
    'memory',
    'utilization',
    'processSummary',
  ])
  const key = row.key === null ? null : physicalIdentity(row.key, `${path}.key`)
  const host = hostIdentity(row.hostKey, `${path}.hostKey`)
  const identity = object(row.identity, `${path}.identity`, ['state'], ['reason'])
  if (identity.state === 'resolved') {
    if (!key || has(identity, 'reason')) fail(`${path}.identity`, 'resolved identity needs key and no reason')
  } else if (identity.state === 'unresolved') {
    if (key) fail(`${path}.key`, 'unresolved identity cannot have a physical GPU key')
    oneOf(identity.reason, ['missing', 'duplicate', 'not_verified'], `${path}.identity.reason`)
  } else fail(`${path}.identity.state`, 'expected resolved or unresolved')

  observed(row.gpuUuid, `${path}.gpuUuid`, (value, at) => safeLabel(value, at), context)
  observed(row.gpuIndex, `${path}.gpuIndex`, (value, at) => nonnegativeInteger(value, at), context)
  observed(row.pciAddress, `${path}.pciAddress`, (value, at) => safeLabel(value, at), context)
  observed(row.memory, `${path}.memory`, validateMemory, context)
  observed(row.utilization, `${path}.utilization`, validateUtilization, context)
  observed(
    row.processSummary,
    `${path}.processSummary`,
    (value, at) => {
      const summary = object(value, at, ['observedCount', 'knownCount'], ['unknownCount'])
      const count = nonnegativeInteger(summary.observedCount, `${at}.observedCount`)
      const known = nonnegativeInteger(summary.knownCount, `${at}.knownCount`)
      if (known > count) fail(`${at}.knownCount`, 'cannot exceed observedCount')
      if (summary.unknownCount !== undefined)
        nonnegativeInteger(summary.unknownCount, `${at}.unknownCount`)
    },
    context,
  )

  if (identity.state === 'resolved') {
    if (row.gpuUuid.state !== 'value') fail(`${path}.gpuUuid`, 'resolved GPU needs an observed UUID')
    if (key !== physicalGpuKey(host, row.gpuUuid.value))
      fail(`${path}.key`, 'does not match hostKey and gpuUuid')
  }
  if (identity.state === 'unresolved' && identity.reason === 'missing' && row.gpuUuid.state !== 'unknown')
    fail(`${path}.gpuUuid`, 'a missing hardware identity cannot have a UUID value')
  if (identity.state === 'unresolved' && identity.reason === 'duplicate' && row.gpuUuid.state !== 'value')
    fail(`${path}.gpuUuid`, 'a duplicated hardware identity needs the observed UUID value')
  return { key, hostKey: host, uuid: row.gpuUuid.state === 'value' ? row.gpuUuid.value : null, identity }
}

function validateWorkloadRef(raw, path) {
  const row = object(raw, path, ['key', 'apiGroup', 'kind', 'namespace', 'name', 'controllerUid'])
  workloadIdentity(row.key, `${path}.key`)
  text(row.apiGroup, `${path}.apiGroup`, { max: 512, empty: true })
  for (const field of ['kind', 'namespace', 'name', 'controllerUid'])
    safeLabel(row[field], `${path}.${field}`)
  if (row.key !== workloadKey(row.apiGroup, row.kind, row.namespace, row.name, row.controllerUid))
    fail(`${path}.key`, 'does not match the workload identity')
  return row
}

function validateContainer(raw, path, pod, context) {
  const row = object(raw, path, ['name', 'instanceId', 'key', 'identity'])
  safeLabel(row.name, `${path}.name`)
  observed(row.instanceId, `${path}.instanceId`, (value, at) => safeLabel(value, at), context)
  const identity = object(row.identity, `${path}.identity`, ['state'], ['reason'])
  const key = row.key === null ? null : containerIdentity(row.key, `${path}.key`)
  if (identity.state === 'resolved') {
    if (!key || has(identity, 'reason')) fail(`${path}.identity`, 'resolved container needs key and no reason')
    if (row.instanceId.state !== 'value')
      fail(`${path}.instanceId`, 'resolved container needs an observed instance ID')
    if (key !== containerKey(pod, row.name, row.instanceId.value))
      fail(`${path}.key`, 'does not match the container identity')
  } else if (identity.state === 'unresolved') {
    if (key) fail(`${path}.key`, 'unresolved container cannot have a key')
    oneOf(identity.reason, ['instance_id_missing', 'runtime_not_observed'], `${path}.identity.reason`)
  } else fail(`${path}.identity.state`, 'expected resolved or unresolved')
  return { name: row.name, key }
}

function validateNode(value, path) {
  if (value === null) return
  const row = object(value, path, ['key', 'name'])
  nodeIdentity(row.key, `${path}.key`)
  safeLabel(row.name, `${path}.name`)
}

function validatePod(raw, path, context) {
  const row = object(raw, path, [
    'key',
    'clusterKey',
    'namespace',
    'name',
    'uid',
    'phase',
    'node',
    'containers',
    'workloadRefs',
  ], ['nodeName'])
  const pod = podIdentity(row.key, `${path}.key`)
  const cluster = clusterIdentity(row.clusterKey, `${path}.clusterKey`)
  safeLabel(row.namespace, `${path}.namespace`)
  safeLabel(row.name, `${path}.name`)
  safeLabel(row.uid, `${path}.uid`)
  if (pod !== podKey(cluster, row.uid)) fail(`${path}.key`, 'does not match clusterKey and uid')
  observed(row.phase, `${path}.phase`, (value, at) => safeLabel(value, at), context)
  if (row.nodeName !== undefined)
    observed(
      row.nodeName,
      `${path}.nodeName`,
      (value, at) => value === null || safeLabel(value, at),
      context,
    )
  observed(row.node, `${path}.node`, validateNode, context)
  list(row.containers, `${path}.containers`, { min: 1, max: 256 })
  const names = row.containers.map((container, index) =>
    validateContainer(container, `${path}.containers[${index}]`, pod, context).name,
  )
  unique(names, `${path}.containers`)
  observed(
    row.workloadRefs,
    `${path}.workloadRefs`,
    (value, at) => {
      list(value, at, { max: 64 })
      for (const [index, ref] of value.entries()) validateWorkloadRef(ref, `${at}[${index}]`)
    },
    context,
  )
  return { key: pod, clusterKey: cluster, uid: row.uid, name: row.name, namespace: row.namespace }
}

function validateDockerContainer(raw, path, context) {
  const row = object(raw, path, ['key', 'hostKey', 'runtimeId', 'name', 'imageDigest', 'state'])
  const key = dockerIdentity(row.key, `${path}.key`)
  const host = hostIdentity(row.hostKey, `${path}.hostKey`)
  safeLabel(row.runtimeId, `${path}.runtimeId`)
  safeLabel(row.name, `${path}.name`)
  if (key !== dockerContainerKey(host, row.runtimeId))
    fail(`${path}.key`, 'does not match hostKey and runtimeId')
  observed(row.imageDigest, `${path}.imageDigest`, (value, at) => safeLabel(value, at), context)
  observed(row.state, `${path}.state`, (value, at) => safeLabel(value, at), context)
  return { key, hostKey: host, runtimeId: row.runtimeId }
}

const PLACEMENT_EVIDENCE = [
  'kubelet_allocation',
  'device_plugin',
  'dra',
  'runtime_inspect',
  'process_cgroup',
  'node_identity',
  'container_visible_devices',
]

function validateAssociation(raw, path) {
  const row = object(raw, path, ['state', 'evidence'], ['physicalGpuKey', 'reason'])
  list(row.evidence, `${path}.evidence`, { max: 16 })
  for (const [index, evidence] of row.evidence.entries())
    oneOf(evidence, PLACEMENT_EVIDENCE, `${path}.evidence[${index}]`)
  unique(row.evidence, `${path}.evidence`)
  if (row.state === 'observed') {
    if (row.evidence.length === 0 || has(row, 'reason'))
      fail(path, 'observed association needs evidence and no reason')
    return { state: 'observed', physicalGpuKey: physicalIdentity(row.physicalGpuKey, `${path}.physicalGpuKey`) }
  }
  if (row.state === 'unresolved') {
    if (has(row, 'physicalGpuKey')) fail(`${path}.physicalGpuKey`, 'unresolved association cannot name a GPU')
    oneOf(
      row.reason,
      ['node_unmapped', 'device_unmapped', 'container_identity_missing', 'allocation_unresolved'],
      `${path}.reason`,
    )
    return { state: 'unresolved' }
  }
  fail(`${path}.state`, 'expected observed or unresolved')
}

function validatePlacement(raw, path) {
  if (!plain(raw)) fail(path, 'expected a placement object')
  const kind = oneOf(raw.kind, ['pod_gpu', 'docker_gpu'], `${path}.kind`)
  const required =
    kind === 'pod_gpu'
      ? ['kind', 'placementId', 'podKey', 'containerName', 'gpuUuid', 'association']
      : ['kind', 'placementId', 'hostKey', 'dockerContainerKey', 'gpuUuid', 'association']
  const row = object(
    raw,
    path,
    required,
    kind === 'pod_gpu'
      ? ['containerKey', 'hostKey', 'parentGpuUuid', 'allocation']
      : ['parentGpuUuid', 'allocation'],
  )
  placementIdentity(row.placementId, `${path}.placementId`)
  if (row.gpuUuid !== null) safeLabel(row.gpuUuid, `${path}.gpuUuid`)
  const association = validateAssociation(row.association, `${path}.association`)
  if (row.parentGpuUuid !== undefined) safeLabel(row.parentGpuUuid, `${path}.parentGpuUuid`)
  if (
    row.parentGpuUuid !== undefined &&
    typeof row.gpuUuid === 'string' &&
    !/^MIG-/i.test(row.gpuUuid)
  )
    fail(`${path}.parentGpuUuid`, 'only a MIG placement can override its physical GPU parent')
  if (row.allocation !== undefined) {
    const allocation = object(row.allocation, `${path}.allocation`, [
      'kind',
      'resourceName',
      'quantity',
    ])
    oneOf(allocation.kind, ['extended_resource', 'dra'], `${path}.allocation.kind`)
    safeLabel(allocation.resourceName, `${path}.allocation.resourceName`)
    nonnegativeInteger(allocation.quantity, `${path}.allocation.quantity`, 1)
  }
  if (association.state === 'observed') {
    if (row.gpuUuid === null)
      fail(`${path}.gpuUuid`, 'an observed placement needs a visible GPU identity')
    if (/^MIG-/i.test(row.gpuUuid) && row.parentGpuUuid === undefined)
      fail(`${path}.parentGpuUuid`, 'a MIG placement needs its physical parent GPU')
    if (kind === 'docker_gpu' && !row.hostKey)
      fail(`${path}.hostKey`, 'an observed placement needs a verified host')
    if (row.hostKey) {
      const physicalUuid = row.parentGpuUuid ?? row.gpuUuid
      if (association.physicalGpuKey !== physicalGpuKey(row.hostKey, physicalUuid))
        fail(`${path}.association.physicalGpuKey`, 'does not match host and physical GPU identity')
    }
  }
  if (kind === 'pod_gpu') {
    const pod = podIdentity(row.podKey, `${path}.podKey`)
    safeLabel(row.containerName, `${path}.containerName`)
    const container =
      row.containerKey === undefined || row.containerKey === null
        ? null
        : containerIdentity(row.containerKey, `${path}.containerKey`)
    const host =
      row.hostKey === undefined || row.hostKey === null
        ? null
        : hostIdentity(row.hostKey, `${path}.hostKey`)
    return {
      kind,
      placementId: row.placementId,
      podKey: pod,
      containerName: row.containerName,
      containerKey: container,
      hostKey: host,
      gpuUuid: row.gpuUuid,
      association,
    }
  }
  const host = hostIdentity(row.hostKey, `${path}.hostKey`)
  const docker = dockerIdentity(row.dockerContainerKey, `${path}.dockerContainerKey`)
  return {
    kind,
    placementId: row.placementId,
    hostKey: host,
    dockerContainerKey: docker,
    gpuUuid: row.gpuUuid,
    association,
  }
}

function validateCommand(value, path) {
  list(value, path, { min: 1, max: 256 })
  for (const [index, arg] of value.entries()) text(arg, `${path}[${index}]`, { max: 16384 })
}

function validateUser(value, path) {
  const row = object(value, path, ['name', 'uid'], ['domain'])
  safeLabel(row.name, `${path}.name`)
  if (row.uid !== null) nonnegativeInteger(row.uid, `${path}.uid`)
  if (row.domain !== undefined) safeLabel(row.domain, `${path}.domain`)
}

function validateGpuBindings(value, path) {
  list(value, path, { max: 256 })
  const keys = []
  for (const [index, raw] of value.entries()) {
    const at = `${path}[${index}]`
    const row = object(
      raw,
      at,
      ['physicalGpuKey', 'evidence'],
      ['gpuUuid', 'memoryUsedBytes', 'contextId'],
    )
    if (row.physicalGpuKey === null) {
      if (typeof row.gpuUuid !== 'string' || !row.gpuUuid)
        fail(`${at}.gpuUuid`, 'an unresolved physical binding needs the observed GPU UUID')
    } else keys.push(physicalIdentity(row.physicalGpuKey, `${at}.physicalGpuKey`))
    if (row.gpuUuid !== undefined) safeLabel(row.gpuUuid, `${at}.gpuUuid`)
    if (row.memoryUsedBytes !== undefined)
      nonnegativeInteger(row.memoryUsedBytes, `${at}.memoryUsedBytes`)
    if (row.contextId !== undefined) safeLabel(row.contextId, `${at}.contextId`)
    list(row.evidence, `${at}.evidence`, { min: 1, max: 8 })
    unique(row.evidence, `${at}.evidence`)
    for (const [i, evidence] of row.evidence.entries())
      oneOf(
        evidence,
        ['nvidia_process_list', 'runtime_inspect', 'process_cgroup', 'launch_record'],
        `${at}.evidence[${i}]`,
      )
  }
  unique(keys, `${path}.physicalGpuKey`)
}

const RUNTIME_JOIN_EVIDENCE = new Set([
  'runtime_inspect',
  'process_cgroup',
  'container_identity_verified',
])

function validateRuntimeJoin(raw, path) {
  if (!plain(raw)) fail(path, 'expected a runtime join object')
  const kind = oneOf(raw.kind, ['docker', 'pod'], `${path}.kind`)
  const required =
    kind === 'docker'
      ? ['kind', 'dockerContainerKey', 'runtimeId', 'evidence']
      : ['kind', 'podKey', 'containerName', 'containerKey', 'evidence']
  const row =
    kind === 'docker'
      ? object(raw, path, required, ['hostKey'])
      : object(raw, path, required, ['clusterKey'])
  list(row.evidence, `${path}.evidence`, { min: 2, max: 3 })
  unique(row.evidence, `${path}.evidence`)
  for (const evidence of row.evidence) {
    if (!RUNTIME_JOIN_EVIDENCE.has(evidence))
      fail(`${path}.evidence`, 'runtime join contains unsupported evidence')
  }
  if (kind === 'docker') {
    dockerIdentity(row.dockerContainerKey, `${path}.dockerContainerKey`)
    hostIdentity(row.hostKey, `${path}.hostKey`)
    safeLabel(row.runtimeId, `${path}.runtimeId`)
    if (
      !row.evidence.includes('runtime_inspect') ||
      !row.evidence.includes('container_identity_verified')
    )
      fail(`${path}.evidence`, 'Docker join needs inspected and verified runtime identity')
    return { kind }
  }
  const pod = podIdentity(row.podKey, `${path}.podKey`)
  clusterIdentity(row.clusterKey, `${path}.clusterKey`)
  safeLabel(row.containerName, `${path}.containerName`)
  containerIdentity(row.containerKey, `${path}.containerKey`)
  if (
    !row.evidence.includes('runtime_inspect') ||
    !row.evidence.includes('container_identity_verified')
  )
    fail(`${path}.evidence`, 'Pod join needs inspected and verified runtime identity')
  return { kind: 'pod', podKey: pod, containerName: row.containerName }
}

function validateTaskRef(raw, path) {
  const row = object(raw, path, ['key', 'issuer', 'taskId'])
  taskIdentity(row.key, `${path}.key`)
  safeLabel(row.issuer, `${path}.issuer`)
  safeLabel(row.taskId, `${path}.taskId`)
  if (row.key !== taskKey(row.issuer, row.taskId)) fail(`${path}.key`, 'does not match issuer and taskId')
  return row
}

function validateAttribution(raw, path) {
  if (!plain(raw)) fail(path, 'expected an attribution object')
  const state = oneOf(raw.state, ['known', 'workload_only', 'unknown'], `${path}.state`)
  if (state === 'known') {
    const row = object(raw, path, ['state', 'task', 'evidence'])
    const task = validateTaskRef(row.task, `${path}.task`)
    list(row.evidence, `${path}.evidence`, { min: 1, max: 8 })
    unique(row.evidence, `${path}.evidence`)
    for (const value of row.evidence)
      oneOf(value, ['launch_record', 'recorded_process_identity'], `${path}.evidence`)
    if (!row.evidence.includes('launch_record') || !row.evidence.includes('recorded_process_identity'))
      fail(`${path}.evidence`, 'known attribution needs a launch record and a matching process identity')
    return { state, task }
  }
  if (state === 'workload_only') {
    const row = object(raw, path, ['state', 'workload', 'evidence'])
    const workload = validateWorkloadRef(row.workload, `${path}.workload`)
    list(row.evidence, `${path}.evidence`, { min: 1, max: 1 })
    if (row.evidence.length !== 1 || row.evidence[0] !== 'kubernetes_owner_reference')
      fail(`${path}.evidence`, 'workload attribution needs a Kubernetes owner reference')
    return { state, workload }
  }
  const row = object(raw, path, ['state'], ['observedLabels'])
  if (row.observedLabels !== undefined) {
    list(row.observedLabels, `${path}.observedLabels`, { max: 64 })
    for (const [index, label] of row.observedLabels.entries())
      safeLabel(label, `${path}.observedLabels[${index}]`)
  }
  return { state }
}

function validateProcess(raw, path, context) {
  const row = object(raw, path, [
    'key',
    'identity',
    'command',
    'user',
    'gpuBindings',
    'attribution',
  ], ['workload', 'cgroup', 'runtime', 'sourceScope'])
  const identity = object(
    row.identity,
    `${path}.identity`,
    ['hostKey', 'pid', 'startTicks', 'pidNamespace'],
    ['scope'],
  )
  const host =
    identity.hostKey === null
      ? null
      : hostIdentity(identity.hostKey, `${path}.identity.hostKey`)
  const pid = nonnegativeInteger(identity.pid, `${path}.identity.pid`, 1)
  const scope = identity.scope
  if (scope !== undefined) {
    if (!plain(scope)) fail(`${path}.identity.scope`, 'expected an object')
    if (scope.kind === 'pod_container') {
      const scoped = object(
        scope,
        `${path}.identity.scope`,
        ['kind', 'podKey', 'containerName', 'containerKey'],
      )
      podIdentity(scoped.podKey, `${path}.identity.scope.podKey`)
      safeLabel(scoped.containerName, `${path}.identity.scope.containerName`)
      containerIdentity(scoped.containerKey, `${path}.identity.scope.containerKey`)
    } else if (scope.kind === 'docker_container') {
      const scoped = object(
        scope,
        `${path}.identity.scope`,
        ['kind', 'dockerContainerKey'],
      )
      dockerIdentity(scoped.dockerContainerKey, `${path}.identity.scope.dockerContainerKey`)
    } else fail(`${path}.identity.scope.kind`, 'unsupported process source scope')
  }
  if (identity.hostKey === null && scope === undefined && row.sourceScope === undefined)
    fail(`${path}.identity.hostKey`, 'a process needs a host or explicit source scope')
  const unresolved = identity.startTicks === null || identity.pidNamespace === null
  if (unresolved && (identity.startTicks !== null || identity.pidNamespace !== null))
    fail(`${path}.identity`, 'process start time and namespace are both known or both unknown')
  const key =
    row.key === null ? null : processIdentityKey(row.key, `${path}.key`)
  if (unresolved) {
    if (key !== null && !row.sourceScope) fail(`${path}.key`, 'an unverified PID cannot have a process key')
  } else {
    safeLabel(identity.startTicks, `${path}.identity.startTicks`)
    safeLabel(identity.pidNamespace, `${path}.identity.pidNamespace`)
    const expected =
      host === null
        ? row.sourceScope
          ? scopedProcessKey(row.sourceScope, pid, identity.startTicks, identity.pidNamespace)
          : scopedProcessKey(scope, pid, identity.startTicks, identity.pidNamespace)
        : processKey(host, pid, identity.startTicks, identity.pidNamespace)
    if (key !== expected) fail(`${path}.key`, 'does not match the process instance identity')
  }
  if (row.sourceScope !== undefined) {
    if (!plain(row.sourceScope) || row.sourceScope.kind !== 'host_connection')
      fail(`${path}.sourceScope`, 'expected a host_connection source scope')
    object(row.sourceScope, `${path}.sourceScope`, ['kind', 'connection'])
    safeLabel(row.sourceScope.connection, `${path}.sourceScope.connection`)
  }
  if (row.workload !== undefined) validateWorkloadRef(row.workload, `${path}.workload`)
  observed(row.command, `${path}.command`, validateCommand, context)
  observed(row.user, `${path}.user`, validateUser, context)
  const bindings = observed(row.gpuBindings, `${path}.gpuBindings`, validateGpuBindings, context)
  if (row.cgroup !== undefined)
    observed(
      row.cgroup,
      `${path}.cgroup`,
      (value, at) => {
        list(value, at, { max: 64 })
        for (const [index, item] of value.entries()) safeLabel(item, `${at}[${index}]`)
      },
      context,
    )
  if (row.runtime !== undefined)
    observed(row.runtime, `${path}.runtime`, validateRuntimeJoin, context)
  const attribution = validateAttribution(row.attribution, `${path}.attribution`)
  return { key, identity, bindings, attribution }
}

function validateClaimTarget(raw, path) {
  if (!plain(raw)) fail(path, 'expected a claim target object')
  const kind = oneOf(raw.kind, ['host_gpu', 'pod_gpu'], `${path}.kind`)
  if (kind === 'host_gpu') {
    const row = object(raw, path, ['kind', 'hostKey', 'gpuUuid'])
    const host = hostIdentity(row.hostKey, `${path}.hostKey`)
    safeLabel(row.gpuUuid, `${path}.gpuUuid`)
    return { kind, hostKey: host, gpuUuid: row.gpuUuid }
  }
  const row = object(raw, path, ['kind', 'clusterKey', 'podUid', 'containerName', 'gpuUuid'])
  return {
    kind,
    clusterKey: clusterIdentity(row.clusterKey, `${path}.clusterKey`),
    podUid: safeLabel(row.podUid, `${path}.podUid`),
    containerName: safeLabel(row.containerName, `${path}.containerName`),
    gpuUuid: safeLabel(row.gpuUuid, `${path}.gpuUuid`),
  }
}

const targetSignature = (target) =>
  target.kind === 'host_gpu'
    ? JSON.stringify([target.kind, target.hostKey, target.gpuUuid])
    : JSON.stringify([
        target.kind,
        target.clusterKey,
        target.podUid,
        target.containerName,
        target.gpuUuid,
      ])

function validateClaimTargets(raw, path, context, claimsContext) {
  list(raw, path, { min: 1, max: 256 })
  const targets = []
  const signatures = []
  const proven = []
  for (const [index, candidate] of raw.entries()) {
    const at = `${path}[${index}]`
    const row = object(candidate, at, ['target', 'overlap'])
    const target = validateClaimTarget(row.target, `${at}.target`)
    signatures.push(targetSignature(target))
    const overlap = object(row.overlap, `${at}.overlap`, ['state'], ['canonicalKey', 'reason'])
    if (overlap.state === 'proven') {
      const canonical = physicalIdentity(overlap.canonicalKey, `${at}.overlap.canonicalKey`)
      if (has(overlap, 'reason')) fail(`${at}.overlap`, 'proven overlap cannot have a reason')
      if (target.kind === 'host_gpu') {
        const expected = physicalGpuKey(target.hostKey, target.gpuUuid)
        if (canonical !== expected) fail(`${at}.overlap.canonicalKey`, 'does not match the host GPU')
      } else if (claimsContext?.placements) {
        const pod = podKey(target.clusterKey, target.podUid)
        const matches = claimsContext.placements.filter(
          (placement) =>
            placement.kind === 'pod_gpu' &&
            placement.podKey === pod &&
            placement.containerName === target.containerName &&
            placement.gpuUuid === target.gpuUuid &&
            placement.association.state === 'observed' &&
            placement.association.physicalGpuKey === canonical,
        )
        if (matches.length !== 1)
          fail(`${at}.overlap`, 'Pod GPU overlap is not proven by a placement')
      }
      proven.push(canonical)
    } else if (overlap.state === 'unknown') {
      if (has(overlap, 'canonicalKey')) fail(`${at}.overlap`, 'unknown overlap cannot have a canonical key')
      oneOf(
        overlap.reason,
        ['placement_unresolved', 'placement_not_observed', 'different_authority'],
        `${at}.overlap.reason`,
      )
      if (target.kind === 'host_gpu')
        fail(`${at}.overlap`, 'a host GPU always has a canonical key')
    } else fail(`${at}.overlap.state`, 'expected proven or unknown')
    targets.push({ target, overlap })
  }
  unique(signatures, path)
  return { targets, proven: [...new Set(proven)].sort() }
}

function validateContinue(raw, path) {
  const row = object(raw, path, ['snapshotId', 'generatedAt'])
  snapshotIdentity(row.snapshotId, `${path}.snapshotId`)
  timestamp(row.generatedAt, `${path}.generatedAt`)
}

function validateClaim(raw, path, context, claimsContext) {
  const row = object(raw, path, [
    'claimId',
    'targets',
    'canonicalKeys',
    'owner',
    'ownerLabels',
    'purpose',
    'acquiredAt',
    'renewedAt',
    'expiresAt',
    'state',
    'generation',
  ], ['lastRenewedFrom'])
  claimIdentity(row.claimId, `${path}.claimId`)
  const targets = validateClaimTargets(row.targets, `${path}.targets`, context, claimsContext)
  list(row.canonicalKeys, `${path}.canonicalKeys`, { max: 256 })
  for (const [index, key] of row.canonicalKeys.entries())
    physicalIdentity(key, `${path}.canonicalKeys[${index}]`)
  unique(row.canonicalKeys, `${path}.canonicalKeys`)
  if (JSON.stringify(row.canonicalKeys) !== JSON.stringify(targets.proven))
    fail(`${path}.canonicalKeys`, 'must be the sorted unique proven target keys')

  const owner = object(row.owner, `${path}.owner`, ['issuer', 'subject'])
  safeLabel(owner.issuer, `${path}.owner.issuer`)
  safeLabel(owner.subject, `${path}.owner.subject`)
  const labels = object(
    row.ownerLabels,
    `${path}.ownerLabels`,
    [],
    ['displayName', 'sessionId', 'taskId', 'workspaceId'],
  )
  for (const [key, value] of Object.entries(labels)) safeLabel(value, `${path}.ownerLabels.${key}`)
  const purpose = object(row.purpose, `${path}.purpose`, ['interruptible'], ['taskId', 'displayText'])
  if (typeof purpose.interruptible !== 'boolean') fail(`${path}.purpose.interruptible`, 'expected a boolean')
  for (const key of ['taskId', 'displayText'])
    if (purpose[key] !== undefined) safeLabel(purpose[key], `${path}.purpose.${key}`)

  const acquired = timestamp(row.acquiredAt, `${path}.acquiredAt`)
  const renewed = timestamp(row.renewedAt, `${path}.renewedAt`)
  const expires = timestamp(row.expiresAt, `${path}.expiresAt`)
  if (renewed < acquired) fail(`${path}.renewedAt`, 'cannot precede acquiredAt')
  if (expires <= renewed) fail(`${path}.expiresAt`, 'must be after renewedAt')
  const generation = nonnegativeInteger(row.generation, `${path}.generation`, 1)
  oneOf(row.state, ['active', 'expired', 'released'], `${path}.state`)
  if (row.lastRenewedFrom !== undefined) {
    const cursor = validateContinue(row.lastRenewedFrom, `${path}.lastRenewedFrom`)
    if (cursor && Date.parse(row.lastRenewedFrom.generatedAt) > renewed)
      fail(`${path}.lastRenewedFrom.generatedAt`, 'cannot be after renewedAt')
  }
  if (generation > 1 && row.lastRenewedFrom === undefined)
    fail(`${path}.lastRenewedFrom`, 'renewed generations need their previous observation cursor')
  if (claimsContext?.generatedAt) {
    if (acquired > claimsContext.generatedAt || renewed > claimsContext.generatedAt)
      fail(`${path}.renewedAt`, 'cannot be after snapshot generatedAt')
    if (row.state === 'active' && expires <= claimsContext.generatedAt)
      fail(`${path}.state`, 'active claim has expired at snapshot time')
    if (row.state === 'expired' && expires > claimsContext.generatedAt)
      fail(`${path}.state`, 'expired claim has not expired at snapshot time')
  }
  return { claimId: row.claimId, state: row.state, keys: row.canonicalKeys, expiresAt: row.expiresAt }
}

function validateCapability(raw, path, context) {
  const row = object(raw, path, ['capability', 'state', 'observedAt'], ['reason'])
  oneOf(row.capability, CAPABILITIES, `${path}.capability`)
  oneOf(row.state, ['available', 'unavailable', 'unknown'], `${path}.state`)
  timestamp(row.observedAt, `${path}.observedAt`)
  context.observedAt.push(Date.parse(row.observedAt))
  if (row.state === 'available' && row.reason !== undefined)
    fail(`${path}.reason`, 'available capability cannot have a failure reason')
  if (row.state !== 'available' && row.reason === undefined)
    fail(`${path}.reason`, 'unavailable capability needs a reason')
  if (row.reason !== undefined) oneOf(row.reason, READ_REASONS, `${path}.reason`)
}

function validatePermission(raw, path, context) {
  const row = object(raw, path, ['operation', 'state', 'observedAt'], ['reason'])
  oneOf(row.operation, OPERATIONS, `${path}.operation`)
  oneOf(row.state, ['allowed', 'denied', 'unknown'], `${path}.state`)
  timestamp(row.observedAt, `${path}.observedAt`)
  context.observedAt.push(Date.parse(row.observedAt))
  if (row.state === 'allowed' && row.reason !== undefined)
    fail(`${path}.reason`, 'allowed permission cannot have a denial reason')
  if (row.state !== 'allowed') {
    if (row.reason === undefined) fail(`${path}.reason`, 'denied or unknown permission needs a reason')
    oneOf(
      row.reason,
      ['not_granted', 'read_only', 'policy_denied', 'principal_unknown'],
      `${path}.reason`,
    )
  }
}

function validateCoverage(raw, path) {
  const row = object(raw, path, ['state', 'requestedScopes', 'completedScopes', 'omissions'])
  for (const field of ['requestedScopes', 'completedScopes']) {
    list(row[field], `${path}.${field}`, { min: field === 'requestedScopes' ? 1 : 0, max: 128 })
    for (const [index, value] of row[field].entries()) safeLabel(value, `${path}.${field}[${index}]`)
    unique(row[field], `${path}.${field}`)
  }
  const requested = new Set(row.requestedScopes)
  const completed = new Set(row.completedScopes)
  for (const scope of completed) if (!requested.has(scope)) fail(`${path}.completedScopes`, 'scope was not requested')
  list(row.omissions, `${path}.omissions`, { max: 128 })
  const omitted = []
  for (const [index, rawOmission] of row.omissions.entries()) {
    const at = `${path}.omissions[${index}]`
    const omission = object(rawOmission, at, ['scope', 'reason', 'attemptId'])
    safeLabel(omission.scope, `${at}.scope`)
    oneOf(omission.reason, READ_REASONS, `${at}.reason`)
    attemptIdentity(omission.attemptId, `${at}.attemptId`)
    if (!requested.has(omission.scope)) fail(`${at}.scope`, 'scope was not requested')
    omitted.push(omission.scope)
  }
  unique(omitted, `${path}.omissions`)
  if (row.completedScopes.some((scope) => omitted.includes(scope)))
    fail(path, 'a scope cannot be both completed and omitted')
  const accounted = new Set([...completed, ...omitted])
  if (accounted.size !== requested.size)
    fail(path, 'every requested scope must be completed, omitted, or explicitly unresolved')
  oneOf(row.state, ['complete', 'partial', 'unavailable'], `${path}.state`)
  if (row.state === 'complete') {
    if (omitted.length || completed.size !== requested.size)
      fail(`${path}.state`, 'complete coverage needs every requested scope and no omissions')
  } else if (row.state === 'partial') {
    if (completed.size === 0 || completed.size === requested.size || omitted.length === 0)
      fail(`${path}.state`, 'partial coverage needs both completed and omitted scopes')
  } else if (completed.size !== 0 || omitted.length !== requested.size)
    fail(`${path}.state`, 'unavailable coverage must omit every requested scope')
  return new Set(row.omissions.map((omission) => omission.attemptId))
}

function validateAttempts(raw, path, generatedAt) {
  list(raw, path, { min: 1, max: 512 })
  const ids = []
  for (const [index, candidate] of raw.entries()) {
    const at = `${path}[${index}]`
    const row = object(candidate, at, [
      'attemptId',
      'scope',
      'source',
      'startedAt',
      'completedAt',
      'outcome',
    ], ['error'])
    ids.push(attemptIdentity(row.attemptId, `${at}.attemptId`))
    safeLabel(row.scope, `${at}.scope`)
    text(row.source, `${at}.source`, { max: 256 })
    const started = timestamp(row.startedAt, `${at}.startedAt`)
    const completed = timestamp(row.completedAt, `${at}.completedAt`)
    if (completed < started) fail(`${at}.completedAt`, 'cannot precede startedAt')
    if (completed > generatedAt) fail(`${at}.completedAt`, 'cannot be after snapshot generatedAt')
    oneOf(row.outcome, ['complete', 'partial', 'failed'], `${at}.outcome`)
    if (row.outcome === 'failed' && row.error === undefined)
      fail(`${at}.error`, 'failed attempt needs an error')
    if (row.outcome === 'complete' && row.error !== undefined)
      fail(`${at}.error`, 'complete attempt cannot have an error')
    if (row.error !== undefined) {
      const error = object(row.error, `${at}.error`, ['reason', 'message', 'retriable'])
      oneOf(error.reason, READ_REASONS, `${at}.error.reason`)
      safeLabel(error.message, `${at}.error.message`)
      if (typeof error.retriable !== 'boolean') fail(`${at}.error.retriable`, 'expected a boolean')
    }
  }
  unique(ids, path)
  return new Set(ids)
}

function validateFreshness(raw, path, generatedAt, observationTimes) {
  const row = object(raw, path, [
    'newestObservationAt',
    'oldestObservationAt',
    'state',
    'evaluatedAt',
  ])
  if (timestamp(row.evaluatedAt, `${path}.evaluatedAt`) !== generatedAt)
    fail(`${path}.evaluatedAt`, 'must equal snapshot generatedAt')
  oneOf(row.state, ['current', 'stale', 'unknown'], `${path}.state`)
  if (observationTimes.length === 0) {
    if (row.newestObservationAt !== null || row.oldestObservationAt !== null || row.state !== 'unknown')
      fail(path, 'a snapshot without observations must have unknown freshness')
    return
  }
  if (row.newestObservationAt === null || row.oldestObservationAt === null)
    fail(path, 'a snapshot with observations needs both age bounds')
  const newest = timestamp(row.newestObservationAt, `${path}.newestObservationAt`)
  const oldest = timestamp(row.oldestObservationAt, `${path}.oldestObservationAt`)
  let expectedNewest = -Infinity
  let expectedOldest = Infinity
  for (const time of observationTimes) {
    expectedNewest = Math.max(expectedNewest, time)
    expectedOldest = Math.min(expectedOldest, time)
  }
  if (newest !== expectedNewest || oldest !== expectedOldest)
    fail(path, 'observation age bounds do not match the recorded observations')
  if (newest > generatedAt) fail(`${path}.newestObservationAt`, 'cannot be after snapshot generatedAt')
  if (row.state === 'unknown') fail(`${path}.state`, 'recorded observations have a known age')
}

function validateData(raw, path, context, claimsContext) {
  const data = object(raw, path, [
    'hosts',
    'physicalGpus',
    'pods',
    'dockerContainers',
    'placements',
    'processes',
    'claims',
    'capabilities',
    'permissions',
  ])
  for (const field of [
    'hosts',
    'physicalGpus',
    'pods',
    'dockerContainers',
    'placements',
    'processes',
    'claims',
    'capabilities',
    'permissions',
  ])
    list(data[field], `${path}.${field}`, { max: 4096 })

  const hostKeys = data.hosts.map((row, index) =>
    validateHost(row, `${path}.hosts[${index}]`, context).key,
  )
  unique(hostKeys, `${path}.hosts`)
  const hosts = new Set(hostKeys)

  const gpuKeys = []
  const uuidCounts = new Map()
  const gpuRows = data.physicalGpus.map((row, index) =>
    validatePhysicalGpu(row, `${path}.physicalGpus[${index}]`, context),
  )
  for (const [index, gpu] of gpuRows.entries()) {
    if (!hosts.has(gpu.hostKey)) fail(`${path}.physicalGpus[${index}].hostKey`, 'unknown host')
    if (gpu.key) gpuKeys.push(gpu.key)
    if (gpu.uuid) {
      const key = JSON.stringify([gpu.hostKey, gpu.uuid])
      uuidCounts.set(key, (uuidCounts.get(key) ?? 0) + 1)
    }
  }
  unique(gpuKeys, `${path}.physicalGpus`)
  for (const [index, gpu] of gpuRows.entries()) {
    if (!gpu.uuid) continue
    const count = uuidCounts.get(JSON.stringify([gpu.hostKey, gpu.uuid]))
    if (count > 1 && gpu.key)
      fail(
        `${path}.physicalGpus[${index}].key`,
        'a duplicated hardware UUID on one host must be unresolved',
      )
  }
  const resolvedGpus = new Set(gpuKeys)

  const podKeys = data.pods.map((row, index) =>
    validatePod(row, `${path}.pods[${index}]`, context).key,
  )
  unique(podKeys, `${path}.pods`)
  const podsByKey = new Map(
    data.pods.map((row, index) => [podKeys[index], { row, index }]),
  )
  const dockerKeys = data.dockerContainers.map((row, index) =>
    validateDockerContainer(row, `${path}.dockerContainers[${index}]`, context),
  )
  unique(dockerKeys.map((row) => row.key), `${path}.dockerContainers`)
  const dockerByKey = new Map(dockerKeys.map((row) => [row.key, row]))
  for (const [index, row] of dockerKeys.entries()) {
    if (!hosts.has(row.hostKey)) fail(`${path}.dockerContainers[${index}].hostKey`, 'unknown host')
  }

  const placementIds = []
  const placements = data.placements.map((row, index) => {
    const placement = validatePlacement(row, `${path}.placements[${index}]`)
    placementIds.push(placement.placementId)
    if (placement.hostKey && !hosts.has(placement.hostKey))
      fail(`${path}.placements[${index}].hostKey`, 'unknown host')
    if (
      placement.association.state === 'observed' &&
      resolvedGpus.size > 0 &&
      !resolvedGpus.has(placement.association.physicalGpuKey)
    )
      fail(`${path}.placements[${index}].association.physicalGpuKey`, 'unknown physical GPU')
    if (
      placement.kind === 'docker_gpu' &&
      dockerByKey.has(placement.dockerContainerKey) &&
      dockerByKey.get(placement.dockerContainerKey).hostKey !== placement.hostKey
    )
      fail(`${path}.placements[${index}].hostKey`, 'does not own the Docker container')
    if (placement.kind === 'pod_gpu' && !podsByKey.has(placement.podKey))
      fail(`${path}.placements[${index}].podKey`, 'unknown Pod')
    if (placement.kind === 'pod_gpu' && placement.containerKey) {
      const pod = podsByKey.get(placement.podKey)
      const container = pod?.row.containers.find(
        (candidate) => candidate.name === placement.containerName,
      )
      if (pod && container?.key !== placement.containerKey)
        fail(
          `${path}.placements[${index}].containerKey`,
          'does not match the Pod container instance',
        )
    }
    return placement
  })
  unique(placementIds, `${path}.placements`)

  const processRows = data.processes.map((row, index) =>
    validateProcess(row, `${path}.processes[${index}]`, context),
  )
  unique(
    processRows.map((row) => row.key).filter((key) => key !== null),
    `${path}.processes`,
  )
  for (const [index, process] of processRows.entries()) {
    if (process.identity.scope) {
      const scope = process.identity.scope
      if (scope.kind === 'pod_container') {
        const pod = podsByKey.get(scope.podKey)
        if (!pod) fail(`${path}.processes[${index}].identity.scope`, 'unknown Pod')
        const container = pod.row.containers.find((row) => row.name === scope.containerName)
        if (container?.key !== scope.containerKey)
          fail(
            `${path}.processes[${index}].identity.scope`,
            'does not match the Pod container instance',
          )
      } else if (!dockerByKey.has(scope.dockerContainerKey)) {
        fail(`${path}.processes[${index}].identity.scope`, 'unknown Docker container')
      }
    }
    if (process.bindings.state !== 'value') continue
    for (const binding of process.bindings.value)
      if (
        binding.physicalGpuKey !== null &&
        resolvedGpus.size > 0 &&
        !resolvedGpus.has(binding.physicalGpuKey)
      )
        fail(`${path}.processes[${index}].gpuBindings`, 'binding names an unknown physical GPU')
  }

  const claimContext = { placements, generatedAt: claimsContext?.generatedAt }
  const claims = data.claims.map((row, index) =>
    validateClaim(row, `${path}.claims[${index}]`, context, claimContext),
  )
  unique(claims.map((claim) => claim.claimId), `${path}.claims`)
  const activeKeys = new Map()
  for (const claim of claims) {
    if (claim.state !== 'active') continue
    for (const key of claim.keys) {
      if (activeKeys.has(key)) fail(`${path}.claims`, 'two active claims share a proven canonical key')
      activeKeys.set(key, claim.claimId)
    }
  }
  for (const [index, capability] of data.capabilities.entries())
    validateCapability(capability, `${path}.capabilities[${index}]`, context)
  unique(
    data.capabilities.map((row) => row.capability),
    `${path}.capabilities`,
  )
  for (const [index, permission] of data.permissions.entries())
    validatePermission(permission, `${path}.permissions[${index}]`, context)
  unique(
    data.permissions.map((row) => row.operation),
    `${path}.permissions`,
  )
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (!plain(value)) return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  )
}

function validateSnapshot(raw) {
  const row = object(raw, '/', [
    'snapshotId',
    'schemaVersion',
    'generatedAt',
    'data',
    'coverage',
    'freshness',
    'attempts',
  ])
  snapshotIdentity(row.snapshotId, '/snapshotId')
  if (row.schemaVersion !== RESOURCE_SCHEMA_VERSION)
    fail('/schemaVersion', `expected ${RESOURCE_SCHEMA_VERSION}`)
  const generatedAt = timestamp(row.generatedAt, '/generatedAt')
  const context = { observedAt: [] }
  const attempts = validateAttempts(row.attempts, '/attempts', generatedAt)
  const omittedAttempts = validateCoverage(row.coverage, '/coverage')
  for (const attemptId of omittedAttempts)
    if (!attempts.has(attemptId)) fail('/coverage.omissions', `unknown attempt ${attemptId}`)
  validateData(row.data, '/data', context, { generatedAt })
  validateFreshness(row.freshness, '/freshness', generatedAt, context.observedAt)
  for (const attempt of row.attempts) {
    const attemptId = attempt.attemptId
    for (const omission of row.coverage.omissions)
      if (omission.attemptId === attemptId && omission.scope !== attempt.scope)
        fail('/coverage.omissions', 'omission scope does not match its attempt')
  }
  return row
}

export function parseResourceSnapshot(value) {
  return canonical(validateSnapshot(value))
}

export function parseResourceSnapshotJson(value) {
  if (typeof value !== 'string' || value.length > 16 * 1024 * 1024)
    fail('/json', 'expected JSON text no larger than 16 MiB')
  let parsed
  try {
    parsed = JSON.parse(value)
  } catch {
    fail('/json', 'invalid JSON')
  }
  return parseResourceSnapshot(parsed)
}

export function stringifyResourceSnapshot(value) {
  return JSON.stringify(parseResourceSnapshot(value))
}

export function parseClaimRecord(value) {
  const context = { observedAt: [] }
  validateClaim(value, '/claim', context, {})
  return canonical(value)
}

export function parseClaimRecordJson(value) {
  let parsed
  try {
    parsed = JSON.parse(value)
  } catch {
    fail('/json', 'invalid JSON')
  }
  return parseClaimRecord(parsed)
}

export function stringifyClaimRecord(value) {
  return JSON.stringify(parseClaimRecord(value))
}

function validateActionTarget(raw, path) {
  if (!plain(raw)) fail(path, 'expected an action target object')
  const kind = oneOf(
    raw.kind,
    ['process', 'managed_pod', 'managed_container'],
    `${path}.kind`,
  )
  if (kind === 'process') {
    const row = object(raw, path, ['kind', 'key', 'hostKey', 'pid', 'startTicks', 'pidNamespace'])
    hostIdentity(row.hostKey, `${path}.hostKey`)
    const pid = nonnegativeInteger(row.pid, `${path}.pid`, 1)
    safeLabel(row.startTicks, `${path}.startTicks`)
    safeLabel(row.pidNamespace, `${path}.pidNamespace`)
    processIdentityKey(row.key, `${path}.key`)
    if (row.key !== processKey(row.hostKey, pid, row.startTicks, row.pidNamespace))
      fail(`${path}.key`, 'does not match the process instance identity')
    return row
  }
  if (kind === 'managed_pod') {
    const row = object(raw, path, ['kind', 'clusterKey', 'podUid'])
    clusterIdentity(row.clusterKey, `${path}.clusterKey`)
    safeLabel(row.podUid, `${path}.podUid`)
    return row
  }
  const row = object(raw, path, [
    'kind',
    'clusterKey',
    'podUid',
    'containerName',
    'containerInstanceId',
    'containerKey',
  ])
  const cluster = clusterIdentity(row.clusterKey, `${path}.clusterKey`)
  safeLabel(row.podUid, `${path}.podUid`)
  safeLabel(row.containerName, `${path}.containerName`)
  safeLabel(row.containerInstanceId, `${path}.containerInstanceId`)
  containerIdentity(row.containerKey, `${path}.containerKey`)
  if (
    row.containerKey !==
    containerKey(podKey(cluster, row.podUid), row.containerName, row.containerInstanceId)
  )
    fail(`${path}.containerKey`, 'does not match the Pod container instance')
  return row
}

export function parseActionTarget(value) {
  validateActionTarget(value, '/target')
  return canonical(value)
}

export function parseActionPreview(raw) {
  const row = object(raw, '/', [
    'actionId',
    'target',
    'effect',
    'permission',
    'safety',
    'affectedClaims',
    'affectedProcesses',
    'observationCursor',
  ])
  actionIdentity(row.actionId, '/actionId')
  validateActionTarget(row.target, '/target')
  oneOf(row.effect, ['read_logs', 'send_signal', 'stop_managed_job'], '/effect')
  oneOf(row.permission, ['allowed', 'denied', 'needs_operator_approval'], '/permission')
  if (!plain(row.safety)) fail('/safety', 'expected a safety object')
  if (row.safety.state === 'managed_identity_verified') {
    const safety = object(row.safety, '/safety', ['state', 'evidence'])
    list(safety.evidence, '/safety/evidence', { min: 1, max: 16 })
    for (const [index, evidence] of safety.evidence.entries())
      oneOf(
        evidence,
        ['managed_launch_record', 'process_identity_match', 'container_identity_match', 'pod_uid_match'],
        `/safety/evidence[${index}]`,
      )
    unique(safety.evidence, '/safety/evidence')
  } else if (row.safety.state === 'refused') {
    const safety = object(row.safety, '/safety', ['state', 'reasons'])
    list(safety.reasons, '/safety/reasons', { min: 1, max: 16 })
    for (const [index, reason] of safety.reasons.entries())
      oneOf(
        reason,
        ['unmanaged_process', 'stale_observation', 'identity_mismatch', 'name_only_target', 'permission_denied'],
        `/safety/reasons[${index}]`,
      )
    unique(safety.reasons, '/safety/reasons')
  } else fail('/safety.state', 'expected managed_identity_verified or refused')
  if (
    ['send_signal', 'stop_managed_job'].includes(row.effect) &&
    row.safety.state !== 'managed_identity_verified'
  )
    fail('/safety', 'signals and stops need verified managed identity')
  list(row.affectedClaims, '/affectedClaims', { max: 256 })
  row.affectedClaims.forEach((value, index) => claimIdentity(value, `/affectedClaims[${index}]`))
  unique(row.affectedClaims, '/affectedClaims')
  list(row.affectedProcesses, '/affectedProcesses', { max: 4096 })
  row.affectedProcesses.forEach((value, index) =>
    processIdentityKey(value, `/affectedProcesses[${index}]`),
  )
  unique(row.affectedProcesses, '/affectedProcesses')
  validateContinue(row.observationCursor, '/observationCursor')
  return canonical(row)
}

export function parseActionPreviewJson(value) {
  let parsed
  try {
    parsed = JSON.parse(value)
  } catch {
    fail('/json', 'invalid JSON')
  }
  return parseActionPreview(parsed)
}

export function stringifyActionPreview(value) {
  return JSON.stringify(parseActionPreview(value))
}
