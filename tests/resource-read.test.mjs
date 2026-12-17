import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  clusterKey,
  containerKey,
  podKey,
  physicalGpuKey,
  workloadKey,
} from '../src/resource-contract.mjs'
import {
  collectResourceSnapshot,
  parseVisibleGpuDevices,
} from '../src/resource-read.mjs'
import {
  resolveClaimTargetOverlap,
  resolveClaimTargetSet,
} from '../src/placement-overlap.mjs'

const base = Date.parse('2026-12-17T02:00:00.000Z')
const machineOne = '0123456789abcdef0123456789abcdef'
const machineTwo = 'fedcba9876543210fedcba9876543210'
const productOne = '11111111-2222-3333-4444-555555555555'
const gpuOne = 'GPU-11111111-1111-1111-1111-111111111111'
const gpuTwo = 'GPU-22222222-2222-2222-2222-222222222222'
const migOne = 'MIG-33333333-3333-3333-3333-333333333333'
const host = (name = 'gpu-host', target = name) => ({ kind: 'host', name, target, cwd: '' })
const cluster = (parent = 'gpu-host', name = 'lab', namespace = 'train') => ({
  kind: 'cluster',
  name,
  parent,
  kubeconfig: '/config/lab.conf',
  context: 'lab',
  namespace,
})
const docker = (name, parent = 'gpu-host', container = name) => ({
  kind: 'docker',
  name,
  parent,
  container,
  cwd: '',
})

const hex = (value) => Buffer.from(value).toString('hex')
const clock = () => {
  let time = base
  return () => ++time
}

function identityProbe({ machine = machineOne, product = productOne, hostname = 'gpu-host' } = {}) {
  return [
    `RFV1\tmachine_id\tok\t${hex(machine + '\n')}`,
    `RFV1\tproduct_uuid\tok\t${hex(product + '\n')}`,
    `RFV1\thostname\tok\t${hex(hostname)}`,
    `RFV1\tsysname\tok\t${hex('Linux')}`,
    `RFV1\tmachine\tok\t${hex('x86_64')}`,
  ].join('\n')
}

function kubeconfig() {
  return JSON.stringify({
    'current-context': 'lab',
    contexts: [{ name: 'lab', context: { cluster: 'cluster-one' } }],
    clusters: [
      {
        name: 'cluster-one',
        cluster: {
          server: 'https://api.cluster.test:6443',
          'certificate-authority-data': Buffer.from(
            '-----BEGIN CERTIFICATE-----\nTEST-CA\n-----END CERTIFICATE-----\n',
          ).toString('base64'),
        },
      },
    ],
  })
}

function node(name = 'rack-node-7', machine = machineOne) {
  return JSON.stringify({
    kind: 'Node',
    metadata: { name, uid: 'node-uid-' + name },
    status: { nodeInfo: { machineID: machine, systemUUID: productOne } },
  })
}

function pod({
  name = 'train-0',
  uid = 'uid-1',
  nodeName = 'rack-node-7',
  containerName = 'trainer',
  containerId = 'container-1',
  resourceName = 'nvidia.com/gpu',
  quantity = '1',
  phase = 'Running',
} = {}) {
  return {
    metadata: {
      name,
      uid,
      namespace: 'train',
      ownerReferences: [
        {
          apiVersion: 'batch/v1',
          kind: 'Job',
          name: 'training-job',
          uid: 'job-uid-1',
          controller: true,
        },
      ],
    },
    spec: {
      ...(nodeName ? { nodeName } : {}),
      containers: [
        {
          name: containerName,
          resources: { limits: { [resourceName]: quantity } },
        },
      ],
    },
    status: {
      phase,
      containerStatuses: [
        {
          name: containerName,
          containerID: containerId ? 'containerd://' + containerId : undefined,
        },
      ],
    },
  }
}

function inspect({
  id = 'docker-runtime-1',
  name = '/training',
  deviceIds = [gpuOne],
  visible = null,
} = {}) {
  return JSON.stringify({
    Id: id,
    Name: name,
    Image: 'sha256:' + 'a'.repeat(64),
    State: { Status: 'running', Running: true },
    Config: { Env: [`NVIDIA_VISIBLE_DEVICES=${visible ?? deviceIds.join(',')}`] },
    HostConfig: {
      Runtime: 'nvidia',
      DeviceRequests: [
        {
          Driver: 'nvidia',
          DeviceIDs: deviceIds,
          Capabilities: [['gpu']],
        },
      ],
    },
  })
}

const failure = (reason, message = reason) => Object.assign(new Error(message), { reason })

function remote({
  pods = [pod()],
  nodes = { 'rack-node-7': node() },
  currentPod = (_name) => pods[0],
  exec = '',
  auth = 'yes',
  dockerInspect = {},
  devices = `${gpuOne}, 0, 1024, 8192, 7, 0000:3b:00.0`,
  processes = '',
  dockerError,
} = {}) {
  const calls = {
    identity: [],
    devices: [],
    processes: [],
    pods: [],
    nodes: [],
    podGet: [],
    auth: [],
    exec: [],
    docker: [],
  }
  const state = { pods, currentPod, exec, auth, dockerInspect, nodes }
  const response = (kind, command) => {
    if (kind === 'identity') return identityProbe()
    if (kind === 'devices') return devices
    if (kind === 'processes') return processes
    if (kind === 'kubeconfig') return kubeconfig()
    if (kind === 'pods') return JSON.stringify({ kind: 'PodList', items: state.pods })
    if (kind === 'node') {
      const name = Object.keys(state.nodes).find((candidate) => command.includes(candidate))
      const value = state.nodes[name]
      if (value instanceof Error) throw value
      return value
    }
    if (kind === 'podGet') {
      const value = state.currentPod()
      if (value instanceof Error) throw value
      return JSON.stringify(value)
    }
    if (kind === 'auth') {
      if (state.auth instanceof Error) throw state.auth
      return state.auth
    }
    if (kind === 'exec') {
      if (typeof state.exec === 'function') return state.exec(command)
      return state.exec
    }
    if (kind === 'docker') {
      if (dockerError) throw dockerError
      const name = Object.keys(state.dockerInspect).find((candidate) => command.includes(candidate))
      const value = state.dockerInspect[name]
      if (value instanceof Error) throw value
      return value
    }
  }
  const classify = (command) => {
    const plain = command
      .replaceAll("'", '')
      .replaceAll('\\', ' ')
      .replace(/\s+/g, ' ')
    if (plain.includes('/etc/machine-id')) return 'identity'
    if (plain.includes('--query-compute-apps')) return 'processes'
    if (plain.includes('--query-gpu=')) return 'devices'
    if (plain.includes('config view')) return 'kubeconfig'
    if (plain.includes('auth can-i')) return 'auth'
    if (/\bget node\b/.test(plain)) return 'node'
    if (/\bget pods\b/.test(plain)) return 'pods'
    if (/\bget pod\b/.test(plain)) return 'podGet'
    if (/\bdocker inspect\b/.test(plain)) return 'docker'
    if (plain.includes('docker exec -i')) return 'dockerRun'
    if (plain.includes(' exec -i ')) return 'exec'
    if (plain.includes('/proc/[0-9]*')) return (plain.includes('--contains') || plain.includes('docker exec')) ? 'exec' : 'procProbe'
    return null
  }
  return {
    calls,
    state,
    route: async (connection) => ({ connection }),
    capture: async (routed, command) => {
      const kind = classify(command)
      calls[kind]?.push(routed.connection.name)
      return response(kind, command)
    },
  }
}

test('a Pod maps through verified node machine identity rather than a matching name', async () => {
  const rows = [host(), cluster()]
  const fake = remote({
    nodes: { 'rack-node-7': node('rack-node-7', machineOne) },
    exec: `GPU 0: NVIDIA Test (UUID: ${gpuOne})\n`,
  })
  const snapshot = await collectResourceSnapshot(rows, {
    remote: fake,
    clock: clock(),
  })
  const hostRow = snapshot.data.hosts[0]
  const gpu = snapshot.data.physicalGpus[0]
  const podRow = snapshot.data.pods[0]
  const placement = snapshot.data.placements.find((row) => row.kind === 'pod_gpu')
  const apiClusterKey = clusterKey(
    'x509-ca-sha256:' +
      (
        await import('node:crypto')
      )
        .createHash('sha256')
        .update('-----BEGIN CERTIFICATE-----\nTEST-CA\n-----END CERTIFICATE-----\n')
        .digest('hex'),
    'https://api.cluster.test:6443/',
  )

  assert.notEqual(hostRow.hostname.value, podRow.node.value.name)
  assert.equal(podRow.clusterKey, apiClusterKey)
  assert.equal(podRow.key, podKey(apiClusterKey, 'uid-1'))
  assert.equal(podRow.nodeName.value, 'rack-node-7')
  assert.equal(podRow.node.value.name, 'rack-node-7')
  assert.equal(
    podRow.containers[0].key,
    containerKey(podRow.key, 'trainer', 'containerd://container-1'),
  )
  assert.equal(podRow.workloadRefs.value[0].key, workloadKey('batch', 'Job', 'train', 'training-job', 'job-uid-1'))
  assert.equal(placement.hostKey, hostRow.key)
  assert.equal(placement.containerKey, podRow.containers[0].key)
  assert.equal(placement.association.state, 'observed')
  assert.equal(placement.association.physicalGpuKey, gpu.key)
  assert.deepEqual(new Set(placement.association.evidence), new Set([
    'device_plugin',
    'container_visible_devices',
    'node_identity',
  ]))
  assert.equal(snapshot.data.physicalGpus.length, 1)
  assert.equal(fake.calls.devices.length, 1)
})

test('a matching node name cannot attach a Pod to a different verified host', async () => {
  const rows = [host('gpu-host'), cluster()]
  const fake = remote({
    pods: [pod({ uid: 'uid-name-only', nodeName: 'gpu-host' })],
    nodes: { 'gpu-host': node('gpu-host', machineTwo) },
    exec: `GPU 0: NVIDIA Test (UUID: ${gpuOne})\n`,
  })
  const snapshot = await collectResourceSnapshot(rows, {
    remote: fake,
    clock: clock(),
  })
  const placement = snapshot.data.placements.find((row) => row.kind === 'pod_gpu')
  assert.equal(snapshot.data.physicalGpus.length, 1)
  assert.equal(placement.gpuUuid, gpuOne)
  assert.equal(placement.hostKey, undefined)
  assert.equal(placement.association.state, 'unresolved')
  assert.equal(placement.association.reason, 'node_unmapped')
})

test('a Pod UID replacement under the same name never carries GPU evidence to the old UID', async () => {
  const oldPod = pod({ uid: 'uid-old', containerId: 'container-old' })
  const newPod = pod({ uid: 'uid-new', containerId: 'container-new' })
  const rows = [host(), cluster()]
  let replaced = false
  const fake = remote({
    pods: [oldPod],
    currentPod: () => (replaced ? newPod : oldPod),
    exec: (command) => {
      replaced = true
      assert.match(command, /train-0/)
      return `GPU 0: NVIDIA Test (UUID: ${gpuOne})\n`
    },
  })
  const first = await collectResourceSnapshot(rows, {
    remote: fake,
    clock: clock(),
  })
  const oldKey = first.data.pods[0].key
  const oldPlacement = first.data.placements.find((row) => row.kind === 'pod_gpu')
  assert.equal(first.data.pods[0].uid, 'uid-old')
  assert.equal(oldPlacement.podKey, oldKey)
  assert.equal(oldPlacement.gpuUuid, null)
  assert.equal(oldPlacement.association.state, 'unresolved')
  assert.equal(oldPlacement.association.reason, 'allocation_unresolved')

  fake.state.pods = [newPod]
  fake.state.exec = `GPU 0: NVIDIA Test (UUID: ${gpuOne})\n`
  const second = await collectResourceSnapshot(rows, {
    remote: fake,
    clock: clock(),
  })
  const newRow = second.data.pods[0]
  const newPlacement = second.data.placements.find((row) => row.kind === 'pod_gpu')
  assert.equal(newRow.uid, 'uid-new')
  assert.notEqual(newRow.key, oldKey)
  assert.equal(newPlacement.podKey, newRow.key)
  assert.equal(newPlacement.association.state, 'observed')
  assert.equal(second.data.placements.some((row) => row.podKey === oldKey && row.association.state === 'observed'), false)
})

test('an allocated Pod remains an unresolved placement when no physical mapping is available', async () => {
  const children = pod({ uid: 'uid-no-map', quantity: '2', nodeName: null })
  const rows = [host(), cluster()]
  const fake = remote({
    pods: [children],
    auth: 'no',
  })
  const snapshot = await collectResourceSnapshot(rows, {
    remote: fake,
    clock: clock(),
  })
  const placement = snapshot.data.placements[0]
  assert.equal(snapshot.data.physicalGpus.length, 1)
  assert.equal(snapshot.data.pods.length, 1)
  assert.equal(snapshot.data.pods[0].nodeName.value, null)
  assert.equal(snapshot.data.pods[0].node.value, null)
  assert.equal(placement.gpuUuid, null)
  assert.deepEqual(placement.allocation, {
    kind: 'extended_resource',
    resourceName: 'nvidia.com/gpu',
    quantity: 2,
  })
  assert.equal(placement.association.state, 'unresolved')
  assert.ok(['node_unmapped', 'allocation_unresolved'].includes(placement.association.reason))
  assert.equal(snapshot.data.capabilities.find((row) => row.capability === 'pod_inventory').state, 'available')
  assert.equal(fake.calls.exec.length, 0)
})

test('a Pod and Docker container on one physical GPU share a proven canonical conflict key', async () => {
  const rows = [host(), cluster(), docker('training')]
  const fake = remote({
    exec: `GPU 0: NVIDIA Test (UUID: ${gpuOne})\n`,
    dockerInspect: { training: inspect() },
  })
  const snapshot = await collectResourceSnapshot(rows, {
    remote: fake,
    clock: clock(),
  })
  const gpu = snapshot.data.physicalGpus[0]
  const podPlacement = snapshot.data.placements.find((row) => row.kind === 'pod_gpu')
  const dockerPlacement = snapshot.data.placements.find((row) => row.kind === 'docker_gpu')
  assert.equal(snapshot.data.physicalGpus.length, 1)
  assert.equal(podPlacement.association.physicalGpuKey, gpu.key)
  assert.equal(dockerPlacement.association.physicalGpuKey, gpu.key)

  const podTarget = {
    kind: 'pod_gpu',
    clusterKey: snapshot.data.pods[0].clusterKey,
    podUid: snapshot.data.pods[0].uid,
    containerName: 'trainer',
    gpuUuid: gpuOne,
  }
  const hostTarget = { kind: 'host_gpu', hostKey: gpu.hostKey, gpuUuid: gpuOne }
  assert.deepEqual(resolveClaimTargetOverlap(snapshot, hostTarget), {
    state: 'proven',
    canonicalKey: gpu.key,
  })
  assert.deepEqual(resolveClaimTargetOverlap(snapshot, podTarget), {
    state: 'proven',
    canonicalKey: gpu.key,
  })
  assert.deepEqual(resolveClaimTargetSet(snapshot, [hostTarget, podTarget]).canonicalKeys, [
    gpu.key,
  ])
})

test('a visible MIG instance stays under one physical parent GPU', async () => {
  const rows = [host(), cluster()]
  const fake = remote({
    pods: [pod({ uid: 'uid-mig', resourceName: 'nvidia.com/mig-1g.5gb' })],
    exec: [
      `GPU 0: NVIDIA A100 (UUID: ${gpuOne})`,
      `  MIG 1g.5gb Device 0: (UUID: ${migOne})`,
    ].join('\n'),
  })
  const snapshot = await collectResourceSnapshot(rows, {
    remote: fake,
    clock: clock(),
  })
  const placement = snapshot.data.placements[0]
  assert.deepEqual(parseVisibleGpuDevices(fake.state.exec), [
    { uuid: migOne, kind: 'mig', parentUuid: gpuOne },
  ])
  assert.equal(snapshot.data.physicalGpus.length, 1)
  assert.equal(placement.gpuUuid, migOne)
  assert.equal(placement.parentGpuUuid, gpuOne)
  assert.equal(placement.association.state, 'observed')
  assert.equal(placement.association.physicalGpuKey, physicalGpuKey(snapshot.data.hosts[0].key, gpuOne))
})

test('duplicate Docker shortcuts inspect one container once and add no physical GPU', async () => {
  const rows = [
    host('gpu-host'),
    host('gpu-host-alias'),
    docker('training-a', 'gpu-host', 'training'),
    docker('training-b', 'gpu-host-alias', 'training'),
  ]
  const fake = remote({
    dockerInspect: { training: inspect() },
  })
  const snapshot = await collectResourceSnapshot(rows, {
    remote: fake,
    clock: clock(),
  })
  assert.equal(snapshot.data.hosts.length, 1)
  assert.equal(snapshot.data.physicalGpus.length, 1)
  assert.equal(snapshot.data.dockerContainers.length, 1)
  assert.equal(snapshot.data.placements.length, 1)
  assert.equal(fake.calls.devices.length, 1)
  assert.equal(fake.calls.docker.length, 1)
})

test('an ordinal-only or header-only Docker GPU clue stays unresolved', async () => {
  const rows = [host(), docker('training')]
  const fake = remote({
    dockerInspect: {
      training: JSON.stringify({
        Id: 'docker-runtime-ordinal',
        Name: '/training',
        Image: 'sha256:' + 'b'.repeat(64),
        State: { Status: 'running' },
        Config: { Env: [`NVIDIA_VISIBLE_DEVICES=${gpuOne}`] },
        HostConfig: {
          Runtime: 'runc',
          Devices: [{ PathOnHost: '/dev/nvidia0' }],
        },
      }),
    },
  })
  const snapshot = await collectResourceSnapshot(rows, {
    remote: fake,
    clock: clock(),
  })
  assert.equal(snapshot.data.physicalGpus.length, 1)
  assert.equal(snapshot.data.placements.length, 1)
  assert.equal(snapshot.data.placements[0].gpuUuid, null)
  assert.equal(snapshot.data.placements[0].association.state, 'unresolved')
  assert.equal(snapshot.data.placements[0].association.reason, 'allocation_unresolved')
})

test('absent node and runtime permissions preserve Pod inventory and explicit unknowns', async () => {
  const rows = [host(), cluster(), docker('training')]
  const fake = remote({
    nodes: { 'rack-node-7': failure('permission_denied', 'nodes is forbidden') },
    exec: `GPU 0: NVIDIA Test (UUID: ${gpuOne})\n`,
    dockerInspect: { training: failure('permission_denied', 'docker socket denied') },
  })
  const snapshot = await collectResourceSnapshot(rows, {
    remote: fake,
    clock: clock(),
  })
  const podRow = snapshot.data.pods[0]
  const placement = snapshot.data.placements.find((row) => row.kind === 'pod_gpu')
  assert.equal(podRow.nodeName.value, 'rack-node-7')
  assert.deepEqual(podRow.node, {
    state: 'unknown',
    reason: 'permission_denied',
    observedAt: podRow.node.observedAt,
    source: podRow.node.source,
    validity: podRow.node.validity,
  })
  assert.equal(placement.gpuUuid, gpuOne)
  assert.equal(placement.association.state, 'unresolved')
  assert.equal(placement.association.reason, 'node_unmapped')
  assert.deepEqual(
    resolveClaimTargetOverlap(snapshot, {
      kind: 'pod_gpu',
      clusterKey: podRow.clusterKey,
      podUid: podRow.uid,
      containerName: 'trainer',
      gpuUuid: gpuOne,
    }),
    { state: 'unknown', reason: 'placement_unresolved' },
  )
  assert.equal(snapshot.data.dockerContainers.length, 0)
  assert.equal(
    snapshot.data.capabilities.find((row) => row.capability === 'pod_inventory').state,
    'available',
  )
  assert.deepEqual(
    snapshot.data.capabilities.find((row) => row.capability === 'docker_inventory'),
    {
      capability: 'docker_inventory',
      state: 'unavailable',
      reason: 'permission_denied',
      observedAt: snapshot.generatedAt,
    },
  )
  assert.equal(snapshot.data.physicalGpus.length, 1)
  assert.equal(snapshot.coverage.state, 'partial')
  assert.ok(snapshot.coverage.omissions.some((row) => row.reason === 'permission_denied'))
})
