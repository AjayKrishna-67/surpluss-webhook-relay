import { Controller, Get } from '@nestjs/common';
import { EventsService } from './events.service';

@Controller('health')
export class HealthController {
  constructor(private readonly events: EventsService) {}

  /** Healthy only if the database answers; used by the Compose healthcheck. */
  @Get()
  async check(): Promise<{ status: 'ok' }> {
    await this.events.ping();
    return { status: 'ok' };
  }
}
