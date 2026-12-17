import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hostKey } from '../src/resource-contract.mjs'
import {
  collectHostGpuSnapshot,
  gpuRowsFromSnapshot,
  parseGpuTelemetry,
  PROCESS_PROBE,
  parseProcessProbe,
  verifiedMachineIdentity,
} from '../src/host-gpu.mjs'

const base = Date.parse('2026-12-17T01:00:00.000Z')
const machineId = '0123456789abcdef0123456789abcdef'
const productUuid = '11111111-2222-3333-4444-555555555555'
const gpuUuid = 'GPU-11111111-1111-1111-1111-111111111111'
const host = (name, target = name) => ({ kind: 'host', name, target, cwd: '' })
const docker = (name, parent) => ({ kind: 'docker', name, parent, container: name, cwd: '' })
const hex = (value) => Buffer.from(value).toString('hex')
const clock = () => {
  let time = base
  return () => ++time
}

function identity(machine = machineId, uuid = productUuid, hostname = 'compute-1') {
  return [
    `GRV1\tmachine_id\tok\t${hex(machine + '\n')}`,
    `GRV1\tproduct_uuid\tok\t${hex(uuid + '\n')}`,
    `GRV1\thostname\tok\t${hex(hostname)}`,
    `GRV1\tsysname\tok\t${hex('Linux')}`,
    `GRV1\tmachine\tok\t${hex('x86_64')}`,
  ].join('\n')
}

function remote({
  identities = {},
  devices = 'GPU-11111111-1111-1111-1111-111111111111, 0, 1024, 8192, 7, 0000:3b:00.0',
  processes = 'GPU-11111111-1111-1111-1111-111111111111, 123, 512',
  fail = {},
} = {}) {
  const calls = { identity: [], devices: [], processes: [], proc: [] }
  const response = (kind, routed, command) => {
    const value = fail[kind]
    if (value instanceof Error) throw value
    if (typeof value === 'function') return value(routed, command, calls[kind].length)
    if (kind === 'identity') return identities[routed.connection.target] ?? identity()
    if (kind === 'devices') return devices
    if (kind === 'proc') return ''
    return processes
  }
  return {
    calls,
    route: async (connection) => ({ connection }),
    capture: async (routed, command) => {
      const kind = command.includes('for pid in $pids')
        ? 'proc'
        : command.includes('--query-compute-apps')
        ? 'processes'
        : command.includes('--query-gpu=')
          ? 'devices'
          : 'identity'
      calls[kind].push(routed.connection.name)
      return response(kind, routed, command)
    },
  }
}

const failure = (reason, message = reason) => Object.assign(new Error(message), { reason })

test('duplicate aliases and a Docker shortcut produce one host and one physical GPU with one telemetry read', async () => {
  const rows = [host('primary'), host('same-machine-alias', 'primary'), docker('training', 'same-machine-alias')]
  const fake = remote()
  const snapshot = await collectHostGpuSnapshot(rows, { remote: fake, clock: clock() })

  assert.deepEqual([...new Set(fake.calls.identity)].sort(), ['primary', 'same-machine-alias'])
  assert.deepEqual(fake.calls.devices, ['primary'])
  assert.deepEqual(fake.calls.processes, ['primary'])
  assert.equal(snapshot.data.hosts.length, 1)
  assert.deepEqual(snapshot.data.hosts[0].connectionRefs, ['primary', 'same-machine-alias'])
  assert.equal(snapshot.data.physicalGpus.length, 1)
  assert.equal(snapshot.data.physicalGpus[0].memory.value.usedBytes, 1024 * 1024 * 1024)
  assert.deepEqual(snapshot.data.physicalGpus[0].utilization.value, {
    percent: 7,
    scope: 'device',
  })
  assert.equal(snapshot.coverage.state, 'complete')
  assert.equal(snapshot.freshness.state, 'current')
})

test('transport failure and timeout remain unavailable reads instead of empty hosts', async () => {
  for (const reason of ['transport_error', 'timeout']) {
    const fake = remote({ fail: { identity: failure(reason) } })
    const snapshot = await collectHostGpuSnapshot([host('box')], {
      remote: fake,
      clock: clock(),
    })
    assert.equal(snapshot.data.hosts.length, 0)
    assert.equal(snapshot.data.physicalGpus.length, 0)
    assert.equal(snapshot.coverage.state, 'unavailable')
    assert.equal(snapshot.coverage.omissions[0].reason, reason)
    assert.equal(
      snapshot.data.capabilities.find((row) => row.capability === 'gpu_telemetry').reason,
      reason,
    )
  }
})

test('missing tools, denied commands, and unsupported telemetry remain distinct and preserve the host', async () => {
  for (const reason of ['not_found', 'permission_denied', 'unsupported']) {
    const fake = remote({ fail: { devices: failure(reason) } })
    const snapshot = await collectHostGpuSnapshot([host('box')], {
      remote: fake,
      clock: clock(),
    })
    assert.equal(snapshot.data.hosts.length, 1)
    assert.equal(snapshot.data.physicalGpus.length, 0)
    assert.equal(snapshot.coverage.state, 'partial')
    assert.equal(snapshot.coverage.omissions.at(-1).reason, reason)
    assert.equal(
      snapshot.data.capabilities.find((row) => row.capability === 'gpu_telemetry').reason,
      reason,
    )
  }
})

test('malformed device output is a parse failure, while a malformed process read keeps GPU capacity', async () => {
  const badDevices = remote({ devices: 'GPU-11111111-1111-1111-1111-111111111111, 0' })
  const telemetry = await collectHostGpuSnapshot([host('box')], {
    remote: badDevices,
    clock: clock(),
  })
  assert.equal(telemetry.data.physicalGpus.length, 0)
  assert.equal(telemetry.coverage.omissions.at(-1).reason, 'parse_error')
  assert.equal(
    telemetry.data.capabilities.find((row) => row.capability === 'gpu_telemetry').reason,
    'parse_error',
  )

  const badProcesses = remote({ processes: 'not-a-process-table' })
  const partial = await collectHostGpuSnapshot([host('box')], {
    remote: badProcesses,
    clock: clock(),
  })
  assert.equal(partial.data.physicalGpus.length, 1)
  assert.equal(partial.data.physicalGpus[0].memory.state, 'value')
  assert.equal(partial.data.physicalGpus[0].processSummary.state, 'unknown')
  assert.equal(partial.data.physicalGpus[0].processSummary.reason, 'parse_error')
  assert.equal(partial.coverage.state, 'partial')
})

test('duplicate and missing UUIDs stay unresolved and outside the exact GPU count', async () => {
  const duplicate = remote({
    devices: [
      `${gpuUuid}, 0, 1, 10, 5, 0000:3b:00.0`,
      `${gpuUuid}, 1, 2, 10, 6, 0000:86:00.0`,
    ].join('\n'),
    processes: '',
  })
  const snapshot = await collectHostGpuSnapshot([host('box')], {
    remote: duplicate,
    clock: clock(),
  })
  assert.equal(snapshot.data.physicalGpus.length, 2)
  assert.ok(snapshot.data.physicalGpus.every((gpu) => gpu.key === null))
  assert.ok(
    snapshot.data.physicalGpus.every(
      (gpu) => gpu.identity.state === 'unresolved' && gpu.identity.reason === 'duplicate',
    ),
  )
  assert.equal(snapshot.data.physicalGpus.filter((gpu) => gpu.key).length, 0)
  assert.equal(snapshot.coverage.state, 'partial')

  const parsed = parseGpuTelemetry(', 0, 1, 10, 5, 0000:3b:00.0')
  assert.deepEqual(parsed[0].identity, { state: 'unresolved', reason: 'missing' })
})

test('a successful zero-GPU host is complete and distinguishable from unavailable telemetry', async () => {
  const fake = remote({ devices: '', processes: '' })
  const snapshot = await collectHostGpuSnapshot([host('empty')], {
    remote: fake,
    clock: clock(),
  })
  assert.equal(snapshot.data.hosts.length, 1)
  assert.equal(snapshot.data.physicalGpus.length, 0)
  assert.equal(snapshot.coverage.state, 'complete')
  assert.equal(snapshot.freshness.state, 'current')
  assert.ok(
    snapshot.data.capabilities.every((row) => row.state === 'available'),
  )
})

test('a failed process query is partial coverage without erasing measured capacity', async () => {
  const fake = remote({ fail: { processes: failure('permission_denied') } })
  const snapshot = await collectHostGpuSnapshot([host('box')], {
    remote: fake,
    clock: clock(),
  })
  assert.equal(snapshot.data.physicalGpus.length, 1)
  assert.equal(snapshot.data.physicalGpus[0].memory.value.totalBytes, 8192 * 1024 * 1024)
  assert.equal(snapshot.data.physicalGpus[0].processSummary.state, 'unknown')
  assert.equal(snapshot.data.physicalGpus[0].processSummary.reason, 'permission_denied')
  assert.equal(snapshot.coverage.state, 'partial')
  assert.equal(
    snapshot.data.capabilities.find((row) => row.capability === 'gpu_processes').reason,
    'permission_denied',
  )
})

test('freshness marks old observations stale while retaining useful values', async () => {
  const fixedClock = () => base
  const snapshot = await collectHostGpuSnapshot([host('box')], {
    remote: remote(),
    clock: fixedClock,
    evaluateAt: base + 60000,
    maxAgeMs: 1000,
  })
  assert.equal(snapshot.freshness.state, 'stale')
  assert.equal(snapshot.data.physicalGpus[0].memory.state, 'value')
  assert.equal(gpuRowsFromSnapshot(snapshot)[0].stale, true)
})

test('machine identity survives reconnect and changes with a replacement machine', () => {
  const reconnect = verifiedMachineIdentity({ machineId, productUuid })
  assert.ok(reconnect)
  assert.equal(verifiedMachineIdentity({ machineId, productUuid: null }), reconnect)
  assert.equal(hostKey(reconnect), hostKey(verifiedMachineIdentity({ machineId, productUuid })))
  const replaced = verifiedMachineIdentity({
    machineId: 'fedcba9876543210fedcba9876543210',
    productUuid,
  })
  assert.notEqual(hostKey(reconnect), hostKey(replaced))
  assert.equal(
    hostKey(verifiedMachineIdentity({ machineId: '', productUuid })),
    hostKey(verifiedMachineIdentity({ machineId: '', productUuid })),
  )
  assert.equal(verifiedMachineIdentity({ machineId: 'not-a-machine-id', productUuid: '' }), null)
})

test('SSH gateways rejecting multiline commands can read host identity and process data', async () => {
  const gateway = remote()
  const capture = gateway.capture
  const commands = []
  gateway.capture = async (route, command) => {
    commands.push(command)
    if (command.includes('\n')) throw failure('transport_error')
    return capture(route, command)
  }
  const snapshot = await collectHostGpuSnapshot([host('gpu')], { remote: gateway, clock: clock() })
  assert.equal(snapshot.data.hosts.length, 1)
  assert.equal(snapshot.data.physicalGpus.length, 1)
  assert.equal(gateway.calls.proc.length, 2)
  assert.ok(commands.every(cmd => !cmd.includes('/proc/[0-9]*')))
  assert.ok(commands.every(command => !command.includes('\n')))
})

test('sidebar reads GPU process counts without enumerating /proc or collecting commands', async () => {
  const fake = remote()
  const snapshot = await collectHostGpuSnapshot([host('gpu')], {
    remote: fake, clock: clock(), processDetails: false,
  })
  assert.deepEqual(fake.calls.proc, [])
  assert.deepEqual(fake.calls.processes, ['gpu'])
  assert.equal(snapshot.data.physicalGpus[0].processSummary.value.observedCount, 1)
  assert.deepEqual(snapshot.data.processes, [])
})

test('sidebar maps GPU model to a verified device without changing CLI output', async () => {
  const models = {}
  const result = await collectHostGpuSnapshot([host('gpu')], {
    remote: remote({ devices: gpuUuid + ', 0, 10, 20, 5, 0000:3b:00.0, NVIDIA H100' }),
    clock: clock(), processDetails: false, models,
  })
  assert.equal(models[result.data.physicalGpus[0].key], 'NVIDIA H100')
})

test('the shell probe follows numeric GPU PIDs only and preserves argument boundaries', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gpu-probe-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const id of ['17', '18']) {
    mkdirSync(join(root, id))
    writeFileSync(join(root, id, 'stat'), id + ' (test) S ' + '1 '.repeat(19))
    writeFileSync(join(root, id, 'cmdline'), 'train\0two words\0')
  }
  writeFileSync(join(root, 'nvidia-smi'), '#!/bin/sh\necho "17 * ../18 unknown"\n', { mode: 0o700 })
  const output = execFileSync('sh', ['-c', PROCESS_PROBE.replace('d=/proc/', 'd=./')], {
    cwd: root, env: { PATH: root + ':/usr/bin:/bin' }, encoding: 'utf8',
  })
  const processes = parseProcessProbe(output)
  assert.deepEqual(processes.map((row) => row.pid), ['17'])
  assert.deepEqual(processes[0].command, ['train', 'two words'])
})
