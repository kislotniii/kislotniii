// Only articles discovered after the initial channel snapshot can enter the queue.
export function discover(state, rows, now = new Date()) {
  const initial = !state.monitoringSince;
  const seen = new Set(state.seen);
  const fresh = [];
  for (const row of rows) {
    if (!/^https:\/\/dzen\.ru\/a\/[A-Za-z0-9_-]+$/.test(row.url) || seen.has(row.url)) continue;
    seen.add(row.url);
    if (!initial) fresh.push(row);
  }
  return {
    ...state,
    initialized: true,
    monitoringSince: state.monitoringSince || now.toISOString(),
    baselineUrl: initial ? state.items[0]?.url || '' : state.baselineUrl,
    seen: [...seen],
    // Dzen lists the newest articles first. Keep earlier work ahead of them.
    pending: [...(state.pending || []), ...fresh.reverse()],
  };
}

export function delivered(link, state, delivery) {
  return !link || state.baselineUrl === link || delivery.lastPublishedUrl === link ||
    Boolean(delivery.sent?.[link]);
}

export function predatesStart(item, state) {
  // Some Dzen timestamps contain only a publication date.
  return item.publishedAt.slice(0, 10) < state.monitoringSince.slice(0, 10);
}
