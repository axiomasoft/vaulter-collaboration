import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import * as Y from 'yjs'
import {
  cloneFromCheckpoint,
  createSharedCheckpoint,
  previewBranchRecovery,
  validateRecoveryEnvelopes,
} from '../src/branch-recovery.js'

const vectorsPath = '/home/vostrikov/projects/packages/vaulter/plan/office-next/examples/contracts/MG05.json'
const vectors = JSON.parse(fs.readFileSync(vectorsPath, 'utf8'))

test('MG05.json scenarios 01-13 match expected decisions, reasons, blocks, and immutability', () => {
  for (const scenario of vectors.slice(0, 13)) {
    const before = JSON.stringify(scenario)
    const actual = previewBranchRecovery(scenario)
    assert.equal(actual.decision, scenario.expected.decision, `${scenario.id}: decision`)
    assert.equal(actual.reason, scenario.expected.reason, `${scenario.id}: reason`)
    assert.equal(actual.appends, scenario.expected.appends, `${scenario.id}: appends`)
    assert.equal(actual.snapshotWrites, scenario.expected.snapshotWrites, `${scenario.id}: snapshotWrites`)
    assert.deepEqual(actual.losses, scenario.expected.losses, `${scenario.id}: losses`)
    assert.equal(actual.conflicts.length, scenario.expected.conflicts.length, `${scenario.id}: conflicts count`)
    if (scenario.expected.candidate) {
      assert.equal(actual.candidate?.route, scenario.expected.candidate.route, `${scenario.id}: route`)
      assert.deepEqual(actual.candidate?.blocks, scenario.expected.candidate.blocks, `${scenario.id}: blocks`)
      assert.deepEqual(
        actual.candidate?.remainingUpdateIds,
        scenario.expected.candidate.remainingUpdateIds,
        `${scenario.id}: remainingUpdateIds`,
      )
    } else {
      assert.equal(actual.candidate, undefined, `${scenario.id}: candidate must be absent`)
    }
    assert.equal(JSON.stringify(scenario), before, `${scenario.id}: inputs must remain immutable`)
  }
})

test('shared binary checkpoint delete-only keeps state vector equal and yields БВ on merge', () => {
  const checkpoint = createSharedCheckpoint({ a: 'АБ', b: 'Срок' }, 2147483651)
  const local = cloneFromCheckpoint(checkpoint, 2147483651)
  const remote = cloneFromCheckpoint(checkpoint, 2147483652)
  const baseVector = Y.encodeStateVector(local)

  local.getMap('blocks').get('a').delete(0, 1)
  const deleteDelta = Y.encodeStateAsUpdate(local, baseVector)
  assert.deepEqual(Y.encodeStateVector(local), baseVector, 'delete-only must not advance state vector')

  remote.getMap('blocks').get('a').insert(2, 'В')
  Y.applyUpdate(remote, deleteDelta)
  Y.applyUpdate(remote, deleteDelta)
  assert.equal(remote.getMap('blocks').get('a').toString(), 'БВ')

  local.destroy()
  remote.destroy()
})

test('validateRecoveryEnvelopes enforces baseSeq, non-empty, and budget checks', () => {
  assert.deepEqual(validateRecoveryEnvelopes({ envelopes: [], baseSeq: 22, headSeq: 22 }), {
    ok: false,
    reason: 'empty_envelopes',
  })
  assert.deepEqual(
    validateRecoveryEnvelopes({
      envelopes: [{ update_id: 'u1', payload: Buffer.from('abc').toString('base64') }],
      baseSeq: 22,
      headSeq: 23,
    }),
    { ok: false, reason: 'base_moved' },
  )
  assert.deepEqual(
    validateRecoveryEnvelopes({
      envelopes: [{ update_id: 'u1', payload: Buffer.from('abc').toString('base64') }],
      baseSeq: 22,
      headSeq: 22,
    }),
    { ok: true, totalBytes: 3 },
  )
})
