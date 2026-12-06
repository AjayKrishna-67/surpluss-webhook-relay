import assert from 'node:assert/strict'
import { pool } from '../server/db'
import { history, makeId, orders, submit, terminal, until } from './scenarios'

async function main() {
  const [scenario, suppliedId] = process.argv.slice(2)
  const id = suppliedId || makeId(scenario || 'event')
  if (scenario === 'burst') {
    const ids = Array.from({length:500}, () => makeId('burst'))
    await Promise.all(ids.map(key => submit(key)))
    const result = await until(async () => {
      const {rows:[row]} = await pool.query(`SELECT count(*)::int AS succeeded FROM webhook_events
        WHERE event_id=ANY($1::text[]) AND status='succeeded'`, [ids])
      return row.succeeded === ids.length ? row : undefined
    }, 180000)
    console.table(result)
    return
  }
  if (scenario === 'parallel') {
    const ids = [id, id + '-second']
    await Promise.all(ids.map(key => submit(key, 'slow:4')))
    await Promise.all(ids.map(terminal))
    const runs = (await Promise.all(ids.map(history))).flat()
    console.table(runs)
    assert.equal(new Set(runs.map(row => row.worker)).size, 2)
    assert.ok(Math.max(...runs.map(row => +row.started_at)) < Math.min(...runs.map(row => +row.finished_at)))
    return
  }
  if (scenario === 'crash') {
    await submit(id, 'slow:30')
    const owner = await until(async () => (await history(id)).find(row => row.result === 'running'))
    console.log('Run these commands on the host immediately:')
    console.log('docker compose kill -s SIGKILL ' + owner.worker)
    console.log('docker compose exec api npm run demo -- inspect ' + id)
    console.log('docker compose start ' + owner.worker)
    return
  }
  if (scenario === 'duplicate') {
    await Promise.all(Array.from({length:16}, () => submit(id)))
    await submit(id, 'always_fail', 'IGNORED')
  } else if (scenario === 'temporary') await submit(id, 'fail_then_succeed:2')
  else if (scenario === 'permanent') await submit(id, 'always_fail')
  else if (scenario !== 'inspect' || !suppliedId) throw new Error('Choose duplicate, temporary, permanent, parallel, crash, burst, or inspect EVENT_ID')
  console.table([await terminal(id)])
  console.table(await history(id))
  console.table(await orders(id))
}
main().catch(error => { console.error(error); process.exitCode = 1 }).finally(() => pool.end())
