'use server';

import { revalidatePath } from 'next/cache';
import { requestRetry } from '@/lib/api';

/**
 * Manual retry of a permanently failed event. A 409 means the event is no
 * longer failed (someone else already retried it), which is not worth an
 * error page: the refreshed list shows its current state either way.
 */
export async function retryEvent(formData: FormData): Promise<void> {
  const eventId = String(formData.get('eventId') ?? '');
  if (!eventId) return;
  const status = await requestRetry(eventId);
  if (status !== 202 && status !== 409 && status !== 404) {
    throw new Error(`Retry failed: the API answered ${status}`);
  }
  revalidatePath('/');
}
