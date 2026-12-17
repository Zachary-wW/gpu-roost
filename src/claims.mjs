import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { dir as configDir } from './registry.mjs'
import { resolveClaimTargetSet } from './placement-overlap.mjs'

// One SQLite database is the authority. BEGIN IMMEDIATE serializes readers that
// decide a write across Node processes; WAL and synchronous=FULL make a committed
// decision survive a crash. A CAS on generation makes a stale client incapable
// of changing a successor's row.

const MAX_DURATION_MS = 90 * 24 * 60 * 60 * 1000
const CAPABILITY = /^[A-Za-z0-9_-]{43}$/
const IDEMPOTENCY = /^[A-Za-z0-9._:-]{1,200}$/
const text = (v, max = 512) => typeof v === 'string' && v.length > 0 && v.length <= max && v.isWellFormed() && !v.includes('\0')
const optionalText = (v, max = 512) => v === undefined || (typeof v === 'string' && v.length > 0 && v.length <= max && v.isWellFormed() && !v.includes('\0'))
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest()
const safeEqual = (a, b) => {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

/** The principal comes from a trusted process credential. An arbitrary label is never an owner. */
export function principalFromEnvironment(env = process.env) {
  if (env.REMOTE_FLEET_PRINCIPAL) {
    const [issuer, subject, ...rest] = env.REMOTE_FLEET_PRINCIPAL.split(':')
    if (rest.length || !issuer || !subject) throw Error('REMOTE_FLEET_PRINCIPAL 无效')
    return { issuer, subject }
  }
  if (env.ORCA_AGENT_SESSION_ID) return { issuer: 'orca', subject: env.ORCA_AGENT_SESSION_ID }
  if (env.USER) return { issuer: 'local-user', subject: env.USER }
  throw Error('无法确定已认证的操作主体')
}

export function defaultClaimDatabase(env = process.env) {
  return env.REMOTE_FLEET_CLAIMS_DB || join(configDir, 'claims.sqlite3')
}

function open(file) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(file)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS claims (
      claim_id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      owner_labels TEXT NOT NULL,
      purpose TEXT NOT NULL,
      bindings TEXT NOT NULL,
      canonical_keys TEXT NOT NULL,
      acquired_at INTEGER NOT NULL,
      renewed_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      generation INTEGER NOT NULL,
      state TEXT NOT NULL,
      capability_hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS idempotency (
      owner TEXT NOT NULL,
      operation TEXT NOT NULL,
      key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      result TEXT NOT NULL,
      PRIMARY KEY (owner, operation, key)
    );
    CREATE INDEX IF NOT EXISTS claims_state_expiry ON claims(state, expires_at);
  `)
  return db
}

const ownerKey = (owner) => owner.issuer + '\0' + owner.subject
function authorityKey(database) {
  const file = database + '.key'
  try {
    const value = readFileSync(file, 'utf8').trim()
    if (!CAPABILITY.test(value)) throw Error('claim authority key 格式错误')
    return value
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const value = randomBytes(32).toString('base64url')
    writeFileSync(file, value, { flag: 'wx', mode: 0o600 })
    chmodSync(file, 0o600)
    return value
  }
}
const fingerprintCapability = (key, claimId, capability) =>
  createHmac('sha256', key).update(claimId + '\0' + capability).digest('hex')
const publicRecord = (row, now) => {
  let state = row.state
  if (state === 'active' && row.expires_at <= now) state = 'expired'
  return {
    claimId: row.claim_id,
    targets: JSON.parse(row.bindings),
    canonicalKeys: JSON.parse(row.canonical_keys),
    owner: JSON.parse(row.owner),
    ownerLabels: JSON.parse(row.owner_labels),
    purpose: JSON.parse(row.purpose),
    acquiredAt: new Date(row.acquired_at).toISOString(),
    renewedAt: new Date(row.renewed_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
    state,
    generation: row.generation,
  }
}
function validateListFilter({ targetKey, state }) {
  if (targetKey !== undefined && !text(targetKey, 1024)) throw Error('targetKey 无效')
  if (state !== undefined && !['active', 'expired', 'released'].includes(state)) throw Error('state 无效')
}
function listPublicClaims(rows, { now, owner, targetKey, state }) {
  const claims = rows.map((row) => publicRecord(row, now))
    .filter((claim) => !owner || (claim.owner.issuer === owner.issuer && claim.owner.subject === owner.subject))
    .filter((claim) => !targetKey || claim.canonicalKeys.includes(targetKey) || claim.targets.some((b) => b.overlap.state === 'unknown' && JSON.stringify(b.target).includes(targetKey)))
    .filter((claim) => state === undefined || claim.state === state)
  return {
    snapshotAt: new Date(now).toISOString(),
    authority: 'local',
    claims,
    checkedConflicts: 'canonical claims in this local authority only',
  }
}

/** Read the shared authority without creating its database, key or schema. */
export function readClaimList({ database = defaultClaimDatabase(), clock = Date.now, ...filter } = {}) {
  validateListFilter(filter)
  const now = clock()
  if (!existsSync(database)) return listPublicClaims([], { now, ...filter })
  const db = new DatabaseSync(database, { readOnly: true })
  try {
    const rows = db.prepare('SELECT * FROM claims ORDER BY acquired_at, claim_id').all()
    return listPublicClaims(rows, { now, ...filter })
  } finally {
    db.close()
  }
}

function validateRequest(input, { acquire = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('请求格式错误')
  const allowed = acquire
    ? ['targets', 'durationMs', 'purpose', 'ownerLabels', 'idempotencyKey']
    : ['claimId', 'capability', 'expectedGeneration', 'durationMs', 'purpose', 'idempotencyKey']
  for (const key of Object.keys(input)) if (!allowed.includes(key)) throw Error('未知字段 ' + key)
  if (!text(input.idempotencyKey, 200) || !IDEMPOTENCY.test(input.idempotencyKey))
    throw Error('需要有效的 idempotencyKey')
  if (!Number.isSafeInteger(input.durationMs) || input.durationMs < 1 || input.durationMs > MAX_DURATION_MS)
    throw Error('durationMs 必须是正的安全整数，最长 90 天')
  if (!input.purpose || typeof input.purpose !== 'object' || Array.isArray(input.purpose))
    throw Error('需要 purpose')
  const purpose = {}
  for (const [key, value] of Object.entries(input.purpose)) {
    if (!['taskId', 'displayText', 'interruptible'].includes(key)) throw Error('purpose 字段无效')
    if (key === 'interruptible' ? typeof value !== 'boolean' : !optionalText(value)) throw Error('purpose 字段无效')
    if (value !== undefined) purpose[key] = value
  }
  if (typeof purpose.interruptible !== 'boolean') throw Error('需要明确说明是否允许中断')
  if (acquire) {
    if (!Array.isArray(input.targets) || input.targets.length === 0 || input.targets.length > 256)
      throw Error('需要至少一个明确目标')
    if (input.ownerLabels !== undefined && (!input.ownerLabels || typeof input.ownerLabels !== 'object' || Array.isArray(input.ownerLabels)))
      throw Error('ownerLabels 无效')
    const ownerLabels = input.ownerLabels || {}
    for (const [key, value] of Object.entries(ownerLabels)) {
      if (!['displayName', 'sessionId', 'taskId', 'workspaceId'].includes(key) || !optionalText(value))
        throw Error('ownerLabels 字段无效')
    }
    return { targets: input.targets, durationMs: input.durationMs, purpose, ownerLabels, idempotencyKey: input.idempotencyKey }
  }
  if (!text(input.claimId) || typeof input.capability !== 'string' || !CAPABILITY.test(input.capability))
    throw Error('需要 claimId、capability 和 expectedGeneration')
  if (!Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 1)
    throw Error('expectedGeneration 无效')
  return {
    claimId: input.claimId,
    capability: input.capability,
    expectedGeneration: input.expectedGeneration,
    durationMs: input.durationMs,
    purpose,
    idempotencyKey: input.idempotencyKey,
  }
}

export function createClaimAuthority({ database = defaultClaimDatabase(), clock = Date.now, resources } = {}) {
  if (typeof resources !== 'function') throw Error('claim authority 需要资源证据函数')
  mkdirSync(dirname(database), { recursive: true, mode: 0o700 })
  const capabilityKey = authorityKey(database)
  const db = open(database)

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      try { db.exec('ROLLBACK') } catch {}
      throw error
    }
  }
  function replay(owner, operation, request) {
    const id = ownerKey(owner)
    const fingerprint = hash(request).toString('hex')
    const prior = db.prepare('SELECT request_hash, result FROM idempotency WHERE owner=? AND operation=? AND key=?').get(id, operation, request.idempotencyKey)
    if (!prior) return null
    if (prior.request_hash !== fingerprint) throw Object.assign(Error('idempotencyKey 已用于不同请求'), { code: 'idempotency_conflict' })
    return { ...JSON.parse(prior.result), replayed: true }
  }
  function remember(owner, operation, request, result) {
    db.prepare('INSERT INTO idempotency(owner, operation, key, request_hash, result) VALUES(?,?,?,?,?)').run(
      ownerKey(owner), operation, request.idempotencyKey, hash(request).toString('hex'), JSON.stringify(result),
    )
    return result
  }

  return {
    close() { db.close() },
    list({ owner, targetKey, state } = {}, asPrincipal = principalFromEnvironment()) {
      validateListFilter({ targetKey, state })
      const now = clock()
      const rows = db.prepare('SELECT * FROM claims ORDER BY acquired_at, claim_id').all()
      return listPublicClaims(rows, { now, owner, targetKey, state })
    },
    get(claimId, asPrincipal = principalFromEnvironment()) {
      if (!text(claimId)) throw Error('claimId 无效')
      const row = db.prepare('SELECT * FROM claims WHERE claim_id=?').get(claimId)
      return row ? publicRecord(row, clock()) : { error: { code: 'not_found', message: 'claim 不存在' } }
    },
    async acquire(input, owner = principalFromEnvironment()) {
      const request = validateRequest(input, { acquire: true })
      if (!owner || !text(owner.issuer) || !text(owner.subject)) throw Error('未认证的操作主体')
      const snapshot = await resources(request.targets)
      return transaction(() => {
        const previous = replay(owner, 'acquire', request)
        if (previous) return previous
        const set = resolveClaimTargetSet(snapshot, request.targets)
        if (!set.bindings.every((binding) => binding.overlap.state === 'proven'))
          return remember(owner, 'acquire', request, {
            status: 'unknown_overlap', bindings: set.bindings,
            message: '无法证明目标与物理设备的唯一重叠，未创建 claim',
          })
        const now = clock()
        db.prepare("UPDATE claims SET state='expired' WHERE state='active' AND expires_at<=?").run(now)
        const blockers = []
        for (const key of set.canonicalKeys) {
          const row = db.prepare("SELECT * FROM claims WHERE state='active' AND expires_at>? AND canonical_keys LIKE ?").all(now, '%' + JSON.stringify(key) + '%')
            .find((candidate) => JSON.parse(candidate.canonical_keys).includes(key))
          if (row) blockers.push({ canonicalKey: key, claim: publicRecord(row, now), overlap: 'proven' })
        }
        if (blockers.length)
          return remember(owner, 'acquire', request, { status: 'conflict', conflicts: blockers })
        const capability = randomBytes(32).toString('base64url')
        const claim = {
          claimId: 'claim-' + randomUUID(),
          targets: set.bindings,
          canonicalKeys: set.canonicalKeys,
          owner: { issuer: owner.issuer, subject: owner.subject },
          ownerLabels: request.ownerLabels,
          purpose: request.purpose,
          acquiredAt: new Date(now).toISOString(),
          renewedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + request.durationMs).toISOString(),
          state: 'active', generation: 1,
        }
        db.prepare(`INSERT INTO claims(claim_id,owner,owner_labels,purpose,bindings,canonical_keys,acquired_at,renewed_at,expires_at,generation,state,capability_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          claim.claimId, JSON.stringify(claim.owner), JSON.stringify(claim.ownerLabels), JSON.stringify(claim.purpose), JSON.stringify(claim.targets), JSON.stringify(claim.canonicalKeys),
          now, now, now + request.durationMs, 1, 'active', fingerprintCapability(capabilityKey, claim.claimId, capability),
        )
        return remember(owner, 'acquire', request, { status: 'acquired', claim, capability })
      })
    },
    async renew(input, owner = principalFromEnvironment()) {
      const request = validateRequest(input)
      if (!owner) throw Error('未认证的操作主体')
      return transaction(() => {
        const previous = replay(owner, 'renew', request)
        if (previous) return previous
        const row = db.prepare('SELECT * FROM claims WHERE claim_id=?').get(request.claimId)
        if (!row) return remember(owner, 'renew', request, { error: { code: 'not_found', message: 'claim 不存在' } })
        const currentOwner = JSON.parse(row.owner)
        if (currentOwner.issuer !== owner.issuer || currentOwner.subject !== owner.subject)
          return remember(owner, 'renew', request, { error: { code: 'not_owner', message: '当前主体不拥有此 claim' } })
        if (!safeEqual(row.capability_hash, fingerprintCapability(capabilityKey, request.claimId, request.capability)))
          return remember(owner, 'renew', request, { error: { code: 'invalid_capability', message: 'renew capability 无效' } })
        const now = clock()
        if (row.state === 'released') return remember(owner, 'renew', request, { error: { code: 'released', message: 'claim 已释放' } })
        if (row.state === 'expired' || row.expires_at <= now) {
          if (row.state === 'active') db.prepare("UPDATE claims SET state='expired' WHERE claim_id=? AND generation=?").run(row.claim_id, row.generation)
          return remember(owner, 'renew', request, { error: { code: 'expired', message: '过期的 claim 不能续期' } })
        }
        if (row.generation !== request.expectedGeneration)
          return remember(owner, 'renew', request, { error: { code: 'generation_conflict', message: 'claim generation 已改变' } })
        const changed = db.prepare("UPDATE claims SET renewed_at=?, expires_at=?, generation=generation+1 WHERE claim_id=? AND state='active' AND generation=? AND expires_at>?").run(now, now + request.durationMs, row.claim_id, request.expectedGeneration, now)
        if (changed.changes !== 1) return remember(owner, 'renew', request, { error: { code: 'generation_conflict', message: 'claim 已改变' } })
        const claim = publicRecord(db.prepare('SELECT * FROM claims WHERE claim_id=?').get(row.claim_id), now)
        return remember(owner, 'renew', request, { status: 'renewed', claim, capability: request.capability })
      })
    },
    async release(input, owner = principalFromEnvironment()) {
      const request = validateRequest(input)
      if (!owner) throw Error('未认证的操作主体')
      return transaction(() => {
        const previous = replay(owner, 'release', request)
        if (previous) return previous
        const row = db.prepare('SELECT * FROM claims WHERE claim_id=?').get(request.claimId)
        if (!row) return remember(owner, 'release', request, { error: { code: 'not_found', message: 'claim 不存在' } })
        const currentOwner = JSON.parse(row.owner)
        if (currentOwner.issuer !== owner.issuer || currentOwner.subject !== owner.subject)
          return remember(owner, 'release', request, { error: { code: 'not_owner', message: '当前主体不拥有此 claim' } })
        if (!safeEqual(row.capability_hash, fingerprintCapability(capabilityKey, request.claimId, request.capability)))
          return remember(owner, 'release', request, { error: { code: 'invalid_capability', message: 'release capability 无效' } })
        const now = clock()
        if (row.state === 'released') return remember(owner, 'release', request, { status: 'released', claim: publicRecord(row, now) })
        if (row.generation !== request.expectedGeneration)
          return remember(owner, 'release', request, { error: { code: 'generation_conflict', message: 'claim generation 已改变' } })
        if (row.state === 'expired' || row.expires_at <= now) {
          if (row.state === 'active') db.prepare("UPDATE claims SET state='expired' WHERE claim_id=? AND generation=?").run(row.claim_id, row.generation)
          return remember(owner, 'release', request, { error: { code: 'expired', message: 'claim 已过期；release 不会改变后续 claim' } })
        }
        db.prepare("UPDATE claims SET state='released' WHERE claim_id=? AND generation=? AND state='active'").run(row.claim_id, row.generation)
        return remember(owner, 'release', request, { status: 'released', claim: publicRecord(db.prepare('SELECT * FROM claims WHERE claim_id=?').get(row.claim_id), now) })
      })
    },
  }
}

export { MAX_DURATION_MS }
