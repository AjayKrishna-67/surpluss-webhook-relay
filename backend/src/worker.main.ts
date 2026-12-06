import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';

/**
 * Worker process entrypoint. A standalone Nest application context: the same
 * modules and dependency injection as the API, without an HTTP server.
 * WorkerService starts its loop when the context has finished bootstrapping.
 *
 * Two ways for this process to end, both safe:
 *  - SIGTERM / SIGINT (docker compose stop, restart, a deploy): the shutdown
 *    hooks run, the worker interrupts what it is doing and hands those events
 *    straight back to the queue.
 *  - SIGKILL or a crash (docker kill): nothing runs at all. The leases this
 *    worker held stop being renewed, expire, and the other workers' sweeps
 *    put the events back in the queue.
 */
async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
}

bootstrap().catch((error) => {
  console.error(error);
  process.exit(1);
});
