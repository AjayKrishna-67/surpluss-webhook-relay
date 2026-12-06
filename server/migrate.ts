import { readFileSync } from 'node:fs'
import { pool } from './db'

pool.query(readFileSync('server/schema.sql', 'utf8'))
  .catch(error => { console.error(error); process.exitCode = 1 })
  .finally(() => pool.end())
