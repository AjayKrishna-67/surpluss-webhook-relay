import { Global, Inject, Logger, Module, OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';
import { APP_CONFIG, AppConfig } from '../config/app-config';

/** Injection token for the shared node-postgres connection pool. */
export const PG_POOL = Symbol('PG_POOL');

/**
 * Server-side limits for every session this process opens. Every statement
 * the service runs is short, so these only ever fire when something is wrong:
 *  - statement_timeout: no statement may hang a worker or a request forever
 *    (for example behind a lock held by a session that will never finish);
 *  - idle_in_transaction_session_timeout: a session that opened a transaction
 *    and then went quiet (a frozen process) is ended and its locks released.
 *    The service's own writes are single statements and never leave a
 *    transaction open, so this is a guard, not part of normal operation.
 */
const SESSION_OPTIONS = '-c statement_timeout=10000 -c idle_in_transaction_session_timeout=10000';

@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): Pool => {
        const pool = new Pool({
          connectionString: config.databaseUrl,
          max: config.dbPoolMax,
          options: SESSION_OPTIONS,
          // Fail a request for a connection instead of queueing forever when the database is unreachable.
          connectionTimeoutMillis: 10_000,
          // Client-side backstop, just above statement_timeout. The server's
          // timeout cannot fire if the answer never arrives at all (a network
          // path that disappears without a reset), and TCP alone would retry
          // for minutes. Without this, one hung socket would block this
          // worker's heartbeats or its whole poll loop for that long.
          query_timeout: 12_000,
          // Lets the operating system notice an *idle* connection whose peer
          // silently disappeared, rather than handing it out from the pool.
          keepAlive: true,
          keepAliveInitialDelayMillis: 10_000,
        });
        // An idle connection can die (database restart, network blip). Without
        // a listener that error would crash the process; the pool simply
        // replaces the connection on next use.
        pool.on('error', (error) => new Logger('Database').warn(`Idle connection lost: ${error.message}`));
        return pool;
      },
    },
  ],
  exports: [PG_POOL],
})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /**
   * Runs after every module's beforeApplicationShutdown hook, so the worker
   * has already handed its events back by the time the pool closes.
   */
  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
