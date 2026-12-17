import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hostKey, physicalGpuKey, processKey, scopedProcessKey, clusterKey, podKey, containerKey, workloadKey } from '../src/resource-contract.mjs'
import { parseProcessProbe, parseLaunchRecords } from '../src/host-gpu.mjs'
import { PROCESS_QUERY, containerProcesses, runtimeIdentity } from '../src/process-read.mjs'

const h = hostKey('machine-a'), gpu = 'GPU-11111111-1111-1111-1111-111111111111'
const hex = (s) => Buffer.from(s).toString('hex')
// Linux proc stat has state (field 3) then ppid and 19 more columns.
const stat = `123 (worker name) S ${'1 '.repeat(18)}777`
const output = [
  `RFV1\t123\tstat\t${hex(stat)}`,
  `RFV1\t123\tcmdline\t${hex('python\0train.py\0')}`,
  `RFV1\t123\tuser\t1000\t${hex('dev')}`,
  `RFV1\t123\tpidns\t${hex('pid:[100]')}`,
  `RFV1\t123\tcgroup\t${hex('0::/docker/abc\n')}`,
].join('\n')

test('process identity uses PID start time and namespace, so PID reuse is a different record', () => {
  const first = processKey(h, 123, '777', 'pid:[100]')
  const reused = processKey(h, 123, '778', 'pid:[100]')
  assert.notEqual(first, reused)
  const parsed = parseProcessProbe(output)[0]
  assert.equal(parsed.startTicks, '777')
  assert.equal(parsed.pidNamespace, 'pid:[100]')
  assert.deepEqual(parsed.command, ['python', 'train.py'])
  assert.deepEqual(parsed.cgroup, ['0::/docker/abc'])
})

test('unreadable command preserves identity while command is explicitly unknown', () => {
  const parsed = containerProcesses(`RFV1\t41\tstat\t${hex(stat)}\nRFV1\t41\tcmdline_denied\t`)
  assert.equal(parsed[0].command.state, 'denied')
})

test('container records are scoped and may not be silently joined to a host PID', () => {
  const cluster = clusterKey('x509-ca-sha256:' + 'a'.repeat(64), 'https://api.example.test')
  const pod = podKey(cluster, 'uid-1')
  const container = containerKey(pod, 'train', 'runtime-1')
  const scope = { kind: 'pod_container', podKey: pod, containerName: 'train', containerKey: container }
  const key = scopedProcessKey(scope, 123, '777', 'pid:[100]')
  assert.notEqual(key, processKey(h, 123, '777', 'pid:[100]'))
  assert.ok(PROCESS_QUERY.includes('/proc'))
  assert.deepEqual(runtimeIdentity('{"Id":"abc","State":{"Pid":12}}'), { runtimeId: 'abc', pid: 12 })
})

test('launcher records require exact PID start identity; a label and a reused PIID do not match', () => {
  const record = { scope: 'a'.repeat(64), jobId: 'j-11111111-111', name: 'host', issuer: 'remote-fleet', taskId: 'task-1', pid: 123, startTicks: '777', pidNamespace: 'pid:[100]' }
  const encoded = hex(JSON.stringify(record))
  const parsed = parseLaunchRecords(`RFV1\t/x/${'a'.repeat(64)}/j-11111111-111/job\t${encoded}`)
  assert.equal(parsed[0].name, 'host')
  assert.notEqual(processKey(h, 123, 'cur', 'pid:[100]'), processKey(h, 123, record.startTicks, record.pidNamespace))
})
