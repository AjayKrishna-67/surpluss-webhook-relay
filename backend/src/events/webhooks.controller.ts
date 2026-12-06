import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { EventsService, IngestResult } from './events.service';

@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly events: EventsService) {}

  /**
   * 202 Accepted for new and duplicate deliveries alike: the sender only needs
   * to know we hold the event, and processing happens later in a worker. The
   * response is sent after the insert has committed, never before.
   */
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  receive(@Body() body: unknown): Promise<IngestResult> {
    return this.events.ingest(body);
  }
}
