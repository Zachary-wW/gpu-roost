import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resourceLedger } from '../src/dashboard.mjs'
import { parseResourceSnapshot } from '../src/resource-contract.mjs'

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/resource-contract.json', import.meta.url), 'utf8'),
)
const snapshot = parseResourceSnapshot(fixture)
const claims = {
  snapshotAt: snapshot.generatedAt,
  authority: 'local',
  claims: [],
  checkedConflicts: 'canonical claims in this local authority only',
}

test('resource ledger returns the contract snapshot and claims-list output together', async () => {
  let receivedRows
  const result = await resourceLedger({
    rows: ['host-row'],
    claims,
    collect: async (rows) => {
      receivedRows = rows
      return snapshot
    },
  })
  assert.deepEqual(receivedRows, ['host-row'])
  assert.deepEqual(result, { snapshot, claims })
})

test('a claim-authority failure stays separate from successful resource observations', async () => {
  const result = await resourceLedger({
    rows: [],
    claims: Promise.reject(new Error('claim database unavailable')),
    collect: async () => snapshot,
  })
  assert.equal(result.snapshot, snapshot)
  assert.equal(result.claims, undefined)
  assert.equal(result.claimsError, 'claim database unavailable')
})

test('a failed resource snapshot fails the ledger read instead of returning an empty inventory', async () => {
  await assert.rejects(
    resourceLedger({
      rows: [],
      claims,
      collect: async () => {
        throw new Error('collector failed')
      },
    }),
    /collector failed/,
  )
})
