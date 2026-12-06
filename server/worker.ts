import { setTimeout as sleep } from 'node:timers/promises'
import { hostname } from 'node:os'
import { PoolClient } from 'pg'
import { pool, transaction } from './db'

const worker = process.env.WORKER_ID || hostname()
const maxAttempts = Number(process.env.MAX_ATTEMPTS ?? 4)
if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new Error('MAX_ATTEMPTS must be a positive integer')

async function claim(client: PoolClient, id: string) {
  return transaction(client, async () => {
    const { rows: [event] } = await client.query(`SELECT * FROM webhook_events WHERE id=$1
      AND status IN ('pending','retry','processing') AND available_at<=now() FOR UPDATE`, [id])
    if (!event) return
    if (event.status === 'processing') {
      await client.query(`UPDATE processing_attempts SET result='interrupted', finished_at=now(),
        error='Worker disconnected' WHERE event_id=$1 AND attempt=$2 AND result='running'`,
        [event.event_id, event.attempts])
      if (event.budget_used >= maxAttempts) {
        await client.query("UPDATE webhook_events SET status='failed',last_error='Worker disconnected on final attempt' WHERE id=$1", [id])
        return
      }
    }
    const attempt = event.attempts + 1
    await client.query("UPDATE webhook_events SET status='processing',attempts=$2,budget_used=budget_used+1 WHERE id=$1", [id, attempt])
    await client.query('INSERT INTO processing_attempts(event_id,attempt,worker) VALUES($1,$2,$3)', [event.event_id, attempt, worker])
    return { eventId: String(event.event_id), orderId: String(event.payload.data.orderId),
      mode: String(event.payload.data.simulate ?? 'ok'), attempt, budgetUsed: Number(event.budget_used) + 1 }
  })
}

async function processEvent(client: PoolClient, id: string, signal: AbortSignal) {
  const event = await claim(client, id)
  if (!event) return
  const [mode, value] = event.mode.split(':')
  if (mode === 'slow') {
    // Chunk long waits to stay below the Node timer limit.
    let remaining = BigInt(value)
    while (remaining > 0n) {
      const chunk = remaining > 86400n ? 86400n : remaining
      await sleep(Number(chunk) * 1000, undefined, { signal })
      remaining -= chunk
    }
  }
  const failed = mode === 'always_fail' || (mode === 'fail_then_succeed' && BigInt(event.attempt) <= BigInt(value))
  const error = failed ? 'Simulated failure on attempt ' + event.attempt : null
  await transaction(client, async () => {
    if (failed) {
      const delay = Math.min(60, 2 ** (event.budgetUsed - 1))
      await client.query(`UPDATE webhook_events SET status=$2,last_error=$3,
        available_at=now()+($4::int * interval '1 second') WHERE id=$1`,
        [id, event.budgetUsed >= maxAttempts ? 'failed' : 'retry', error, delay])
    } else {
      await client.query('INSERT INTO processed_orders(order_id,event_id) VALUES($1,$2)', [event.orderId, event.eventId])
      await client.query("UPDATE webhook_events SET status='succeeded',last_error=NULL WHERE id=$1", [id])
    }
    await client.query(`UPDATE processing_attempts SET finished_at=now(),result=$3,error=$4
      WHERE event_id=$1 AND attempt=$2`, [event.eventId, event.attempt, failed ? 'failed' : 'succeeded', error])
  })
}

async function run() {
  let cursor = '0'
  for (;;) {
    const client = await pool.connect()
    const stop = new AbortController()
    const disconnected = () => stop.abort()
    client.on('error', disconnected)
    let worked = false
    let discard = false
    try {
      const { rows } = await client.query(`SELECT id FROM webhook_events WHERE id>$1 AND
        status IN ('pending','processing','retry') AND available_at<=now() ORDER BY id LIMIT 32`, [cursor])
      for (const row of rows) {
        cursor = row.id
        const lock = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS acquired', [row.id])
        if (!lock.rows[0].acquired) continue
        // On any exception destroy the session, releasing all session locks.
        await processEvent(client, row.id, stop.signal)
        await client.query('SELECT pg_advisory_unlock($1::bigint)', [row.id])
        worked = true
        break
      }
      if (!worked && rows.length < 32) cursor = '0'
    } catch (error) {
      discard = true
      console.error(worker, error)
    } finally {
      client.removeListener('error', disconnected)
      client.release(discard || stop.signal.aborted)
    }
    if (!worked) await sleep(200)
  }
}
pool.on('error', error => console.error(worker, error))
async function main() {
  for (;;) {
    try { await run() } catch (error) { console.error(worker, error); await sleep(1000) }
  }
}
void main()
