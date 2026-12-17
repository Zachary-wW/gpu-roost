import { createHash, randomUUID } from 'node:crypto'
import {
  clusterKey,
  containerKey,
  dockerContainerKey,
  hostKey,
  nodeKey,
  parseResourceSnapshot,
  physicalGpuKey,
  podKey,
  workloadKey,
} from './resource-contract.mjs'
import { collectHostGpuSnapshot, verifiedMachineIdentity } from './host-gpu.mjs'
import { collectContainerProcesses } from './process-read.mjs'
import { collectHostLaunchRecords } from './host-gpu.mjs'
import * as transport from './transport.mjs'

const KUBE_SOURCE = 'remote-fleet/kubernetes-placements@1'
const KUBE_IDENTITY_SOURCE = 'remote-fleet/kubernetes-cluster-identity@1'
const DOCKER_SOURCE = 'remote-fleet/docker-placements@1'

class CollectionError extends Error {
  constructor(reason, message) {
    super(message || reason)
    this.name = 'CollectionError'
    this.reason = reason
  }
}

const iso = (time) => new Date(time).toISOString()
const clockMs = (clock, fallback = Date.now) => {
  const value = clock()
  return value instanceof Date ? value.getTime() : value ?? fallback()
}
const clean = (value) => String(value ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 500)
const attemptId = () => 'attempt:' + randomUUID()
const snapshotId = () => 'snapshot:' + randomUUID()

function errorReason(error) {
  if (error?.reason) return error.reason
  const text = String(error?.message || error || '').toLowerCase()
  if (error?.killed || error?.code === 'ETIMEDOUT' || /超时|timed?\s*out/.test(text))
    return 'timeout'
  if (/permission|denied|未授权|拒绝访问/.test(text)) return 'permission_denied'
  if (/unsupported|not supported|unknown option|invalid option|不支持|未知选项/.test(text))
    return 'unsupported'
  if (/not found|command not found|未找到/.test(text)) return 'not_found'
  if (/parse|json|invalid|无法解析/.test(text)) return 'parse_error'
  return 'transport_error'
}

function observationState(value, observedAt, validUntil, source) {
  return { state: 'value', value, observedAt, source, validity: { validUntil } }
}

function observationUnknown(reason, observedAt, validUntil, source) {
  return { state: 'unknown', reason, observedAt, source, validity: { validUntil } }
}

function attempt(scope, source, startedAt, completedAt, outcome, reason, message) {
  const row = {
    attemptId: attemptId(),
    scope,
    source,
    startedAt: iso(startedAt),
    completedAt: iso(completedAt),
    outcome,
  }
  if (reason)
    row.error = {
      reason,
      message: clean(message || reason) || reason,
      retriable: ['timeout', 'transport_error', 'source_unavailable'].includes(reason),
    }
  return row
}

function stablePlacementId(...parts) {
  return (
    'placement:' +
    createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  )
}

function commandFor(connection, argv) {
  return transport.command({ ...connection, cwd: '' }, argv)
}

function rootRegistryHost(row, rows) {
  let current = row
  const seen = new Set()
  while (current?.parent && !seen.has(current.parent)) {
    seen.add(current.parent)
    current = rows.find((candidate) => candidate.name === current.parent)
  }
  return current && (!current.kind || current.kind === 'host') ? current : null
}

function registryHostForName(name, rows) {
  const row = rows.find((candidate) => candidate.name === name)
  return row ? rootRegistryHost(row, rows) : null
}

function parseJson(text, message) {
  try {
    return JSON.parse(text)
  } catch {
    throw new CollectionError('parse_error', message)
  }
}

function normalizeApiServer(value) {
  if (typeof value !== 'string' || !value) return null
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) return null
    url.search = ''
    url.hash = ''
    url.pathname = url.pathname.replace(/\/+$/, '') || '/'
    return url.toString()
  } catch {
    return null
  }
}

// Identity comes from the API server and the CA that verifies it. Context,
// kubeconfig filenames, and locally chosen cluster names never enter the key.
export function parseClusterIdentity(text, requestedContext) {
  const document = parseJson(text, '无法解析 kubeconfig 身份信息')
  const contextName = requestedContext || document['current-context']
  const context = Array.isArray(document.contexts)
    ? document.contexts.find((entry) => entry?.name === contextName)
    : null
  const clusterName = context?.context?.cluster
  const cluster = Array.isArray(document.clusters)
    ? document.clusters.find((entry) => entry?.name === clusterName)
    : null
  const server = normalizeApiServer(cluster?.cluster?.server)
  const ca = cluster?.cluster?.['certificate-authority-data']
  if (!server || typeof ca !== 'string' || !ca)
    throw new CollectionError(
      'identity_unresolved',
      'Kubernetes 集群身份需要 API server 地址和可验证的 CA 证书',
    )
  let certificate
  try {
    certificate = Buffer.from(ca, 'base64').toString('utf8').replace(/\r\n/g, '\n').trim()
  } catch {
    certificate = ''
  }
  if (!certificate.includes('-----BEGIN CERTIFICATE-----'))
    throw new CollectionError('identity_unresolved', 'kubeconfig 中没有有效的 CA 证书数据')
  const issuer =
    'x509-ca-sha256:' +
    createHash('sha256')
      .update(certificate + '\n')
      .digest('hex')
  return {
    key: clusterKey(issuer, server),
    issuer,
    apiServerIdentity: server,
  }
}

function apiGroup(apiVersion) {
  const slash = apiVersion.indexOf('/')
  return slash < 0 ? '' : apiVersion.slice(0, slash)
}

function workloadRefs(ownerReferences, namespace, observedAt, validUntil) {
  if (ownerReferences === undefined || ownerReferences === null)
    return observationState([], observedAt, validUntil, KUBE_SOURCE)
  if (!Array.isArray(ownerReferences))
    return observationUnknown('parse_error', observedAt, validUntil, KUBE_SOURCE)
  const refs = []
  for (const owner of ownerReferences) {
    if (owner?.controller !== true) continue
    if (
      typeof owner.apiVersion !== 'string' ||
      typeof owner.kind !== 'string' ||
      typeof owner.name !== 'string' ||
      typeof owner.uid !== 'string' ||
      !owner.kind ||
      !owner.name ||
      !owner.uid
    )
      return observationUnknown('identity_unresolved', observedAt, validUntil, KUBE_SOURCE)
    refs.push({
      key: workloadKey(apiGroup(owner.apiVersion), owner.kind, namespace, owner.name, owner.uid),
      apiGroup: apiGroup(owner.apiVersion),
      kind: owner.kind,
      namespace,
      name: owner.name,
      controllerUid: owner.uid,
    })
  }
  refs.sort((left, right) => left.key.localeCompare(right.key))
  return observationState(refs, observedAt, validUntil, KUBE_SOURCE)
}

function normalizedContainerId(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.length <= 512 && !trimmed.includes('\0') ? trimmed : null
}

function quantity(value) {
  if (Number.isSafeInteger(value) && value > 0) return value
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function isNvidiaGpuResource(name) {
  return typeof name === 'string' && /^nvidia\.com\/(?:gpu(?:\.|$)|mig-|mps(?:\.|$)|time-slicing)/i.test(name)
}

function gpuAllocations(specContainer, statusContainer) {
  const result = new Map()
  for (const field of ['requests', 'limits']) {
    const resources = specContainer?.resources?.[field]
    if (!resources || typeof resources !== 'object') continue
    for (const [name, raw] of Object.entries(resources)) {
      if (!isNvidiaGpuResource(name)) continue
      const count = quantity(raw)
      if (count) result.set(name, Math.max(result.get(name) ?? 0, count))
    }
  }
  const allocated = statusContainer?.allocatedResources
  if (allocated && typeof allocated === 'object') {
    for (const [name, raw] of Object.entries(allocated)) {
      if (!isNvidiaGpuResource(name)) continue
      const count = quantity(raw)
      if (count) result.set(name, Math.max(result.get(name) ?? 0, count))
    }
  }
  return [...result].map(([resourceName, amount]) => ({
    kind: 'extended_resource',
    resourceName,
    quantity: amount,
  }))
}

function statusContainerMap(status) {
  const result = new Map()
  for (const field of [
    'initContainerStatuses',
    'containerStatuses',
    'ephemeralContainerStatuses',
  ]) {
    if (!Array.isArray(status?.[field])) continue
    for (const row of status[field])
      if (row && typeof row.name === 'string' && !result.has(row.name)) result.set(row.name, row)
  }
  return result
}

function readPodRecord(
  raw,
  { cluster, namespace, observedAt, validUntil },
) {
  if (!raw || typeof raw !== 'object')
    throw new CollectionError('parse_error', 'Kubernetes Pod 记录不是对象')
  const uid = raw.metadata?.uid
  const name = raw.metadata?.name
  const podNamespace = raw.metadata?.namespace || namespace
  if (
    typeof uid !== 'string' ||
    !uid ||
    typeof name !== 'string' ||
    !name ||
    podNamespace !== namespace
  )
    throw new CollectionError('parse_error', 'Kubernetes Pod 缺少 UID、名称或匹配的命名空间')
  const key = podKey(cluster, uid)
  const specContainers = [
    ...(Array.isArray(raw.spec?.initContainers) ? raw.spec.initContainers : []),
    ...(Array.isArray(raw.spec?.containers) ? raw.spec.containers : []),
  ]
  if (!specContainers.length)
    throw new CollectionError('parse_error', 'Kubernetes Pod 没有可识别的容器')
  const statuses = statusContainerMap(raw.status)
  const seen = new Set()
  const containers = []
  const allocations = new Map()
  for (const specContainer of specContainers) {
    const containerName = specContainer?.name
    if (typeof containerName !== 'string' || !containerName || seen.has(containerName))
      throw new CollectionError('parse_error', 'Kubernetes Pod 容器名称无效或重复')
    seen.add(containerName)
    const status = statuses.get(containerName)
    const instanceId = normalizedContainerId(status?.containerID)
    const instanceObservation = instanceId
      ? observationState(instanceId, observedAt, validUntil, KUBE_SOURCE)
      : observationUnknown(
          status ? 'identity_unresolved' : 'not_collected',
          observedAt,
          validUntil,
          KUBE_SOURCE,
        )
    const container = {
      name: containerName,
      instanceId: instanceObservation,
      ...(instanceId
        ? {
            key: containerKey(key, containerName, instanceId),
            identity: { state: 'resolved' },
          }
        : {
            key: null,
            identity: {
              state: 'unresolved',
              reason: status ? 'instance_id_missing' : 'runtime_not_observed',
            },
          }),
    }
    containers.push(container)
    allocations.set(containerName, gpuAllocations(specContainer, status))
  }
  const phase = raw.status?.phase
  const nodeName =
    typeof raw.spec?.nodeName === 'string' && raw.spec.nodeName
      ? raw.spec.nodeName.slice(0, 512)
      : null
  const record = {
    key,
    clusterKey: cluster,
    namespace,
    name,
    uid,
    phase:
      typeof phase === 'string' && phase
        ? observationState(phase, observedAt, validUntil, KUBE_SOURCE)
        : observationUnknown('not_collected', observedAt, validUntil, KUBE_SOURCE),
    nodeName:
      nodeName === null
        ? observationState(null, observedAt, validUntil, KUBE_SOURCE)
        : observationState(nodeName, observedAt, validUntil, KUBE_SOURCE),
    node:
      nodeName === null
        ? observationState(null, observedAt, validUntil, KUBE_SOURCE)
        : observationUnknown('identity_unresolved', observedAt, validUntil, KUBE_SOURCE),
    containers,
    workloadRefs: workloadRefs(
      raw.metadata?.ownerReferences,
      namespace,
      observedAt,
      validUntil,
    ),
  }
  return { record, allocations }
}

export function parseKubernetesPods(
  text,
  { cluster, namespace, observedAt, validUntil },
) {
  const document = parseJson(text, '无法解析 Kubernetes Pod 列表')
  const items = Array.isArray(document?.items)
    ? document.items
    : document?.kind === 'Pod'
      ? [document]
      : null
  if (!items) throw new CollectionError('parse_error', 'Kubernetes Pod 列表缺少 items')
  return items
    .map((item) => readPodRecord(item, { cluster, namespace, observedAt, validUntil }))
    .sort((left, right) => left.record.key.localeCompare(right.record.key))
}

function parsePodIdentity(text) {
  const raw = parseJson(text, '无法解析 Kubernetes Pod 身份')
  const uid = raw?.metadata?.uid
  const name = raw?.metadata?.name
  if (typeof uid !== 'string' || !uid || typeof name !== 'string' || !name)
    throw new CollectionError('identity_unresolved', 'Kubernetes Pod 身份缺少 UID 或名称')
  const containers = new Map()
  for (const [containerName, status] of statusContainerMap(raw.status))
    containers.set(containerName, normalizedContainerId(status?.containerID))
  return { uid, name, containers }
}

export function parseKubernetesNode(text, cluster) {
  const raw = parseJson(text, '无法解析 Kubernetes Node')
  const name = raw?.metadata?.name
  const uid = raw?.metadata?.uid
  if (typeof name !== 'string' || !name)
    throw new CollectionError('parse_error', 'Kubernetes Node 缺少名称')
  const info = raw.status?.nodeInfo || {}
  const machineIdentity = verifiedMachineIdentity({
    machineId: info.machineID,
    productUuid: info.systemUUID,
  })
  const key = typeof uid === 'string' && uid ? nodeKey(cluster, uid) : null
  return {
    name,
    uid: typeof uid === 'string' && uid ? uid : null,
    key,
    machineIdentity,
    hostKey: key && machineIdentity ? hostKey(machineIdentity) : null,
  }
}

// This reads only devices made visible to one already allocated container.
// Its result is evidence for a placement and is never appended to host GPUs.
export function parseVisibleGpuDevices(text) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const physical = []
  const mig = []
  let currentParent = null
  let recognized = 0
  for (const line of lines) {
    if (line.startsWith('GPU ') && /^GPU\s+\d+\s*:/.test(line)) {
      recognized++
      const uuid = /\(UUID:\s*([^)\s]+)\)/.exec(line)?.[1] || null
      currentParent = uuid
      if (uuid) physical.push({ uuid, kind: 'physical', parentUuid: null })
      continue
    }
    if (/^MIG\s+\S+\s+Device\s+\d+\s*:/.test(line)) {
      recognized++
      const uuid = /\(UUID:\s*([^)\s]+)\)/.exec(line)?.[1] || null
      if (uuid)
        mig.push({
          uuid,
          kind: 'mig',
          parentUuid: currentParent,
        })
    }
  }
  if (!recognized && lines.length && !/no devices were found/i.test(text))
    throw new CollectionError('parse_error', '无法解析 nvidia-smi -L 输出')
  const parentsWithMig = new Set(mig.map((row) => row.parentUuid).filter(Boolean))
  const devices = [
    ...physical.filter((row) => !parentsWithMig.has(row.uuid)),
    ...mig,
  ]
  const unique = new Map()
  for (const device of devices) {
    if (!unique.has(device.uuid)) unique.set(device.uuid, device)
  }
  return [...unique.values()].sort((left, right) => left.uuid.localeCompare(right.uuid))
}

function isGpuUuid(value) {
  return typeof value === 'string' && /^(?:GPU|MIG)-[A-Za-z0-9-]{4,180}$/i.test(value)
}

export function parseDockerInspect(text, { observedAt, validUntil }) {
  const document = parseJson(text, '无法解析 Docker inspect 输出')
  const raw = Array.isArray(document) ? document[0] : document
  if (!raw || typeof raw !== 'object')
    throw new CollectionError('parse_error', 'Docker inspect 没有容器记录')
  const runtimeId = raw.Id
  const rawName = raw.Name
  if (typeof runtimeId !== 'string' || !runtimeId || typeof rawName !== 'string' || !rawName)
    throw new CollectionError('parse_error', 'Docker 容器缺少运行时 ID 或名称')
  const name = rawName.replace(/^\/+/, '').slice(0, 512)
  if (!name) throw new CollectionError('parse_error', 'Docker 容器名称为空')
  const status =
    raw.State?.Status ||
    (raw.State?.Running === true
      ? 'running'
      : raw.State?.Running === false
        ? 'stopped'
        : raw.Status)
  const image = raw.Image
  const imageDigest =
    typeof image === 'string' && /^sha256:[0-9a-f]{64}$/i.test(image)
      ? image
      : null
  const requests = Array.isArray(raw.HostConfig?.DeviceRequests)
    ? raw.HostConfig.DeviceRequests
    : []
  const gpuRequests = requests.filter((request) => {
    const capabilities = Array.isArray(request?.Capabilities)
      ? request.Capabilities.flat()
      : []
    return (
      String(request?.Driver || '').toLowerCase() === 'nvidia' ||
      capabilities.some((value) => String(value).toLowerCase() === 'gpu')
    )
  })
  const runtime = String(raw.HostConfig?.Runtime || '')
  const env = Array.isArray(raw.Config?.Env) ? raw.Config.Env : []
  const visible = env
    .filter((entry) => typeof entry === 'string' && entry.startsWith('NVIDIA_VISIBLE_DEVICES='))
    .at(-1)
    ?.slice('NVIDIA_VISIBLE_DEVICES='.length)
  const gpuRuntimeConfigured =
    gpuRequests.length > 0 ||
    /nvidia/i.test(runtime)
  const deviceMountsGpu = (raw.HostConfig?.Devices || []).some(
    (device) =>
      typeof device?.PathOnHost === 'string' && device.PathOnHost.startsWith('/dev/nvidia'),
  )
  const visibleRequestsGpu =
    gpuRuntimeConfigured &&
    typeof visible === 'string' &&
    visible.trim() !== '' &&
    !/^(?:none|void)$/i.test(visible.trim())
  const runtimeDeclaresGpu =
    gpuRequests.length > 0 || deviceMountsGpu || visibleRequestsGpu
  const candidates = []
  for (const request of gpuRequests)
    if (Array.isArray(request.DeviceIDs)) candidates.push(...request.DeviceIDs)
  if (gpuRuntimeConfigured && visible && !/^(?:all|none|void)$/i.test(visible.trim()))
    candidates.push(...visible.split(','))
  const explicit = []
  let unresolved = runtimeDeclaresGpu && !candidates.length
  for (const candidate of candidates) {
    const value = String(candidate).trim()
    if (isGpuUuid(value)) explicit.push(value)
    else if (value) unresolved = true
  }
  const uuids = [...new Set(explicit)]
  return {
    record: {
      runtimeId,
      name,
      imageDigest:
        imageDigest === null
          ? observationUnknown('unsupported', observedAt, validUntil, DOCKER_SOURCE)
          : observationState(imageDigest, observedAt, validUntil, DOCKER_SOURCE),
      state:
        typeof status === 'string' && status
          ? observationState(status, observedAt, validUntil, DOCKER_SOURCE)
          : observationUnknown('not_collected', observedAt, validUntil, DOCKER_SOURCE),
    },
    gpu: { requested: runtimeDeclaresGpu, uuids, unresolved },
  }
}

function kubeArgs(cluster, args, { namespace = true, timeout = true } = {}) {
  const result = [
    'kubectl',
    '--kubeconfig=' + cluster.kubeconfig,
    '--context=' + cluster.context,
  ]
  if (namespace) result.push('--namespace=' + cluster.namespace)
  if (timeout) result.push('--request-timeout=8s')
  result.push(...args)
  return result
}

async function captureCommand(context, connection, argv) {
  context.signal?.throwIfAborted()
  const routed = await context.route(connection)
  return context.remote.capture(
    routed,
    commandFor(connection, argv),
    context.signal,
  )
}

function readPhysicalGpuIndex(hostSnapshot) {
  const byHostAndUuid = new Map()
  for (const gpu of hostSnapshot.data.physicalGpus) {
    if (gpu.identity.state !== 'resolved' || !gpu.key || gpu.gpuUuid.state !== 'value') continue
    byHostAndUuid.set(JSON.stringify([gpu.hostKey, gpu.gpuUuid.value]), gpu.key)
  }
  return byHostAndUuid
}

async function collectKubernetes(
  rows,
  hostSnapshot,
  context,
  requestedRoots,
) {
  const result = {
    pods: [],
    placements: [],
    attempts: [],
    scopes: [],
    statuses: [],
    ownerStatuses: [],
  }
  const physical = readPhysicalGpuIndex(hostSnapshot)
  const knownHosts = new Set(hostSnapshot.data.hosts.map((host) => host.key))
  const podKeys = new Set()
  const placementIds = new Set()
  const nodeCache = new Map()
  const clusterRows = rows.filter(
    (row) =>
      row.kind === 'cluster' &&
      (!requestedRoots ||
        requestedRoots.has(rootRegistryHost(row, rows)?.name)),
  )

  for (const cluster of clusterRows) {
    const pinned = context.pinnedOnly
      ? rows.filter((row) => row.kind === 'pod' && row.parent === cluster.name)
      : null
    if (pinned && !pinned.length) continue
    const host = rootRegistryHost(cluster, rows)
    if (!host) {
      const now = clockMs(context.clock)
      const failed = attempt(
        `kubernetes-identity:${cluster.name}`,
        KUBE_IDENTITY_SOURCE,
        now,
        now,
        'failed',
        'identity_unresolved',
        '找不到 Kubernetes 命令所在的 SSH 主机',
      )
      result.attempts.push(failed)
      result.scopes.push({
        scope: failed.scope,
        attempt: failed,
        complete: false,
        reason: 'identity_unresolved',
      })
      result.statuses.push({ state: 'unavailable', reason: 'identity_unresolved' })
      result.ownerStatuses.push({ state: 'unavailable', reason: 'identity_unresolved' })
      continue
    }

    const identityScope = `kubernetes-identity:${cluster.name}`
    const identityStarted = clockMs(context.clock)
    let identity
    try {
      const text = await captureCommand(
        context,
        host,
        kubeArgs(
          cluster,
          ['config', 'view', '--minify', '--flatten', '--output=json'],
          { namespace: false, timeout: false },
        ),
      )
      identity = parseClusterIdentity(text, cluster.context)
      const completed = Math.max(identityStarted, clockMs(context.clock))
      const ok = attempt(
        identityScope,
        KUBE_IDENTITY_SOURCE,
        identityStarted,
        completed,
        'complete',
      )
      result.attempts.push(ok)
      result.scopes.push({ scope: identityScope, attempt: ok, complete: true })
    } catch (error) {
      context.signal?.throwIfAborted()
      const completed = Math.max(identityStarted, clockMs(context.clock))
      const reason = errorReason(error)
      const failed = attempt(
        identityScope,
        KUBE_IDENTITY_SOURCE,
        identityStarted,
        completed,
        'failed',
        reason,
        error?.message,
      )
      result.attempts.push(failed)
      result.scopes.push({
        scope: identityScope,
        attempt: failed,
        complete: false,
        reason,
      })
      result.statuses.push({ state: 'unavailable', reason })
      result.ownerStatuses.push({ state: 'unavailable', reason })
      continue
    }

    const podsScope = `pods:${identity.key}:${cluster.namespace}`
    const podsStarted = clockMs(context.clock)
    let pods
    let podsCompleted
    try {
      const text = await captureCommand(
        context,
        host,
        kubeArgs(cluster, [
          'get',
          'pods',
          ...new Set(pinned?.map((row) => row.pod)),
          '--output=json',
        ]),
      )
      podsCompleted = Math.max(podsStarted, clockMs(context.clock))
      const observedAt = iso(podsCompleted)
      const validUntil = iso(podsCompleted + context.maxAgeMs)
      pods = parseKubernetesPods(text, {
        cluster: identity.key,
        namespace: cluster.namespace,
        observedAt,
        validUntil,
      })
      // Never probe a replacement Pod or another container under an MCP grant.
      if (pinned) {
        pods = pods.filter(({ record }) => {
          record.containers = record.containers.filter((container) =>
            pinned.some((row) =>
              row.pod === record.name && row.uid === record.uid && row.container === container.name,
            ),
          )
          return record.containers.length > 0
        })
      }
      const ok = attempt(podsScope, KUBE_SOURCE, podsStarted, podsCompleted, 'complete')
      result.attempts.push(ok)
      result.scopes.push({ scope: podsScope, attempt: ok, complete: true })
      result.statuses.push({ state: 'available' })
      result.ownerStatuses.push({ state: 'available' })
    } catch (error) {
      context.signal?.throwIfAborted()
      const completed = Math.max(podsStarted, clockMs(context.clock))
      const reason = errorReason(error)
      const failed = attempt(
        podsScope,
        KUBE_SOURCE,
        podsStarted,
        completed,
        'failed',
        reason,
        error?.message,
      )
      result.attempts.push(failed)
      result.scopes.push({
        scope: podsScope,
        attempt: failed,
        complete: false,
        reason,
      })
      result.statuses.push({ state: 'unavailable', reason })
      result.ownerStatuses.push({ state: 'unavailable', reason })
      continue
    }

    const nodeNames = [
      ...new Set(
        pods
          .map((pod) => pod.record.nodeName?.value)
          .filter((value) => typeof value === 'string' && value),
      ),
    ]
    for (const nodeName of nodeNames) {
      const cacheKey = JSON.stringify([identity.key, nodeName])
      let resolved = nodeCache.get(cacheKey)
      if (!resolved) {
        const nodeScope = `kubernetes-node:${identity.key}:${nodeName}`
        const nodeStarted = clockMs(context.clock)
        try {
          const text = await captureCommand(
            context,
            host,
            kubeArgs(cluster, ['get', 'node', nodeName, '--output=json'], {
              namespace: false,
            }),
          )
          const node = parseKubernetesNode(text, identity.key)
          if (node.name !== nodeName)
            throw new CollectionError('identity_unresolved', '返回了另一个 Kubernetes 节点')
          const completed = Math.max(nodeStarted, clockMs(context.clock))
          const ok = attempt(nodeScope, KUBE_SOURCE, nodeStarted, completed, 'complete')
          result.attempts.push(ok)
          result.scopes.push({ scope: nodeScope, attempt: ok, complete: true })
          resolved = {
            key: node.key,
            name: node.name,
            hostKey:
              node.hostKey && knownHosts.has(node.hostKey) ? node.hostKey : null,
            reason: node.key ? null : 'identity_unresolved',
            observedAt: iso(completed),
            validUntil: iso(completed + context.maxAgeMs),
          }
        } catch (error) {
          context.signal?.throwIfAborted()
          const completed = Math.max(nodeStarted, clockMs(context.clock))
          const reason = errorReason(error)
          const failed = attempt(
            nodeScope,
            KUBE_SOURCE,
            nodeStarted,
            completed,
            'failed',
            reason,
            error?.message,
          )
          result.attempts.push(failed)
          result.scopes.push({
            scope: nodeScope,
            attempt: failed,
            complete: false,
            reason,
          })
          resolved = {
            key: null,
            name: nodeName,
            hostKey: null,
            reason,
            observedAt: iso(completed),
            validUntil: iso(completed + context.maxAgeMs),
          }
        }
        nodeCache.set(cacheKey, resolved)
      }
      for (const pod of pods) {
        if (pod.record.nodeName?.value !== nodeName) continue
        pod.record.node = resolved.key
          ? observationState(
              { key: resolved.key, name: resolved.name },
              resolved.observedAt,
              resolved.validUntil,
              KUBE_SOURCE,
            )
          : observationUnknown(
              resolved.reason || 'identity_unresolved',
              resolved.observedAt,
              resolved.validUntil,
              KUBE_SOURCE,
            )
        pod.nodeHostKey = resolved.hostKey
      }
    }

    const candidates = []
    for (const pod of pods) {
      if (!podKeys.has(pod.record.key)) {
        podKeys.add(pod.record.key)
        result.pods.push(pod.record)
      }
      for (const container of pod.record.containers) {
        const allocations = pod.allocations.get(container.name) || []
        if (context.probePodDevices && allocations.length) candidates.push({ pod, container, allocations })
      }
    }

    let execAllowed = false
    if (candidates.some((candidate) => candidate.pod.record.phase.value === 'Running')) {
      const authScope = `kubernetes-pod-exec:${identity.key}:${cluster.namespace}`
      const authStarted = clockMs(context.clock)
      try {
        const output = await captureCommand(
          context,
          host,
          kubeArgs(cluster, ['auth', 'can-i', 'create', 'pods/exec']),
        )
        const completed = Math.max(authStarted, clockMs(context.clock))
        execAllowed = output.trim().toLowerCase() === 'yes'
        if (execAllowed) {
          const ok = attempt(authScope, KUBE_SOURCE, authStarted, completed, 'complete')
          result.attempts.push(ok)
          result.scopes.push({ scope: authScope, attempt: ok, complete: true })
        } else {
          const failed = attempt(
            authScope,
            KUBE_SOURCE,
            authStarted,
            completed,
            'failed',
            'permission_denied',
            '当前 Kubernetes 凭据没有创建 pods/exec 的权限',
          )
          result.attempts.push(failed)
          result.scopes.push({
            scope: authScope,
            attempt: failed,
            complete: false,
            reason: 'permission_denied',
          })
        }
      } catch (error) {
        context.signal?.throwIfAborted()
        const completed = Math.max(authStarted, clockMs(context.clock))
        const reason =
          ['timeout', 'transport_error'].includes(errorReason(error))
            ? errorReason(error)
            : 'permission_denied'
        const failed = attempt(
          authScope,
          KUBE_SOURCE,
          authStarted,
          completed,
          'failed',
          reason,
          error?.message,
        )
        result.attempts.push(failed)
        result.scopes.push({
          scope: authScope,
          attempt: failed,
          complete: false,
          reason,
        })
      }
    }

    for (const candidate of candidates) {
      const { pod, container, allocations } = candidate
      const podRecord = pod.record
      const visible = []
      const deviceScope = `kubernetes-pod-gpu:${podRecord.key}:${container.name}`
      if (
        execAllowed &&
        podRecord.phase.state === 'value' &&
        podRecord.phase.value === 'Running' &&
        container.identity.state === 'resolved'
      ) {
        const started = clockMs(context.clock)
        let reason = null
        let message
        try {
          const getPod = () =>
            captureCommand(
              context,
              host,
              kubeArgs(cluster, ['get', 'pod', podRecord.name, '--output=json']),
            )
          const before = parsePodIdentity(await getPod())
          if (
            before.uid !== podRecord.uid ||
            before.containers.get(container.name) !== container.instanceId.value
          )
            throw new CollectionError('identity_unresolved', 'Pod UID 或容器实例在读取 GPU 前已变化')
          const output = await captureCommand(
            context,
            host,
            kubeArgs(cluster, [
              'exec',
              '-i',
              podRecord.name,
              '-c',
              container.name,
              '--',
              'nvidia-smi',
              '-L',
            ]),
          )
          const after = parsePodIdentity(await getPod())
          if (
            after.uid !== podRecord.uid ||
            after.containers.get(container.name) !== container.instanceId.value
          )
            throw new CollectionError('identity_unresolved', 'Pod UID 或容器实例在读取 GPU 后已变化')
          visible.push(...parseVisibleGpuDevices(output))
          const completed = Math.max(started, clockMs(context.clock))
          const ok = attempt(deviceScope, KUBE_SOURCE, started, completed, 'complete')
          result.attempts.push(ok)
          result.scopes.push({ scope: deviceScope, attempt: ok, complete: true })
        } catch (error) {
          context.signal?.throwIfAborted()
          reason = errorReason(error)
          message = error?.message
          const completed = Math.max(started, clockMs(context.clock))
          const failed = attempt(
            deviceScope,
            KUBE_SOURCE,
            started,
            completed,
            'failed',
            reason,
            message,
          )
          result.attempts.push(failed)
          result.scopes.push({
            scope: deviceScope,
            attempt: failed,
            complete: false,
            reason,
          })
        }
      }

      if (!visible.length) {
        for (const allocation of allocations) {
          const host = pod.nodeHostKey || undefined
          const reason =
            !host
              ? 'node_unmapped'
              : container.identity.state !== 'resolved'
                ? 'container_identity_missing'
                : 'allocation_unresolved'
          const placement = {
            kind: 'pod_gpu',
            placementId: stablePlacementId(
              'pod_gpu',
              podRecord.key,
              container.name,
              container.key || 'unresolved',
              allocation.resourceName,
            ),
            podKey: podRecord.key,
            containerName: container.name,
            containerKey: container.key,
            ...(host ? { hostKey: host } : {}),
            gpuUuid: null,
            allocation,
            association: {
              state: 'unresolved',
              reason,
              evidence: [
                'device_plugin',
                ...(host ? ['node_identity'] : []),
              ],
            },
          }
          if (!placementIds.has(placement.placementId)) {
            placementIds.add(placement.placementId)
            result.placements.push(placement)
          }
        }
        continue
      }

      for (const device of visible) {
        const host = pod.nodeHostKey || undefined
        let physicalGpu = null
        if (host) {
          const physicalUuid = device.kind === 'mig' ? device.parentUuid : device.uuid
          if (physicalUuid)
            physicalGpu = physical.get(JSON.stringify([host, physicalUuid])) || null
        }
        const evidence = [
          'device_plugin',
          'container_visible_devices',
          ...(host ? ['node_identity'] : []),
        ]
        const placement = {
          kind: 'pod_gpu',
          placementId: stablePlacementId(
            'pod_gpu',
            podRecord.key,
            container.name,
            container.key || 'unresolved',
            device.uuid,
          ),
          podKey: podRecord.key,
          containerName: container.name,
          containerKey: container.key,
          ...(host ? { hostKey: host } : {}),
          gpuUuid: device.uuid,
          ...(device.kind === 'mig' && device.parentUuid
            ? { parentGpuUuid: device.parentUuid }
            : {}),
          allocation: allocations[0],
          association: physicalGpu
            ? { state: 'observed', physicalGpuKey: physicalGpu, evidence }
            : {
                state: 'unresolved',
                reason: host ? 'device_unmapped' : 'node_unmapped',
                evidence,
              },
        }
        if (!placementIds.has(placement.placementId)) {
          placementIds.add(placement.placementId)
          result.placements.push(placement)
        }
      }
    }
  }
  return result
}

async function collectDocker(rows, hostSnapshot, context, requestedRoots) {
  const result = {
    containers: [],
    placements: [],
    attempts: [],
    scopes: [],
    statuses: [],
  }
  const physical = readPhysicalGpuIndex(hostSnapshot)
  const knownHosts = hostSnapshot.data.hosts
  const seenReads = new Set()
  const seenContainers = new Set()
  const placementIds = new Set()
  const dockerRows = rows.filter(
    (row) =>
      row.kind === 'docker' &&
      (!requestedRoots ||
        requestedRoots.has(rootRegistryHost(row, rows)?.name)),
  )

  for (const shortcut of dockerRows) {
    const host = rootRegistryHost(shortcut, rows)
    const hostRecord = host
      ? knownHosts.find((candidate) => candidate.connectionRefs.includes(host.name))
      : null
    const scope = `docker-container:${hostRecord?.key || shortcut.parent}:${shortcut.container}`
    if (!host || !hostRecord) {
      const now = clockMs(context.clock)
      const failed = attempt(
        scope,
        DOCKER_SOURCE,
        now,
        now,
        'failed',
        'identity_unresolved',
        'Docker 容器所在主机身份尚未验证',
      )
      result.attempts.push(failed)
      result.scopes.push({
        scope,
        attempt: failed,
        complete: false,
        reason: 'identity_unresolved',
      })
      result.statuses.push({ state: 'unavailable', reason: 'identity_unresolved' })
      continue
    }
    const readKey = JSON.stringify([hostRecord.key, shortcut.container])
    if (seenReads.has(readKey)) continue
    seenReads.add(readKey)
    const started = clockMs(context.clock)
    try {
      const text = await captureCommand(
        context,
        host,
        ['docker', 'inspect', '--type=container', '--format={{json .}}', shortcut.container],
      )
      const completed = Math.max(started, clockMs(context.clock))
      const observedAt = iso(completed)
      const validUntil = iso(completed + context.maxAgeMs)
      const inspected = parseDockerInspect(text, { observedAt, validUntil })
      const key = dockerContainerKey(hostRecord.key, inspected.record.runtimeId)
      const ok = attempt(scope, DOCKER_SOURCE, started, completed, 'complete')
      result.attempts.push(ok)
      result.scopes.push({ scope, attempt: ok, complete: true })
      result.statuses.push({ state: 'available' })
      if (seenContainers.has(key)) continue
      seenContainers.add(key)
      result.containers.push({
        key,
        hostKey: hostRecord.key,
        runtimeId: inspected.record.runtimeId,
        name: inspected.record.name,
        imageDigest: inspected.record.imageDigest,
        state: inspected.record.state,
      })
      if (!inspected.gpu.requested) continue
      const addPlacement = (uuid, unresolved) => {
        const physicalGpu =
          uuid && isGpuUuid(uuid) && !uuid.toUpperCase().startsWith('MIG-')
            ? physical.get(JSON.stringify([hostRecord.key, uuid])) || null
            : null
        const marker = uuid || `unresolved:${inspected.gpu.unresolved}`
        const placementId = stablePlacementId(
          'docker_gpu',
          hostRecord.key,
          key,
          marker,
        )
        if (placementIds.has(placementId)) return
        placementIds.add(placementId)
        result.placements.push({
          kind: 'docker_gpu',
          placementId,
          hostKey: hostRecord.key,
          dockerContainerKey: key,
          gpuUuid: uuid,
          association: physicalGpu
            ? {
                state: 'observed',
                physicalGpuKey: physicalGpu,
                evidence: ['runtime_inspect'],
              }
            : {
                state: 'unresolved',
                reason: unresolved ? 'allocation_unresolved' : 'device_unmapped',
                evidence: ['runtime_inspect'],
              },
        })
      }
      for (const uuid of inspected.gpu.uuids) addPlacement(uuid, false)
      if (inspected.gpu.unresolved || !inspected.gpu.uuids.length) addPlacement(null, true)
    } catch (error) {
      context.signal?.throwIfAborted()
      const completed = Math.max(started, clockMs(context.clock))
      const reason = errorReason(error)
      const failed = attempt(
        scope,
        DOCKER_SOURCE,
        started,
        completed,
        'failed',
        reason,
        error?.message,
      )
      result.attempts.push(failed)
      result.scopes.push({
        scope,
        attempt: failed,
        complete: false,
        reason,
      })
      result.statuses.push({ state: 'unavailable', reason })
    }
  }
  return result
}

function aggregateCapability(capability, statuses, observedAt) {
  if (!statuses.length)
    return { capability, state: 'unknown', reason: 'not_collected', observedAt }
  if (statuses.every((status) => status.state === 'available'))
    return { capability, state: 'available', observedAt }
  if (statuses.every((status) => status.state === 'unavailable')) {
    const reasons = new Set(statuses.map((status) => status.reason))
    return {
      capability,
      state: 'unavailable',
      reason: reasons.size === 1 ? statuses[0].reason : 'source_unavailable',
      observedAt,
    }
  }
  return { capability, state: 'unknown', reason: 'source_unavailable', observedAt }
}

function observationBounds(value, times, validityTimes, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  if (typeof value.observedAt === 'string') {
    const time = Date.parse(value.observedAt)
    if (Number.isFinite(time)) times.push(time)
    if (typeof value.validity?.validUntil === 'string') {
      const validUntil = Date.parse(value.validity.validUntil)
      if (Number.isFinite(validUntil)) validityTimes.push(validUntil)
    }
  }
  for (const child of Object.values(value))
    observationBounds(child, times, validityTimes, seen)
}

function finishSnapshot(base, additions, attempts, scopes, generatedMs) {
  const snapshot = structuredClone(base)
  snapshot.snapshotId = snapshotId()
  snapshot.generatedAt = iso(generatedMs)
  for (const field of ['pods', 'dockerContainers', 'placements', 'processes']) {
    snapshot.data[field].push(...additions[field])
  }
  snapshot.attempts.push(...attempts)

  const capabilityMap = new Map(
    snapshot.data.capabilities.map((capability) => [capability.capability, capability]),
  )
  for (const capability of additions.capabilities)
    capabilityMap.set(capability.capability, capability)
  snapshot.data.capabilities = [...capabilityMap.values()].sort((left, right) =>
    left.capability.localeCompare(right.capability),
  )

  const outcomes = new Map()
  for (const scope of base.coverage.requestedScopes) {
    const omission = base.coverage.omissions.find((row) => row.scope === scope)
    outcomes.set(
      scope,
      omission
        ? { scope, complete: false, reason: omission.reason, attemptId: omission.attemptId }
        : { scope, complete: true },
    )
  }
  for (const row of scopes)
    outcomes.set(row.scope, {
      scope: row.scope,
      complete: row.complete,
      reason: row.reason,
      attemptId: row.attempt.attemptId,
    })
  snapshot.coverage.requestedScopes = [...outcomes.keys()]
  snapshot.coverage.completedScopes = [...outcomes.values()]
    .filter((row) => row.complete)
    .map((row) => row.scope)
  snapshot.coverage.omissions = [...outcomes.values()]
    .filter((row) => !row.complete)
    .map((row) => ({
      scope: row.scope,
      reason: row.reason,
      attemptId: row.attemptId,
    }))
  snapshot.coverage.state = !snapshot.coverage.completedScopes.length
    ? 'unavailable'
    : snapshot.coverage.omissions.length
      ? 'partial'
      : 'complete'

  const observationTimes = []
  const validityTimes = []
  observationBounds(snapshot.data, observationTimes, validityTimes)
  snapshot.freshness = {
    newestObservationAt: observationTimes.length
      ? iso(Math.max(...observationTimes))
      : null,
    oldestObservationAt: observationTimes.length
      ? iso(Math.min(...observationTimes))
      : null,
    state:
      !observationTimes.length
        ? 'unknown'
        : validityTimes.some((time) => time <= generatedMs)
          ? 'stale'
          : 'current',
    evaluatedAt: iso(generatedMs),
  }
  return parseResourceSnapshot(snapshot)
}

// Internal read interface for Phase 3 and later CLI, MCP, and panel adapters.
// Physical GPUs come only from collectHostGpuSnapshot. Kubernetes and Docker
// collectors append Pods, containers, and evidence-backed placements.
export async function collectResourceSnapshot(
  rows,
  {
    references,
    signal,
    remote = transport,
    clock = Date.now,
    evaluateAt,
    maxAgeMs = 30000,
    hostSnapshot,
    pinnedOnly = false,
    probePodDevices = true,
  } = {},
) {
  signal?.throwIfAborted()
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1)
    throw Error('资源快照有效期必须是正整数毫秒')
  const needsAllHostsForNodeIdentity =
    references?.some((name) => {
      const row = rows.find((candidate) => candidate.name === name)
      return row?.kind === 'cluster' || row?.kind === 'pod'
    }) || false
  const base =
    hostSnapshot ||
    (await collectHostGpuSnapshot(rows, {
      references: needsAllHostsForNodeIdentity ? undefined : references,
      signal,
      remote,
      clock,
      maxAgeMs,
    }))
  const selectedRoots = references
    ? new Set(
        references
          .map((name) => registryHostForName(name, rows)?.name)
          .filter(Boolean),
      )
    : null
  const routes = new Map()
  const context = {
    pinnedOnly,
    probePodDevices,
    signal,
    remote,
    clock,
    maxAgeMs,
    route(host) {
      if (!routes.has(host.name)) routes.set(host.name, remote.route(host))
      return routes.get(host.name)
    },
  }

  const phaseBase = {
    ...base,
    data: {
      ...base.data,
      processes: [],
    },
  }
  const kubernetes = await collectKubernetes(rows, phaseBase, context, selectedRoots)
  const docker = await collectDocker(rows, phaseBase, context, selectedRoots)
  const launchRecords = pinnedOnly ? [] : await collectHostLaunchRecords(rows, {
    remote,
    signal,
    references: selectedRoots ? [...selectedRoots] : undefined,
  })
  const placementSnapshot = {
    ...base,
    data: {
      ...base.data,
      pods: [...base.data.pods, ...kubernetes.pods],
      dockerContainers: [...base.data.dockerContainers, ...docker.containers],
      placements: [...base.data.placements, ...kubernetes.placements, ...docker.placements],
    },
  }
  const containers = pinnedOnly ? { attempts: [], scopes: [], processes: [] } : await collectContainerProcesses(rows, placementSnapshot, {
    remote,
    signal,
    clock,
    maxAgeMs,
    launchRecords,
  })
  const attempts = [...kubernetes.attempts, ...docker.attempts, ...containers.attempts]
  const scopes = [...kubernetes.scopes, ...docker.scopes, ...containers.scopes]
  const generated =
    evaluateAt !== undefined
      ? Number(evaluateAt)
      : Math.max(
          clockMs(clock),
          ...attempts.map((row) => Date.parse(row.completedAt)),
          0,
        )
  const generatedAt = iso(generated)
  return finishSnapshot(
    base,
    {
      pods: kubernetes.pods,
      dockerContainers: docker.containers,
      placements: [...kubernetes.placements, ...docker.placements],
      processes: containers.processes,
      capabilities: [
        aggregateCapability('pod_inventory', kubernetes.statuses, generatedAt),
        aggregateCapability('pod_owner_refs', kubernetes.ownerStatuses, generatedAt),
        aggregateCapability('docker_inventory', docker.statuses, generatedAt),
      ],
    },
    attempts,
    scopes,
    generated,
  )
}
