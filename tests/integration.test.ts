import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { pool } from '../server/db'
import { api, history, makeId, orders, submit, terminal } from '../scripts/scenarios'

after(() => pool.end())

test('concurrent duplicate deliveries produce one order and preserve the first payload', async () => {
  const id = makeId('duplicates')
  await Promise.all(Array.from({ length: 24 }, () => submit(id)))
  await submit(id, 'always_fail', 'REPLACEMENT')
  assert.equal((await terminal(id)).status, 'succeeded')
  assert.deepEqual(await orders(id), [{ order_id: 'ORD-' + id }])
  assert.equal((await history(id)).length, 1)
  const { rows } = await pool.query('SELECT payload FROM webhook_events WHERE event_id=$1', [id])
  assert.equal(rows[0].payload.data.orderId, 'ORD-' + id)
})

test('temporary failures advance the attempt number and commit one business row', async () => {
  const id = makeId('temporary')
  await submit(id, 'fail_then_succeed:2')
  assert.equal((await terminal(id)).status, 'succeeded')
  assert.deepEqual((await history(id)).map(row => row.result), ['failed','failed','succeeded'])
  assert.equal((await orders(id)).length, 1)
})

test('manual retry refreshes the budget and preserves lifetime attempt numbers', async () => {
  const id = makeId('manual')
  const cap = Number(process.env.MAX_ATTEMPTS || 4)
  await submit(id, 'fail_then_succeed:' + cap)
  assert.equal((await terminal(id)).status, 'failed')
  assert.equal((await orders(id)).length, 0)
  const retry = await fetch(api + '/events/' + id + '/retry', { method: 'POST' })
  assert.equal(retry.status, 202)
  const result = await terminal(id)
  assert.equal(result.status, 'succeeded')
  assert.equal(result.attempts, cap + 1)
  assert.equal(result.budget_used, 1)
  assert.equal((await orders(id)).length, 1)
})
