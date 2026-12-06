import { BadRequestException, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { EVENT_STATUSES, EventStatus, EventView, QueueStats } from './event.types';
import { EventsService } from './events.service';

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

/** Read side and manual retry, used by the operations page. */
@Controller('events')
export class EventsController {
  constructor(private readonly events: EventsService) {}

  @Get()
  async list(
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('before') before?: string,
    @Query('limit') limit?: string,
  ): Promise<{ events: EventView[]; nextCursor: string | null }> {
    if (status !== undefined && !EVENT_STATUSES.includes(status as EventStatus)) {
      throw new BadRequestException(`status must be one of: ${EVENT_STATUSES.join(', ')}`);
    }
    if (before !== undefined && !/^\d{1,18}$/.test(before)) {
      throw new BadRequestException('before must be a cursor returned by a previous page');
    }
    const pageSize = limit === undefined ? DEFAULT_PAGE_SIZE : Number(limit);
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
      throw new BadRequestException(`limit must be a whole number between 1 and ${MAX_PAGE_SIZE}`);
    }

    const events = await this.events.list({
      status: status as EventStatus | undefined,
      search: search?.trim() || undefined,
      before,
      limit: pageSize,
    });
    const nextCursor = events.length === pageSize ? events[events.length - 1].id : null;
    return { events, nextCursor };
  }

  // Declared before ':eventId' so "stats" is not taken for an event id.
  @Get('stats')
  stats(): Promise<QueueStats> {
    return this.events.stats();
  }

  @Get(':eventId')
  get(@Param('eventId') eventId: string): Promise<EventView> {
    return this.events.get(eventId);
  }

  @Post(':eventId/retry')
  @HttpCode(HttpStatus.ACCEPTED)
  retry(@Param('eventId') eventId: string): Promise<{ eventId: string; status: 'pending' }> {
    return this.events.retry(eventId);
  }
}
