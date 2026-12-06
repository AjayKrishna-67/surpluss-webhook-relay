import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config/app-config';
import { EventListFilter, EventView, QueueStats } from './event.types';
import { EventsRepository } from './events.repository';
import { validateWebhook } from './webhook-payload';

export interface IngestResult {
  eventId: string;
  /** True when this eventId had already been stored and this delivery was ignored. */
  duplicate: boolean;
}

// PostgreSQL rejects a few things that are legal JSON: an escaped NUL inside a
// string (22P05), a lone UTF-16 surrogate such as "\ud800" (22P02), invalid
// byte sequences (22021), or a document beyond jsonb's size limits (54000).
// That is the sender's payload being unstorable, not a server fault.
const UNSTORABLE_PAYLOAD_CODES = new Set(['22P05', '22P02', '22021', '54000']);

@Injectable()
export class EventsService {
  private readonly logger = new Logger(EventsService.name);

  constructor(
    private readonly events: EventsRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Accepts a webhook delivery. Resolves only after the event is durably
   * stored (or was already), which is what lets the controller answer 202.
   */
  async ingest(body: unknown): Promise<IngestResult> {
    const validation = validateWebhook(body);

    if (!validation.ok) {
      // An event is identified by its eventId alone, and a re-delivery's
      // payload is ignored anyway. So a malformed re-delivery of an event we
      // already hold is still just a duplicate, not an error. This is a read
      // followed by a decision: it holds once the first delivery has been
      // acknowledged, not for a malformed copy racing the very first one.
      if (validation.eventId !== null && (await this.events.exists(validation.eventId))) {
        this.logger.warn(`Ignored malformed re-delivery of ${validation.eventId}: ${validation.errors.join('; ')}`);
        return { eventId: validation.eventId, duplicate: true };
      }
      throw new BadRequestException({ message: 'Invalid webhook', errors: validation.errors });
    }

    const { webhook } = validation;
    let stored: boolean;
    try {
      stored = await this.events.insertIfNew(webhook);
    } catch (error) {
      if (UNSTORABLE_PAYLOAD_CODES.has((error as { code?: string }).code ?? '')) {
        throw new BadRequestException({ message: 'Invalid webhook', errors: ['payload cannot be stored'] });
      }
      throw error;
    }

    if (!stored && !(await this.events.storedPayloadEquals(webhook.eventId, webhook.payload))) {
      // Kept the first payload, as specified, but a sender reusing an id for
      // different content is worth an operator's attention.
      this.logger.warn(`${webhook.eventId} was re-delivered with a different payload; kept the first one`);
    }
    return { eventId: webhook.eventId, duplicate: !stored };
  }

  list(filter: EventListFilter): Promise<EventView[]> {
    return this.events.list(filter);
  }

  async get(eventId: string): Promise<EventView> {
    const event = await this.events.findOne(eventId);
    if (!event) throw new NotFoundException(`No event with id ${eventId}`);
    return event;
  }

  async stats(): Promise<QueueStats> {
    const [byStatus, processedOrders] = await Promise.all([
      this.events.countByStatus(),
      this.events.countProcessedOrders(),
    ]);
    const total = byStatus.pending + byStatus.processing + byStatus.succeeded + byStatus.failed;
    return { events: { ...byStatus, total }, processedOrders, maxAttempts: this.config.maxAttempts };
  }

  async retry(eventId: string): Promise<{ eventId: string; status: 'pending' }> {
    const outcome = await this.events.retryFailed(eventId);
    if (outcome === 'not_found') throw new NotFoundException(`No event with id ${eventId}`);
    if (outcome === 'not_failed') {
      throw new ConflictException('Only a permanently failed event can be retried manually');
    }
    this.logger.log(`Manual retry requested for ${eventId}`);
    return { eventId, status: 'pending' };
  }

  ping(): Promise<void> {
    return this.events.ping();
  }
}
