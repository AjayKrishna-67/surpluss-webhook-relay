import { Module } from '@nestjs/common';
import { ConfigModule } from './config/config.module';
import { DatabaseModule } from './database/database.module';
import { OrderProcessor } from './worker/order-processor';
import { QueueRepository } from './worker/queue.repository';
import { WorkerService } from './worker/worker.service';

/** A background worker: no HTTP server, just the queue loop. */
@Module({
  imports: [ConfigModule, DatabaseModule],
  providers: [QueueRepository, OrderProcessor, WorkerService],
})
export class WorkerModule {}
