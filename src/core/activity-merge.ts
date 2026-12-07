import type { ActivityData, ActivityEvent } from "./types";

export function mergeActivityData(local?: ActivityData | null, remote?: ActivityData | null): ActivityData {
  const byKey = new Map<string, ActivityEvent>();
  for (const event of [...(local?.events ?? []), ...(remote?.events ?? [])]) {
    const key = JSON.stringify([event.date, event.type, event.id || event.title || ""]);
    const current = byKey.get(key);
    if (!current) {
      byKey.set(key, { ...event, ...(event.ids ? { ids: [...new Set(event.ids)].sort() } : {}) });
      continue;
    }
    const incomingWins = event.at > current.at ||
      (event.at === current.at && JSON.stringify({ ...event, ids: undefined }) > JSON.stringify({ ...current, ids: undefined }));
    const ids = [...new Set([...(current.ids ?? []), ...(event.ids ?? [])])].sort();
    const winner = incomingWins ? event : current;
    byKey.set(key, { ...winner, ...(current.ids || event.ids ? { ids } : {}) });
  }
  return {
    since: [local?.since, remote?.since].filter(Boolean).sort()[0] ?? "",
    events: [...byKey.entries()].sort(([keyA, a], [keyB, b]) =>
      a.date.localeCompare(b.date) || a.at.localeCompare(b.at) || keyA.localeCompare(keyB)).map(([, event]) => event),
  };
}
