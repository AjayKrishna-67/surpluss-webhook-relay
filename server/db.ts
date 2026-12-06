import { Pool, PoolClient } from 'pg'

export const pool = new Pool({ connectionString: process.env.DATABASE_URL })
export async function transaction<T>(client: PoolClient, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN')
  try {
    const result = await work()
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}
