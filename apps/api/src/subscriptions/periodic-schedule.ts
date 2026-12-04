const DAY = 86_400_000;

/**
 * Latest scheduled period, not the time at which recovery happens.
 * Confirmation exactly at midnight is after that run for daily scheduling.
 */
export function latestDuePeriod(
  confirmedAt: Date, frequency: 'daily' | 'weekly', now: Date,
): Date | null {
  const confirmed = confirmedAt.getTime();
  const current = now.getTime();
  if (!Number.isFinite(confirmed) || !Number.isFinite(current)) return null;
  const run = Math.floor(current / DAY) * DAY;
  const first = frequency === 'daily'
    ? (Math.floor(confirmed / DAY) + 1) * DAY
    : Math.ceil((confirmed + 7 * DAY) / DAY) * DAY;
  if (run < first) return null;
  const interval = frequency === 'daily' ? DAY : 7 * DAY;
  return new Date(first + Math.floor((run - first) / interval) * interval);
}
