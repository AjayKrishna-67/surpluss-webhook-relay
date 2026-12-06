import Link from 'next/link'
import { redirect } from 'next/navigation'

export const dynamic = 'force-dynamic'
const api = process.env.API_URL || 'http://localhost:4000'
type EventRow = { id: string; event_id: string; status: string; attempts: number; last_error: string | null }
type Attempt = { attempt: number; worker: string; started_at: string; finished_at: string | null; result: string; error: string | null }

async function read<T>(path: string): Promise<T> {
  const response = await fetch(api + path, { cache: 'no-store' })
  if (!response.ok) throw new Error('Could not load webhook records')
  return response.json()
}

async function retry(form: FormData) {
  'use server'
  const id = String(form.get('id'))
  const result = await fetch(api + '/events/' + encodeURIComponent(id) + '/retry', { method: 'POST' })
  if (!result.ok && result.status !== 409) throw new Error('Retry failed')
  redirect('/?event=' + encodeURIComponent(id))
}

export default async function Page({ searchParams }: { searchParams: Promise<{ before?: string; event?: string }> }) {
  const query = await searchParams
  const rows = await read<EventRow[]>('/events' + (query.before ? '?before=' + encodeURIComponent(query.before) : ''))
  const history = query.event ? await read<Attempt[]>('/events/' + encodeURIComponent(query.event) + '/attempts') : []
  return <>
    <header><h1>Webhook operations</h1><a href="/">Latest events</a></header>
    <section><h2>Received events</h2>
      {rows.length === 0 ? <p>No events on this page.</p> : <div className="scroll"><table><thead><tr>
        <th>Event</th><th>State</th><th>Attempts</th><th>Last error</th><th>Action</th>
      </tr></thead><tbody>{rows.map(row => <tr key={row.id}>
        <td><Link href={{pathname:'/',query:{...query,event:row.event_id}}}>{row.event_id}</Link></td>
        <td>{row.status}</td><td>{row.attempts}</td><td>{row.last_error || '—'}</td>
        <td>{row.status === 'failed' && <form action={retry}><input type="hidden" name="id" value={row.event_id}/><button>Retry</button></form>}</td>
      </tr>)}</tbody></table></div>}
      {rows.length === 50 && <Link href={{pathname:'/',query:{before:rows[49].id}}}>Older events →</Link>}
    </section>
    {query.event && <section><h2>Attempts for {query.event}</h2>{history.length === 0 ? <p>Waiting for first attempt.</p> :
      <ol>{history.map(a => <li key={a.attempt}><strong>Attempt {a.attempt} · {a.result}</strong> · {a.worker}
        <div>{a.started_at} → {a.finished_at || 'In progress'}</div>{a.error && <div>{a.error}</div>}</li>)}</ol>}</section>}
  </>
}
