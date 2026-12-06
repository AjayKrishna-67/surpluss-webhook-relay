import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { pool } from '../server/db'

export const api = process.env.TEST_API_URL || 'http://127.0.0.1:4000'
export const makeId = (label: string) => label + '-' + randomUUID()
export async function submit(id: string, mode?: string, orderId = 'ORD-' + id) {
  const response = await fetch(api + '/webhooks', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ eventId: id, type: 'order.created', data: { orderId, simulate: mode } }) })
  if (response.status !== 202) throw new Error('Webhook returned ' + response.status + ' ' + await response.text())
}
export async function until<T>(read: () => Promise<T | undefined>, timeout = 90000): Promise<T> {
  const end = Date.now() + timeout
  do {
    const result = await read()
    if (result !== undefined) return result
    await sleep(150)
  } while (Date.now() < end)
  throw new Error('Timed out waiting for scenario after ' + timeout + ' ms')
}
export async function terminal(id: string) {
  return until(async () => (await pool.query(`SELECT event_id,status,attempts,budget_used,last_error FROM webhook_events
    WHERE event_id=$1 AND status IN ('succeeded','failed')`, [id])).rows[0])
}
export async function history(id: string) {
  return (await pool.query('SELECT attempt,worker,result,started_at,finished_at FROM processing_attempts WHERE event_id=$1 ORDER BY attempt', [id])).rows
}
export async function orders(id: string) {
  return (await pool.query('SELECT order_id FROM processed_orders WHERE event_id=$1', [id])).rows
}
