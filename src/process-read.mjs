import { randomUUID } from 'node:crypto'
import {
  processKey,
  scopedProcessKey,
  taskKey,
} from './resource-contract.mjs'
import { parseProcessProbe } from './host-gpu.mjs'
import * as transport from './transport.mjs'
import { parseLaunchRecords } from './host-gpu.mjs'

const SOURCE = 'remote-fleet/runtime-process@1'

// Walk only descendants of this exec shell. In a Docker or Kubernetes PID
// namespace these are container-local PIDs. They are never translated into a
// host PID.
export const PROCESS_QUERY = [
  'for d in /proc/[0-9]*; do',
  '  pid=${d#/proc/}',
  '  [ "$pid" = 1 ] && continue',
  '  stat=$(cat "$d/stat" 2>/dev/null) || continue',
  "  case \"$stat\" in *') '*) ;; *) continue ;; esac",
  "  ppid=$(printf '%s' \"$stat\" | sed 's/^.*) //' | awk '{print $2}')",
  '  [ "$ppid" = \'$PPID\' ] || continue',
  "  hex=$(printf '%s' \"$stat\" | od -An -v -tx1 | tr -d ' \\\\n')",
  "  printf 'RFV1\\\\t%s\\\\tstat\\\\t%s\\\\n' \"$pid\" \"$hex\"",
  '  if v=$(cat "$d/cmdline" 2>/dev/null); then hex=$(printf \'%s\' "$v" | od -An -v -tx1 | tr -d \' \\\\\\n\'); printf \'RFV1\\\\t%s\\\\tcmdline\\\\t%s\\\\n\' "$pid" "$hex"; else printf \'RFV1\\\\t%s\\\\tcmdline_denied\\\\t\\\\n\' "$pid"; fi',
  '  if v=$(cat "$d/status" 2>/dev/null); then uid=$(printf \'%s\\\\n\' "$v" | sed -n \'s/^Uid:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p\' | head -1); if [ -n "$uid" ]; then name=$(getent passwd "$uid" 2>/dev/null | cut -d: -f1); [ -n "$name" ] || name="$uid"; hex=$(printf \'%s\' "$name" | od -An -v -tx1 | tr -d \' \\\\\\n\'); printf \'RFV1\\\\t%s\\\\tuser\\\\t%s\\\\t%s\\\\n\' "$pid" "$uid" "$hex"; else printf \'RFV1\\\\t%s\\\\tuser_denied\\\\t\\\\n\' "$pid"; fi; else printf \'RFV1\\\\t%s\\\\tuser_denied\\\\t\\\\n\' "$pid"; fi',
  '  if v=$(readlink "$d/ns/pid" 2>/dev/null); then hex=$(printf \'%s\' "$v" | od -An -v -tx1 | tr -d \' \\\\\\n\'); printf \'RFV1\\\\t%s\\\\tpidns\\\\t%s\\\\n\' "$pid" "$hex"; else printf \'RFV1\\\\t%s\\\\tpidns_denied\\\\t\\\\n\' "$pid"; fi',
  '  if v=$(cat "$d/cgroup" 2>/dev/null); then hex=$(printf \'%s\' "$v" | od -An -v -tx1 | tr -d \' \\\\\\n\'); printf \'RFV1\\\\t%s\\\\tcgroup\\\\t%s\\\\n\' "$pid" "$hex"; else printf \'RFV1\\\\t%s\\\\tcgroup_denied\\\\t\\\\n\' "$pid"; fi',
  'done',
].join('\n')
const iso = (time) => new Date(time).toISOString()
const clean = (value) => String(value ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 500)
const value = (field, at, validUntil) => ({
  state: 'value', value: field, observedAt: iso(at), source: SOURCE,
  validity: { validUntil: iso(validUntil) },
})
const unknown = (reason, at, validUntil) => ({
  state: 'unknown', reason, observedAt: iso(at), source: SOURCE,
  validity: { validUntil: iso(validUntil) },
})
const failure = (reason, message = reason) => Object.assign(new Error(message), { reason })
const now = (clock) => { const v = clock(); return v instanceof Date ? v.getTime() : v }
const json = (text) => { try { return JSON.parse(text) } catch { throw failure('parse_error', '无法解析运行时记录') } }
const commandFor = (connection, argv) => transport.command({ ...connection, cwd: '' }, argv)

/** Convert the proc records emitted by PROCESS_QUERY without inferring missing values. */
export function containerProcesses(text) {
  return parseProcessProbe(text).map((row) => ({
    pid: row.pid,
    startTicks: row.startTicks ?? null,
    pidNamespace: row.pidNamespace ?? null,
    command: row.commandDenied ? { state: 'denied' } : row.command ? { state: 'value', value: row.command.length ? row.command : ['[kernel-thread]'] } : { state: 'unknown' },
    user: row.user ?? null,
    cgroup: row.cgroupDenied ? { state: 'denied' } : row.cgroup ? { state: 'value', value: row.cgroup } : { state: 'unknown' },
  }))
}

export function runtimeIdentity(text) {
  const doc = json(text)
  const raw = Array.isArray(doc) ? doc[0] : doc
  const id = raw?.Id ?? raw?.status?.containerStatuses?.[0]?.containerID
  const runtimeId = typeof id === 'string' ? id.split('://').at(-1).trim() : ''
  const pid = raw?.State?.Pid
  if (typeof runtimeId !== 'string' || !runtimeId || !Number.isSafeInteger(pid) || pid < 1)
    throw failure('identity_unresolved', '运行时没有提供可核验的容器和进程身份')
  return { runtimeId, pid }
}

function recordLaunch(records, { hosts, pid, startTicks, pidNamespace }) {
  if (!hosts.length || !startTicks || !pidNamespace) return null
  return records.find((record) =>
    hosts.includes(record.name) &&
    record.pid === pid &&
    record.startTicks === startTicks &&
    record.pidNamespace === pidNamespace) || null
}

function processRecord(row, {
  hostKey,
  scope,
  runtime,
  gpuBindings,
  attribution = { state: 'unknown' },
  at,
  validUntil,
}) {
  const complete = Boolean(row.startTicks && row.pidNamespace)
  const key = complete
    ? hostKey
      ? processKey(hostKey, row.pid, row.startTicks, row.pidNamespace)
      : scopedProcessKey(scope, row.pid, row.startTicks, row.pidNamespace)
    : null
  return {
    key,
    identity: {
      hostKey: hostKey || null,
      pid: row.pid,
      startTicks: complete ? row.startTicks : null,
      pidNamespace: complete ? row.pidNamespace : null,
      ...(hostKey ? {} : { scope }),
    },
    command: row.command?.state === 'denied'
      ? unknown('permission_denied', at, validUntil)
      : row.command?.state === 'value'
        ? value(row.command.value, at, validUntil)
        : unknown('source_unavailable', at, validUntil),
    user: row.user ? value(row.user, at, validUntil) : unknown('permission_denied', at, validUntil),
    cgroup: row.cgroup?.state === 'denied'
      ? unknown('permission_denied', at, validUntil)
      : row.cgroup?.state === 'value'
        ? value(row.cgroup.value, at, validUntil)
        : unknown('not_collected', at, validUntil),
    ...(runtime ? { runtime: value(runtime, at, validUntil) } : {}),
    gpuBindings: value(gpuBindings, at, validUntil),
    attribution,
  }
}

function attempt(scope, started, completed, outcome, error) {
  return {
    attemptId: 'attempt:' + randomUUID(), scope, source: SOURCE,
    startedAt: iso(started), completedAt: iso(completed), outcome,
    ...(error ? { error: {
      reason: error.reason || 'transport_error',
      message: clean(error.message),
      retriable: ['timeout', 'transport_error'].includes(error.reason),
    } } : {}),
  }
}

async function capture(remote, connection, argv, signal) {
  return remote.capture(await remote.route(connection), commandFor(connection, argv), signal)
}

/**
 * Collect scoped container process observations. A failed runtime read never
 * removes host processes or the placement that led to this read.
 */
export async function collectContainerProcesses(rows, base, {
  remote = transport, signal, clock = Date.now, maxAgeMs = 30000,
  launchRecords = [],
} = {}) {
  const result = { processes: [], attempts: [], scopes: [] }
  const hostRows = new Map(rows.map((row) => [row.name, row]))
  const groups = new Map()
  for (const placement of base.data.placements) {
    if (placement.association.state !== 'observed' || !placement.hostKey) continue
    const marker = placement.kind === 'docker_gpu'
      ? JSON.stringify(['docker', placement.dockerContainerKey, placement.hostKey])
      : JSON.stringify(['pod', placement.podKey, placement.containerName, placement.containerKey])
    if (!groups.has(marker)) groups.set(marker, [])
    groups.get(marker).push(placement)
  }
  for (const placements of groups.values()) {
    signal?.throwIfAborted()
    const placement = placements[0]
    const started = now(clock)
    const scopeName = `container-processes:${placement.kind === 'docker_gpu' ? placement.dockerContainerKey : placement.containerKey}`
    try {
      let records
      let runtime
      let identityScope
      if (placement.kind === 'docker_gpu') continue
      if (placement.kind === 'docker_gpu') {
        const container = base.data.dockerContainers.find((row) => row.key === placement.dockerContainerKey)
        const host = base.data.hosts.find((row) => row.key === placement.hostKey)
        const connection = hostRows.get(host?.connectionRefs?.[0])
        if (!container || !connection) throw failure('identity_unresolved', '没有可核验的 Docker 主机或容器')
        const inspect = ['docker', 'inspect', '--type=container', '--format={{json .}}', container.runtimeId]
        const before = runtimeIdentity(await capture(remote, connection, inspect, signal))
        const observed = await capture(remote, connection, ['docker', 'exec', '-i', container.runtimeId, 'sh', '-c', 'env PROCESS_QUERY=1 true; ' + PROCESS_QUERY], signal)
        const after = runtimeIdentity(await capture(remote, connection, inspect, signal))
        if (before.runtimeId !== container.runtimeId || after.runtimeId !== before.runtimeId || after.pid !== before.pid)
          throw failure('identity_unresolved', 'Docker 容器在读取进程前后发生变化')
        records = containerProcesses(observed)
        identityScope = { kind: 'docker_container', dockerContainerKey: container.key }
        runtime = { kind: 'docker', hostKey: placement.hostKey, dockerContainerKey: container.key, runtimeId: container.runtimeId, evidence: ['runtime_inspect', 'container_identity_verified'] }
      } else {
        const pod = base.data.pods.find((row) => row.key === placement.podKey)
        const container = pod?.containers.find((row) => row.name === placement.containerName)
        const cluster = rows.find((row) => row.kind === 'cluster' &&
          (row.name === placement.clusterName || row.namespace === pod.namespace))
        const host = base.data.hosts.find((row) => row.key === placement.hostKey)
        const connection = hostRows.get(host?.connectionRefs?.[0])
        if (!pod || !container?.key || !container.instanceId.value || !connection || !cluster)
          throw failure('identity_unresolved', '没有可核验的 Pod 容器实例或集群连接')
        const kubectl = ['kubectl', '--kubeconfig=' + cluster.kubeconfig, '--context=' + cluster.context, '--namespace=' + pod.namespace, '--request-timeout=8s']
        const inspect = async () => {
          const doc = json(await capture(remote, connection, [...kubectl, 'get', 'pod', pod.name, '--output=json'], signal))
          const status = doc.status?.containerStatuses?.find((row) => row?.name === container.name)
          const id = typeof status?.containerID === 'string' ? status.containerID.split('://').at(-1) : null
          return { uid: doc.metadata?.uid, instanceId: id }
        }
        const before = await inspect()
        const observed = await capture(remote, connection, [...kubectl, 'exec', '-i', pod.name, '-c', container.name, '--', 'sh', '-c', PROCESS_QUERY], signal)
        const after = await inspect()
        if (before.uid !== pod.uid || after.uid !== pod.uid || before.instanceId !== container.instanceId.value || after.instanceId !== before.instanceId)
          throw failure('identity_unresolved', 'Pod UID 或容器实例在读取进程前后发生变化')
        records = containerProcesses(observed)
        identityScope = { kind: 'pod_container', podKey: pod.key, containerName: container.name, containerKey: container.key }
        runtime = { kind: 'pod', clusterKey: pod.clusterKey, podKey: pod.key, containerName: container.name, containerKey: container.key, evidence: ['runtime_inspect', 'container_identity_verified'] }
      }
      const completed = Math.max(started, now(clock))
      const validUntil = completed + maxAgeMs
      const seen = new Set()
      for (const row of records) {
        if (seen.has(row.pid)) continue
        seen.add(row.pid)
        const pod = placement.kind === 'pod_gpu'
          ? base.data.pods.find((item) => item.key === placement.podKey)
          : null
        const owners = pod?.workloadRefs.state === 'value' ? pod.workloadRefs.value : []
        const workload = owners[0] || null
        const containerHost = placement.kind === 'docker_gpu'
          ? base.data.hosts.find((item) => item.key === placement.hostKey)
          : null
        const launch = recordLaunch(launchRecords, {
          hosts: containerHost?.connectionRefs || [],
          pid: row.pid,
          startTicks: row.startTicks,
          pidNamespace: row.pidNamespace,
        })
        const record = processRecord(row, {
          hostKey: placement.kind === 'docker_gpu' ? placement.hostKey : null,
          scope: identityScope,
          runtime,
          at: completed,
          validUntil,
          attribution: launch
            ? {
                state: 'known',
                task: {
                  key: taskKey(launch.issuer || 'remote-fleet', launch.taskId || launch.jobId),
                  issuer: launch.issuer || 'remote-fleet',
                  taskId: launch.taskId || launch.jobId,
                },
                evidence: ['launch_record', 'recorded_process_identity'],
              }
            : workload
              ? {
                  state: 'workload_only',
                  workload,
                  evidence: ['kubernetes_owner_reference'],
                }
              : { state: 'unknown' },
          gpuBindings: placements.map((item) => ({
            physicalGpuKey: item.association.physicalGpuKey,
            gpuUuid: item.gpuUuid,
            evidence: ['runtime_inspect'],
          })),
        })
        result.processes.push(record)
      }
      result.attempts.push(attempt(scopeName, started, completed, 'complete'))
      result.scopes.push({ scope: scopeName, complete: true, attempt: result.attempts.at(-1) })
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted()
      const completed = Math.max(started, now(clock))
      const failed = attempt(scopeName, started, completed, 'failed', error)
      result.attempts.push(failed)
      result.scopes.push({ scope: scopeName, complete: false, reason: failed.error.reason, attempt: failed })
    }
  }
  return result
}
