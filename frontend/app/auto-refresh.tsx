'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

/**
 * Re-runs the server component on an interval so the page follows the queue
 * live. router.refresh() re-fetches on the server and patches the result in,
 * so open "history" sections and the scroll position are kept.
 */
export function AutoRefresh({ intervalMs }: { intervalMs: number }) {
  const router = useRouter();
  const [enabled, setEnabled] = useState(true);

  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => router.refresh(), intervalMs);
    return () => clearInterval(timer);
  }, [enabled, intervalMs, router]);

  return (
    <label className="auto-refresh">
      <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
      Auto-refresh every {intervalMs / 1000}s
    </label>
  );
}
