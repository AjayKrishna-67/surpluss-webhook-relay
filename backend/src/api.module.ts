import { Module } from '@nestjs/common';
import { ConfigModule } from './config/config.module';
import { DatabaseModule } from './database/database.module';
import { EventsModule } from './events/events.module';

/** The HTTP API: webhook ingestion plus the read/retry endpoints for the operations page. */
@Module({
  imports: [ConfigModule, DatabaseModule, EventsModule],
})
export class ApiModule {}
