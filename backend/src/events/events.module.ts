import { Module } from '@nestjs/common';
import { EventsController } from './events.controller';
import { EventsRepository } from './events.repository';
import { EventsService } from './events.service';
import { HealthController } from './health.controller';
import { WebhooksController } from './webhooks.controller';

@Module({
  controllers: [WebhooksController, EventsController, HealthController],
  providers: [EventsRepository, EventsService],
})
export class EventsModule {}
