import { randomUUID } from 'node:crypto'
import {
  RESOURCE_SCHEMA_VERSION,
  hostKey,
  parseResourceSnapshot,
  physicalGpuKey,
  processKey,
  taskKey,
  scopedProcessKey,
} from './resource-contract.mjs'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { identity as registryIdentity } from './registry.mjs'
import * as transport from './transport.mjs'

const SOURCE = 'remote-fleet/host-gpu@2'
const IDENTITY_SOURCE = 'remote-fleet/linux-host-identity@1'
const DEVICE_QUERY = [
  'nvidia-smi',
  // nvidia-smi reports device utilization but not its sample duration. Keep
  // intervalMs absent instead of inventing a driver-dependent interval.
  '--query-gpu=uuid,index,memory.used,memory.total,utilization.gpu,pci.bus_id',
  '--format=csv,noheader,nounits',
]
export async function containerGpu(item, host, signal) {
  if (!['docker', 'pod'].includes(item.kind)) throw Error('请选择 Docker 或 Pod 容器')
  const query = [...DEVICE_QUERY]
  query[1] += ',name'
  const cmd = transport.command({ ...item, cwd: '' }, query)
  const output = await transport.capture(await transport.route(host), cmd, signal)
  if (/^No devices were found\.?$/i.test(output.trim())) return { devices: [] }
  const devices = parseGpuTelemetry(output, true).map(({ index, model, memory, percent }) => ({
    index, model, memory, percent,
  }))
  return { devices }
}

const PROCESS_QUERY = [
  'nvidia-smi',
  '--query-compute-apps=gpu_uuid,pid,used_memory',
  '--format=csv,noheader,nounits',
]
const PROCESS_SOURCE = 'remote-fleet/host-process@1'
const MIB = 1024 * 1024

// Some SSH gateways reject literal newlines before the remote shell runs.
// Terminate probe statements explicitly so both scripts fit on a single line.
export const PROCESS_PROBE = `
pids=$(nvidia-smi --query-compute-apps=pid --format=csv,noheader,nounits) || exit 1;
set -f;
for pid in $pids; do
  case "$pid" in ''|0|*[!0-9]*) continue ;; esac;
  d=/proc/$pid;
  [ -r "$d/stat" ] || { printf 'RFV1\\t%s\\tstat_denied\\t\\n' "$pid"; continue; };
  value=$(cat "$d/stat" 2>/dev/null) || { printf 'RFV1\\t%s\\tstat_denied\\t\\n' "$pid"; continue; };
  hex=$(printf '%s' "$value" | od -An -v -tx1 | tr -d ' \\n');
  printf 'RFV1\\t%s\\tstat\\t%s\\n' "$pid" "$hex";
  if [ -r "$d/cmdline" ] && raw=$(od -An -v -tx1 "$d/cmdline" 2>/dev/null); then
    hex=$(printf '%s' "$raw" | tr -d ' \\n');
    printf 'RFV1\\t%s\\tcmdline\\t%s\\n' "$pid" "$hex";
  else printf 'RFV1\\t%s\\tcmdline_denied\\t\\n' "$pid"; fi;
  if value=$(cat "$d/status" 2>/dev/null); then
    uid=$(printf '%s\\n' "$value" | sed -n 's/^Uid:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p' | head -1);
    if [ -n "$uid" ]; then
      name=$(getent passwd "$uid" 2>/dev/null | cut -d: -f1);
      [ -n "$name" ] || name="$uid";
      hex=$(printf '%s' "$name" | od -An -v -tx1 | tr -d ' \\n');
      printf 'RFV1\\t%s\\tuser\\t%s\\t%s\\n' "$pid" "$uid" "$hex";
    else printf 'RFV1\\t%s\\tuser_denied\\t\\n' "$pid"; fi;
  else printf 'RFV1\\t%s\\tuser_denied\\t\\n' "$pid"; fi;
  if value=$(readlink "$d/ns/pid" 2>/dev/null); then
    hex=$(printf '%s' "$value" | od -An -v -tx1 | tr -d ' \\n');
    printf 'RFV1\\t%s\\tpidns\\t%s\\n' "$pid" "$hex";
  else printf 'RFV1\\t%s\\tpidns_denied\\t\\n' "$pid"; fi;
  if value=$(cat "$d/cgroup" 2>/dev/null); then
    hex=$(printf '%s' "$value" | od -An -v -tx1 | tr -d ' \\n');
    printf 'RFV1\\t%s\\tcgroup\\t%s\\n' "$pid" "$hex";
  else printf 'RFV1\\t%s\\tcgroup_denied\\t\\n' "$pid"; fi;
done
`.trim().replace(/\n\s*/g, ' ')

// Identity comes from the installed Linux system, with the readable firmware
// product UUID as a fallback. It never comes from an SSH alias, address,
// hostname, GPU ordinal, or container reference. A saved alias reconnect keeps
// the value. Reinstalling the system or replacing the machine gives it a new
// value. The documented caveat is a cloned image that also duplicates it.
export const HOST_IDENTITY_POLICY = Object.freeze({
  version: 'linux-machine-id-or-dmi-product-uuid@1',
  primary: 'machine_id',
  fallback: 'dmi_product_uuid',
  reconnect: 'The installed-system value remains the same across a connection change or reboot.',
  replacement: 'A replaced system or virtual machine has a different installed-system or firmware identity.',
})

const IDENTITY_PROBE = `
read_file() {
  label=$1;
  path=$2;
  if [ ! -e "$path" ]; then
    printf 'RFV1\\t%s\\tnot_found\\t\\n' "$label";
    return;
  fi;
  if [ ! -r "$path" ]; then
    printf 'RFV1\\t%s\\tpermission_denied\\t\\n' "$label";
    return;
  fi;
  if value=$(cat "$path" 2>/dev/null); then
    hex=$(printf '%s' "$value" | od -An -v -tx1 | tr -d ' \\n');
    printf 'RFV1\\t%s\\tok\\t%s\\n' "$label" "$hex";
  else
    printf 'RFV1\\t%s\\tsource_unavailable\\t\\n' "$label";
  fi;
};
read_command() {
  label=$1;
  shift;
  if value=$("$@" 2>/dev/null); then
    hex=$(printf '%s' "$value" | od -An -v -tx1 | tr -d ' \\n');
    printf 'RFV1\\t%s\\tok\\t%s\\n' "$label" "$hex";
  else
    printf 'RFV1\\t%s\\tsource_unavailable\\t\\n' "$label";
  fi;
};
read_file machine_id /etc/machine-id;
read_file fallback_machine_id /var/lib/dbus/machine-id;
read_file product_uuid /sys/class/dmi/id/product_uuid;
read_command hostname uname -n;
read_command sysname uname -s;
read_command machine uname -m
`.trim().replace(/\n\s*/g, ' ')

const iso = (time) => new Date(time).toISOString()
const clockMs = (clock, fallback = Date.now) => {
  const value = clock()
  return value instanceof Date ? value.getTime() : value ?? fallback()
}
const clean = (value) => String(value ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 500)
const attemptId = () => 'attempt:' + randomUUID()
const snapshotId = () => 'snapshot:' + randomUUID()

function decodeHex(value) {
  if (typeof value !== 'string' || value.length % 2 || !/^[0-9a-f]*$/i.test(value)) return null
  const bytes = Buffer.from(value, 'hex')
  if (!Buffer.from(bytes).equals(Buffer.from(value, 'hex'))) return null
  return bytes.toString('utf8').trim()
}

export function parseIdentityProbe(text) {
  const fields = new Map()
  for (const line of String(text).trim().split(/\r?\n/)) {
    if (!line.startsWith('RFV1\t')) continue
    const [, label, status, encoded = ''] = line.split('\t')
    fields.set(label, { status, value: decodeHex(encoded) })
  }
  return fields
}

function validMachineId(value) {
  return typeof value === 'string' && /^[0-9a-f]{32}$/i.test(value) ? value.toLowerCase() : null
}

function validProductUuid(value) {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (!/^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.test(normalized))
    return null
  if (/^0+$/.test(normalized.replaceAll('-', '')) || /^f+$/.test(normalized.replaceAll('-', '')))
    return null
  return normalized
}

export function verifiedMachineIdentity({ machineId, productUuid }) {
  const machine = validMachineId(machineId)
  const uuid = validProductUuid(productUuid)
  if (machine) return JSON.stringify([HOST_IDENTITY_POLICY.version, 'machine-id', machine])
  if (uuid) return JSON.stringify([HOST_IDENTITY_POLICY.version, 'dmi-product-uuid', uuid])
  return null
}

function identityFromProbe(text) {
  const fields = parseIdentityProbe(text)
  const fieldValue = (name) => (fields.get(name)?.status === 'ok' ? fields.get(name).value : null)
  const machineId =
    validMachineId(fieldValue('machine_id')) ?? validMachineId(fieldValue('fallback_machine_id'))
  const productUuid = validProductUuid(fieldValue('product_uuid'))
  const verified = verifiedMachineIdentity({ machineId, productUuid })
  if (!verified) {
    const missing = [
      !machineId && 'machine-id',
      !productUuid && 'DMI product UUID',
    ].filter(Boolean)
    return {
      ok: false,
      reason: 'identity_unresolved',
      message: '无法验证主机身份，缺少或无法读取 ' + missing.join('、'),
    }
  }
  const hostname = fieldValue('hostname')
  const sysname = fieldValue('sysname')
  const machine = fieldValue('machine')
  const fieldFailure = (...names) => {
    const status = names.map((name) => fields.get(name)?.status).find((value) => value !== 'ok')
    return status === 'permission_denied'
      ? 'permission_denied'
      : status === 'not_found'
        ? 'not_found'
        : 'source_unavailable'
  }
  const observedHostname = clean(hostname) || null
  const observedPlatform =
    sysname && machine ? clean(`${sysname.toLowerCase()}/${machine.toLowerCase()}`) : ''
  return {
    ok: true,
    identity: verified,
    key: hostKey(verified),
    hostname: observedHostname,
    platform: observedPlatform || null,
    hostnameReason: observedHostname ? undefined : fieldFailure('hostname'),
    platformReason: observedPlatform ? undefined : fieldFailure('sysname', 'machine'),
  }
}

const notApplicable = (value) => value === '' || /^\[?n\/a\]?$/i.test(value)
const integer = (value) =>
  /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null
const decimal = (value) => {
  if (!/^\d+(?:\.\d+)?$/.test(value)) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}
const normalizeUuid = (value) =>
  notApplicable(value) ? null : value.trim() || null
const uuidKey = (value) => value.toLowerCase()

class TelemetryParseError extends Error {
  constructor(message) {
    super(message)
    this.name = 'TelemetryParseError'
    this.reason = 'parse_error'
  }
}

export function parseGpuTelemetry(text, withModel = false) {
  if (!String(text).trim()) return []
  const rows = String(text)
    .trim()
    .split(/\r?\n/)
    .map((line, lineIndex) => {
      const values = line.split(',').map((value) => value.trim())
      const columns = withModel ? 7 : 6
      if (values.length !== columns)
        throw new TelemetryParseError(`第 ${lineIndex + 1} 行应有 ${columns} 列，实际为 ${values.length} 列`)
      const [rawUuid, rawIndex, rawUsed, rawTotal, rawUtil, rawPci] = values
      const index = integer(rawIndex)
      if (index === null) throw new TelemetryParseError(`第 ${lineIndex + 1} 行的 GPU 序号无效`)
      const memoryUnknown = notApplicable(rawUsed) || notApplicable(rawTotal)
      let memory = null
      if (!memoryUnknown) {
        const used = integer(rawUsed)
        const total = integer(rawTotal)
        if (used === null || total === null || total === 0 || used > total)
          throw new TelemetryParseError(`第 ${lineIndex + 1} 行的显存值无效`)
        const usedBytes = used * MIB
        const totalBytes = total * MIB
        if (!Number.isSafeInteger(usedBytes) || !Number.isSafeInteger(totalBytes))
          throw new TelemetryParseError(`第 ${lineIndex + 1} 行的显存超出可安全表示的范围`)
        memory = { usedBytes, totalBytes }
      }
      const utilUnknown = notApplicable(rawUtil)
      const percent = utilUnknown ? null : decimal(rawUtil)
      if (!utilUnknown && (percent === null || percent < 0 || percent > 100))
        throw new TelemetryParseError(`第 ${lineIndex + 1} 行的利用率无效`)
      return {
        ...(withModel ? { model: values[6] } : {}),
        uuid: normalizeUuid(rawUuid),
        index,
        memory,
        memoryUnknown,
        percent,
        utilUnknown,
        pciAddress: notApplicable(rawPci) ? null : rawPci,
      }
    })
  const counts = new Map()
  for (const row of rows)
    if (row.uuid) counts.set(uuidKey(row.uuid), (counts.get(uuidKey(row.uuid)) ?? 0) + 1)
  for (const row of rows) {
    row.identity = !row.uuid
      ? { state: 'unresolved', reason: 'missing' }
      : counts.get(uuidKey(row.uuid)) > 1
        ? { state: 'unresolved', reason: 'duplicate' }
        : { state: 'resolved' }
  }
  return rows
}

export function parseProcessTelemetry(text) {
  if (!String(text).trim()) return { rows: [], unresolved: 0 }
  let unresolved = 0
  const rows = String(text)
    .trim()
    .split(/\r?\n/)
    .map((line, lineIndex) => {
      const values = line.split(',').map((value) => value.trim())
      if (values.length !== 3)
        throw new TelemetryParseError(`第 ${lineIndex + 1} 行应有 3 列，实际为 ${values.length} 列`)
      const uuid = normalizeUuid(values[0])
      const pid = notApplicable(values[1]) ? null : integer(values[1])
      if (!notApplicable(values[1]) && (pid === null || pid < 1))
        throw new TelemetryParseError(`第 ${lineIndex + 1} 行的进程号无效`)
      if (!notApplicable(values[2]) && decimal(values[2]) === null)
        throw new TelemetryParseError(`第 ${lineIndex + 1} 行的进程显存无效`)
      if (!uuid || pid === null) unresolved++
      const memoryMiB = notApplicable(values[2]) ? null : decimal(values[2])
      return {
        uuid,
        pid,
        memoryUsedBytes:
          memoryMiB === null ? null : Math.round(memoryMiB * MIB),
      }
    })
  return { rows, unresolved }
}

const hexText = (value) => {
  if (typeof value !== 'string' || value.length % 2 || !/^[0-9a-f]*$/i.test(value))
    return null
  const bytes = Buffer.from(value, 'hex')
  return Buffer.from(bytes).equals(Buffer.from(value, 'hex'))
    ? bytes.toString('utf8')
    : null
}

// Parse only values emitted by PROCESS_PROBE. Missing fields are unknown; they
// never turn into a process name, a user, or a zero start time.
export function parseProcessProbe(text) {
  const processes = new Map()
  const row = (pid) => {
    if (!processes.has(pid)) processes.set(pid, { pid })
    return processes.get(pid)
  }
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.startsWith('RFV1\t')) continue
    const [, pid, field, a = '', b = ''] = line.split('\t')
    if (!/^[1-9][0-9]*$/.test(pid || '')) continue
    const process = row(pid)
    if (field === 'stat') {
      const stat = hexText(a)
      if (!stat) continue
      const close = stat.lastIndexOf(')')
      const tail = close < 0 ? [] : stat.slice(close + 1).trim().split(/\s+/)
      // Field 22 is starttime. The state is field 3 and comm may contain spaces.
      if (tail.length >= 20 && /^[0-9]+$/.test(tail[19])) process.startTicks = tail[19]
      else process.statDenied = true
    } else if (field === 'cmdline') {
      const value = hexText(a)
      if (value !== null) {
        const args = value.split('\0')
        if (args.at(-1) === '') args.pop()
        process.command = args
      }
    } else if (field === 'cmdline_denied' || field === 'stat_denied') {
      process.commandDenied = field === 'cmdline_denied' || process.commandDenied
      if (field === 'stat_denied') process.statDenied = true
    } else if (field === 'user') {
      const name = hexText(b)
      if (/^[0-9]+$/.test(a) && name !== null)
        process.user = { uid: Number(a), name }
    } else if (field === 'user_denied') {
      process.userDenied = true
    } else if (field === 'pidns') {
      const namespace = hexText(a)
      if (namespace) process.pidNamespace = namespace
    } else if (field === 'pidns_denied') {
      process.namespaceDenied = true
    } else if (field === 'cgroup') {
      const cgroup = hexText(a)
      if (cgroup !== null)
        process.cgroup = cgroup.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    } else if (field === 'cgroup_denied') {
      process.cgroupDenied = true
    }
  }
  return [...processes.values()]
}

function launchRecordQuery() {
  return (
    'for f in "$HOME/.local/state/remote-fleet/jobs"/*/j-*/process.json; do ' +
    '[ -f "$f" ] || continue; value=$(cat "$f" 2>/dev/null) || continue; ' +
    'hex=$(printf "%s" "$value" | od -An -v -tx1 | tr -d " \\n"); ' +
    'printf "RFV1\\t%s\\t%s\\n" "${f%/process.json}" "$hex"; done'
  )
}

export function parseLaunchRecords(text) {
  const records = []
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.startsWith('RFV1\t')) continue
    const [, directory, encoded] = line.split('\t')
    const parts = (directory || '').split('/')
    const jobId = parts.find((part) => /^j-[0-9a-f]{8}-[0-9a-f]{3}$/.test(part))
    const scope = parts.find((part) => /^[0-9a-f]{64}$/.test(part))
    if (!scope || !jobId) continue
    const value = hexText(encoded)
    if (value === null) continue
    try {
      const record = JSON.parse(value)
      if (
        record.jobId === jobId &&
        typeof record.name === 'string' &&
        Number.isSafeInteger(record.pid) &&
        record.pid > 0 &&
        typeof record.startTicks === 'string' &&
        typeof record.pidNamespace === 'string'
      )
        records.push({ ...record, scope })
    } catch {}
  }
  return records
}

export async function collectHostLaunchRecords(rows, {
  remote = transport,
  signal,
  references,
} = {}) {
  const records = []
  const hosts = rows.filter((row) => (!row.kind || row.kind === 'host') && (!references || references.includes(row.name)))
  for (const host of hosts) {
    try {
      const output = await remote.capture(
        await remote.route(host),
        commandFor(host, ['sh', '-c', launchRecordQuery()]),
        signal,
      )
      const wanted = new Set(
        rows
          .filter((row) => (row.kind === 'host' || row.kind === 'docker' || row.kind === 'pod') &&
            (row.name === host.name || row.parent === host.name))
          .map((row) => registryIdentity(row.name, rows)),
      )
      records.push(...parseLaunchRecords(output).filter((record) => wanted.has(record.scope)))
    } catch {}
  }
  return records
}

function commandFor(row, argv) {
  return transport.command({ ...row, cwd: '' }, argv)
}

function errorReason(error) {
  if (error?.reason) return error.reason
  const text = String(error?.message || error || '').toLowerCase()
  if (error?.killed || error?.code === 'ETIMEDOUT' || /超时|timed?\s*out/.test(text)) return 'timeout'
  if (/permission|denied|未授权|拒绝访问/.test(text)) return 'permission_denied'
  if (/unsupported|not supported|unknown option|invalid option|不支持|未知选项/.test(text))
    return 'unsupported'
  if (/not found|command not found|未找到/.test(text)) return 'not_found'
  return 'transport_error'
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

function observationState(value, observedAt, validUntil, source = SOURCE) {
  return {
    state: 'value',
    value,
    observedAt,
    source,
    validity: { validUntil },
  }
}

function observationUnknown(reason, observedAt, validUntil, source = SOURCE) {
  return { state: 'unknown', reason, observedAt, source, validity: { validUntil } }
}

async function mapLimited(values, limit, run) {
  const output = new Array(values.length)
  let next = 0
  async function worker() {
    while (next < values.length) {
      const index = next++
      output[index] = await run(values[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker))
  return output
}

function resolveHostRow(reference, rows) {
  let row = rows.find((candidate) => candidate.name === reference)
  const seen = new Set()
  while (row?.parent && !seen.has(row.parent)) {
    seen.add(row.parent)
    row = rows.find((candidate) => candidate.name === row.parent)
  }
  return row && (!row.kind || row.kind === 'host') ? row : null
}

function aggregateCapability(capability, statuses, observedAt) {
  const states = statuses.map((status) => status.state)
  if (!statuses.length)
    return { capability, state: 'unknown', reason: 'not_collected', observedAt }
  if (states.every((state) => state === 'available'))
    return { capability, state: 'available', observedAt }
  if (states.some((state) => state === 'available'))
    return { capability, state: 'unknown', reason: 'source_unavailable', observedAt }
  if (states.every((state) => state === 'unavailable')) {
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

export async function collectHostGpuSnapshot(
  rows,
  {
    references,
    signal,
    remote = transport,
    clock = Date.now,
    evaluateAt,
    maxAgeMs = 30000,
    launchRecords = [],
    processDetails = true,
    models,
  } = {},
) {
  signal?.throwIfAborted()
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1)
    throw Error('主机快照有效期必须是正整数毫秒')

  const requestedReferences = references
    ? [...new Set(references)]
    : rows.filter((row) => !row.kind || row.kind === 'host').map((row) => row.name)
  const connections = requestedReferences.map((reference) => {
    const row = resolveHostRow(reference, rows)
    if (!row) throw Error('无法将目标关联到具体主机：' + reference)
    return row
  })
  const uniqueConnections = [...new Map(connections.map((row) => [row.name, row])).values()]
  const attempts = []
  const scopes = []

  if (!uniqueConnections.length) {
    const started = clockMs(clock)
    const completed = Math.max(started, clockMs(clock))
    attempts.push(attempt('hosts', SOURCE, started, completed, 'complete'))
    scopes.push({ scope: 'hosts', attempt: attempts[0], complete: true })
  }

  const probes = await mapLimited(uniqueConnections, 4, async (connection) => {
    signal?.throwIfAborted()
    const scope = 'connection:' + connection.name
    const started = clockMs(clock)
    try {
      const routed = await remote.route(connection)
      const output = await remote.capture(
        routed,
        commandFor(connection, ['sh', '-c', IDENTITY_PROBE]),
        signal,
      )
      if (signal?.aborted) signal.throwIfAborted()
      const identity = identityFromProbe(output)
      const completed = Math.max(started, clockMs(clock))
      if (!identity.ok) {
        const failed = attempt(
          scope,
          IDENTITY_SOURCE,
          started,
          completed,
          'failed',
          identity.reason,
          identity.message,
        )
        return { connection, failed }
      }
      return {
        connection,
        routed,
        identity,
        ok: attempt(scope, IDENTITY_SOURCE, started, completed, 'complete'),
      }
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted()
      const completed = Math.max(started, clockMs(clock))
      const reason = errorReason(error)
      return {
        connection,
        failed: attempt(scope, IDENTITY_SOURCE, started, completed, 'failed', reason, error?.message),
      }
    }
  })

  const hosts = new Map()
  for (const probe of probes) {
    const scope = 'connection:' + probe.connection.name
    if (probe.failed) {
      attempts.push(probe.failed)
      scopes.push({ scope, attempt: probe.failed, complete: false, reason: probe.failed.error.reason })
      continue
    }
    attempts.push(probe.ok)
    scopes.push({ scope, attempt: probe.ok, complete: true })
    const host = hosts.get(probe.identity.key)
    if (host) {
      host.connectionRefs.push(probe.connection.name)
      host.hostname ||= probe.identity.hostname
      host.platform ||= probe.identity.platform
      host.hostnameReason ||= probe.identity.hostnameReason
      host.platformReason ||= probe.identity.platformReason
      host.observedAt = Math.max(host.observedAt, Date.parse(probe.ok.completedAt))
    } else {
      hosts.set(probe.identity.key, {
        identity: probe.identity,
        connectionRefs: [probe.connection.name],
        routed: probe.routed,
        connection: probe.connection,
        hostname: probe.identity.hostname,
        platform: probe.identity.platform,
        hostnameReason: probe.identity.hostnameReason,
        platformReason: probe.identity.platformReason,
        observedAt: Date.parse(probe.ok.completedAt),
      })
    }
  }

  const data = {
    hosts: [],
    physicalGpus: [],
    pods: [],
    dockerContainers: [],
    placements: [],
    processes: [],
    claims: [],
    capabilities: [],
    permissions: [],
  }
  const telemetryStatuses = []
  const processStatuses = []
  const processScopes = new Map()
  const processProbeBefore = new Map()

  for (const [key, host] of hosts) {
    signal?.throwIfAborted()
    const hostObservedAt = iso(host.observedAt)
    const hostValidUntil = iso(host.observedAt + maxAgeMs)
    const hostname = host.hostname
      ? observationState(host.hostname, hostObservedAt, hostValidUntil, IDENTITY_SOURCE)
      : observationUnknown(
          host.hostnameReason || 'source_unavailable',
          hostObservedAt,
          hostValidUntil,
          IDENTITY_SOURCE,
        )
    const platform = host.platform
      ? observationState(host.platform, hostObservedAt, hostValidUntil, IDENTITY_SOURCE)
      : observationUnknown(
          host.platformReason || 'source_unavailable',
          hostObservedAt,
          hostValidUntil,
          IDENTITY_SOURCE,
        )
    data.hosts.push({
      key,
      hostname,
      platform,
      connectionRefs: [...new Set(host.connectionRefs)].sort(),
    })

    const telemetryScope = `gpu-telemetry:${key}`
    let telemetryStarted = clockMs(clock)
    let devices
    let telemetryAt
    try {
      const output = await remote.capture(
        host.routed,
        commandFor(host.connection, models ? [DEVICE_QUERY[0], DEVICE_QUERY[1] + ',name', DEVICE_QUERY[2]] : DEVICE_QUERY),
        signal,
      )
      if (signal?.aborted) signal.throwIfAborted()
      devices = parseGpuTelemetry(output, Boolean(models))
      const completed = Math.max(telemetryStarted, clockMs(clock))
      telemetryAt = completed
      const unresolved = devices.filter((device) => device.identity.state === 'unresolved').length
      const result = attempt(
        telemetryScope,
        SOURCE,
        telemetryStarted,
        completed,
        unresolved ? 'partial' : 'complete',
        unresolved ? 'identity_unresolved' : undefined,
        unresolved ? `${unresolved} 个 GPU 的硬件身份无法唯一确认` : undefined,
      )
      attempts.push(result)
      scopes.push({
        scope: telemetryScope,
        attempt: result,
        complete: !unresolved,
        reason: unresolved ? 'identity_unresolved' : undefined,
      })
      telemetryStatuses.push({ state: 'available' })
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted()
      const completed = Math.max(telemetryStarted, clockMs(clock))
      const reason = error instanceof TelemetryParseError ? 'parse_error' : errorReason(error)
      const failed = attempt(telemetryScope, SOURCE, telemetryStarted, completed, 'failed', reason, error?.message)
      attempts.push(failed)
      scopes.push({ scope: telemetryScope, attempt: failed, complete: false, reason })
      telemetryStatuses.push({ state: 'unavailable', reason })
      continue
    }

    const telemetryTime = iso(telemetryAt)
    const telemetryValidity = iso(telemetryAt + maxAgeMs)
    for (const device of devices) {
      const resolved = device.identity.state === 'resolved'
      if (resolved && models && device.model) models[physicalGpuKey(key, device.uuid)] = device.model
      data.physicalGpus.push({
        key: resolved ? physicalGpuKey(key, device.uuid) : null,
        hostKey: key,
        identity: device.identity,
        gpuUuid:
          device.uuid === null
            ? observationUnknown('identity_unresolved', telemetryTime, telemetryValidity)
            : observationState(device.uuid, telemetryTime, telemetryValidity),
        gpuIndex: observationState(device.index, telemetryTime, telemetryValidity),
        pciAddress:
          device.pciAddress === null
            ? observationUnknown('unsupported', telemetryTime, telemetryValidity)
            : observationState(device.pciAddress, telemetryTime, telemetryValidity),
        memory:
          device.memory === null
            ? observationUnknown(
                device.memoryUnknown ? 'unsupported' : 'source_unavailable',
                telemetryTime,
                telemetryValidity,
              )
            : observationState(device.memory, telemetryTime, telemetryValidity),
        utilization:
          device.percent === null
            ? observationUnknown(
                device.utilUnknown ? 'unsupported' : 'source_unavailable',
                telemetryTime,
                telemetryValidity,
              )
            : observationState(
                { percent: device.percent, scope: 'device' },
                telemetryTime,
                telemetryValidity,
              ),
        processSummary: observationUnknown(
          'not_collected',
          telemetryTime,
          telemetryValidity,
        ),
      })
    }

    if (processDetails) {
      let beforeProbe = new Map()
      try {
        const output = await remote.capture(
          host.routed,
          commandFor(host.connection, ['sh', '-c', PROCESS_PROBE]),
          signal,
        )
        beforeProbe = new Map(parseProcessProbe(output).map((row) => [row.pid, row]))
      } catch {}
      processProbeBefore.set(key, beforeProbe)
    }

    const processScope = `gpu-processes:${key}`
    const processStarted = clockMs(clock)
    let process
    let hostProcessRows = []
    try {
      const output = await remote.capture(
        host.routed,
        commandFor(host.connection, PROCESS_QUERY),
        signal,
      )
      if (signal?.aborted) signal.throwIfAborted()
      process = parseProcessTelemetry(output)
      hostProcessRows = process.rows
      var processCompleted = Math.max(processStarted, clockMs(clock))
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted()
      const completed = Math.max(processStarted, clockMs(clock))
      const reason = error instanceof TelemetryParseError ? 'parse_error' : errorReason(error)
      const failed = attempt(processScope, SOURCE, processStarted, completed, 'failed', reason, error?.message)
      attempts.push(failed)
      scopes.push({ scope: processScope, attempt: failed, complete: false, reason })
      processStatuses.push({ state: 'unavailable', reason })
      const processTime = iso(completed)
      const processValidity = iso(completed + maxAgeMs)
      for (const gpu of data.physicalGpus.filter((row) => row.hostKey === key))
        gpu.processSummary = observationUnknown(reason, processTime, processValidity)
      continue
    }

    const processTime = iso(processCompleted)
    const processValidity = iso(processCompleted + maxAgeMs)
    const resolvedByUuid = new Map(
      data.physicalGpus
        .filter((gpu) => gpu.hostKey === key && gpu.key)
        .map((gpu) => [uuidKey(gpu.gpuUuid.value), gpu]),
    )
    const counts = new Map()
    for (const row of process.rows) {
      const gpu = row.uuid && resolvedByUuid.get(uuidKey(row.uuid))
      if (!gpu) continue
      const current = counts.get(gpu.key) ?? { observedCount: 0, knownCount: 0, unknownCount: 0 }
      current.observedCount++
      if (row.pid === null) current.unknownCount++
      else current.knownCount++
      counts.set(gpu.key, current)
    }
    for (const gpu of data.physicalGpus.filter((row) => row.hostKey === key)) {
      if (!gpu.key) {
        gpu.processSummary = observationUnknown(
          'identity_unresolved',
          processTime,
          processValidity,
        )
        continue
      }
      const summary = counts.get(gpu.key) ?? {
        observedCount: 0,
        knownCount: 0,
        unknownCount: 0,
      }
      gpu.processSummary = observationState(summary, processTime, processValidity)
    }

    const unattributed = process.rows.filter(
      (row) => !row.uuid || row.pid === null || !resolvedByUuid.has(uuidKey(row.uuid)),
    ).length
    if (processDetails && process.rows.some((row) => row.pid !== null))
      processScopes.set(key, hostProcessRows)
    if (unattributed) {
      const partial = attempt(
        processScope,
        SOURCE,
        processStarted,
        processCompleted,
        'partial',
        'identity_unresolved',
        `${unattributed} 个 GPU 进程记录无法关联到已验证的物理 GPU`,
      )
      attempts.push(partial)
      scopes.push({
        scope: processScope,
        attempt: partial,
        complete: false,
        reason: 'identity_unresolved',
      })
      processStatuses.push({ state: 'unknown', reason: 'identity_unresolved' })
    } else {
      const success = attempt(processScope, SOURCE, processStarted, processCompleted, 'complete')
      attempts.push(success)
      scopes.push({ scope: processScope, attempt: success, complete: true })
      processStatuses.push({ state: 'available' })
    }
  }

  // Process identity is sampled after the GPU query. A changed PID is by then a
  // different process instance, so it is not silently joined to the GPU row.
  for (const [hostKeyValue, host] of hosts) {
    if (!processScopes.has(hostKeyValue)) continue
    const processScope = `gpu-process-probes:${hostKeyValue}`
    const started = clockMs(clock)
    let observed
    let recorded = []
    try {
      const output = await remote.capture(
        host.routed,
        commandFor(host.connection, ['sh', '-c', PROCESS_PROBE]),
        signal,
      )
      if (signal?.aborted) signal.throwIfAborted()
      const recordsQuery = launchRecordQuery()
      if (recordsQuery) {
        const recordsOutput = await remote.capture(
          host.routed,
          commandFor(host.connection, ['sh', '-c', recordsQuery]),
          signal,
        )
        recorded = parseLaunchRecords(recordsOutput)
      }
      const completed = Math.max(started, clockMs(clock))
      const ok = attempt(processScope, PROCESS_SOURCE, started, completed, 'complete')
      attempts.push(ok)
      scopes.push({ scope: processScope, attempt: ok, complete: true })
      observed = parseProcessProbe(output)
      var processIdentityCompleted = completed
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted()
      const completed = Math.max(started, clockMs(clock))
      const reason = errorReason(error)
      const failed = attempt(
        processScope,
        PROCESS_SOURCE,
        started,
        completed,
        'failed',
        reason,
        error?.message,
      )
      attempts.push(failed)
      scopes.push({ scope: processScope, attempt: failed, complete: false, reason })
      processStatuses.push({ state: 'unavailable', reason })
      continue
    }

    const byUuid = new Map(
      data.physicalGpus
        .filter((gpu) => gpu.hostKey === hostKeyValue && gpu.key)
        .map((gpu) => [uuidKey(gpu.gpuUuid.value), gpu]),
    )
    const byPid = new Map(observed.map((process) => [process.pid, process]))
    for (const row of processScopes.get(hostKeyValue)) {
      if (row.pid === null || !row.uuid) continue
      const current = byPid.get(row.pid)
      const prior = processProbeBefore.get(hostKeyValue)?.get(row.pid)
      const gpu = byUuid.get(uuidKey(row.uuid))
      if (
        !current ||
        !prior ||
        !gpu ||
        current.startTicks !== prior.startTicks ||
        current.pidNamespace !== prior.pidNamespace
      )
        continue
      const at = iso(processIdentityCompleted)
      const validUntil = iso(processIdentityCompleted + maxAgeMs)
      const completeIdentity =
        current.startTicks && current.pidNamespace
          ? { startTicks: current.startTicks, pidNamespace: current.pidNamespace }
          : null
      const command = current.commandDenied
        ? observationUnknown('permission_denied', at, validUntil, PROCESS_SOURCE)
        : current.command
          ? observationState(
              current.command.length ? current.command : ['[kernel-thread]'],
              at,
              validUntil,
              PROCESS_SOURCE,
            )
          : observationUnknown('source_unavailable', at, validUntil, PROCESS_SOURCE)
      const user =
        current.user && !current.userDenied
          ? observationState(current.user, at, validUntil, PROCESS_SOURCE)
          : observationUnknown(
              current.userDenied ? 'permission_denied' : 'source_unavailable',
              at,
              validUntil,
              PROCESS_SOURCE,
            )
      const sourceRow = rows.find((row) =>
        (!row.kind || row.kind === 'host') && row.name === host.connection.name)
      const launch = completeIdentity
        ? recorded.find(
            (record) =>
              record.scope === registryIdentity(host.connection.name, rows) &&
              record.name === host.connection.name &&
              record.pid === row.pid &&
              record.startTicks === current.startTicks &&
              record.pidNamespace === current.pidNamespace,
          )
        : null
      data.processes.push({
        key: completeIdentity
          ? processKey(
              hostKeyValue,
              row.pid,
              current.startTicks,
              current.pidNamespace,
            )
          : scopedProcessKey(
              { kind: 'host_connection', connection: host.connection.name },
              row.pid,'unresolved-' + row.pid,
              'unresolved-namespace',
            ),
        identity: {
          hostKey: hostKeyValue,
          pid: row.pid,
          startTicks: completeIdentity?.startTicks ?? null,
          pidNamespace: completeIdentity?.pidNamespace ?? null,
        },
        sourceScope: { kind: 'host_connection', connection: host.connection.name },
        command,
        user,
        ...(current.cgroupDenied
          ? {
              cgroup: observationUnknown(
                'permission_denied',
                at,
                validUntil,
                PROCESS_SOURCE,
              ),
            }
          : current.cgroup
            ? {
                cgroup: observationState(
                  current.cgroup,
                  at,
                  validUntil,
                  PROCESS_SOURCE,
                ),
              }
            : {}),
        gpuBindings: observationState(
          [
            {
              physicalGpuKey: gpu.key,
              gpuUuid: row.uuid,
              ...(row.memoryUsedBytes === null
                ? {}
                : { memoryUsedBytes: row.memoryUsedBytes }),
              evidence: ['nvidia_process_list'],
            },
          ],
          at,
          validUntil,
          PROCESS_SOURCE,
        ),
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
          : { state: 'unknown' },
      })
    }
  }

  const generated =
    evaluateAt !== undefined
      ? Number(evaluateAt)
      : Math.max(
          clockMs(clock),
          ...attempts.map((row) => Date.parse(row.completedAt)),
          0,
        )
  const generatedAt = iso(generated)
  const telemetryReason = telemetryStatuses.find((row) => row.reason)?.reason
  const processReason = processStatuses.find((row) => row.reason)?.reason
  const identityFailure = probes.find((probe) => probe.failed)?.failed.error.reason
  data.capabilities = [
    aggregateCapability(
      'gpu_telemetry',
      telemetryStatuses.length
        ? telemetryStatuses
        : uniqueConnections.length
          ? [{ state: 'unavailable', reason: telemetryReason ?? identityFailure ?? 'source_unavailable' }]
          : [{ state: 'unknown', reason: telemetryReason ?? 'not_collected' }],
      generatedAt,
    ),
    aggregateCapability(
      'gpu_processes',
      processStatuses.length
        ? processStatuses
        : hosts.size
          ? [{ state: 'unknown', reason: processReason ?? 'not_collected' }]
        : uniqueConnections.length
          ? [{ state: 'unavailable', reason: processReason ?? identityFailure ?? 'source_unavailable' }]
          : [{ state: 'unknown', reason: processReason ?? 'not_collected' }],
      generatedAt,
    ),
  ]

  const completedScopes = scopes.filter((row) => row.complete).map((row) => row.scope)
  const omissions = scopes
    .filter((row) => !row.complete)
    .map((row) => ({
      scope: row.scope,
      reason: row.reason,
      attemptId: row.attempt.attemptId,
    }))
  const coverage = {
    state: !completedScopes.length
      ? 'unavailable'
      : omissions.length
        ? 'partial'
        : 'complete',
    requestedScopes: scopes.map((row) => row.scope),
    completedScopes,
    omissions,
  }

  const freshnessTimes = []
  const validityTimes = []
  for (const host of data.hosts)
    for (const field of ['hostname', 'platform']) {
      freshnessTimes.push(Date.parse(host[field].observedAt))
      validityTimes.push(Date.parse(host[field].validity.validUntil))
    }
  for (const gpu of data.physicalGpus)
    for (const field of ['gpuUuid', 'gpuIndex', 'pciAddress', 'memory', 'utilization', 'processSummary']) {
      freshnessTimes.push(Date.parse(gpu[field].observedAt))
      validityTimes.push(Date.parse(gpu[field].validity.validUntil))
    }
  for (const process of data.processes)
    for (const field of ['command', 'user', 'cgroup', 'gpuBindings']) {
      if (!process[field]) continue
      freshnessTimes.push(Date.parse(process[field].observedAt))
      if (process[field].validity)
        validityTimes.push(Date.parse(process[field].validity.validUntil))
    }
  for (const capability of data.capabilities) freshnessTimes.push(Date.parse(capability.observedAt))
  const snapshot = {
    snapshotId: snapshotId(),
    schemaVersion: RESOURCE_SCHEMA_VERSION,
    generatedAt,
    data,
    coverage,
    freshness: {
      newestObservationAt: freshnessTimes.length ? iso(Math.max(...freshnessTimes)) : null,
      oldestObservationAt: freshnessTimes.length ? iso(Math.min(...freshnessTimes)) : null,
      state:
        validityTimes.length && validityTimes.some((time) => time <= generated)
          ? 'stale'
          : 'current',
      evaluatedAt: generatedAt,
    },
    attempts,
  }
  return parseResourceSnapshot(snapshot)
}

export function gpuRowsFromSnapshot(snapshot) {
  return snapshot.data.hosts.map((host) => {
    const gpus = snapshot.data.physicalGpus
      .filter((gpu) => gpu.hostKey === host.key)
      .flatMap((gpu) => {
        if (!gpu.key || gpu.memory.state !== 'value' || gpu.utilization.state !== 'value')
          return []
        return [
          {
            uuid: gpu.gpuUuid.value,
            index: gpu.gpuIndex.value,
            model: host.hostname.state === 'value' ? host.hostname.value : host.connectionRefs[0],
            used: gpu.memory.value.usedBytes / MIB,
            total: gpu.memory.value.totalBytes / MIB,
            util: gpu.utilization.value.percent,
          },
        ]
      })
    return {
      name: host.connectionRefs[0],
      hostKey: host.key,
      gpus,
      stale: snapshot.freshness.state !== 'current',
    }
  })
}
