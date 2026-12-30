import type { GameMatchState } from '../../../shared/game';

// Two players sharing an IP must fit in the 30 requests/second sync bucket.
const MIN_INTERVAL_MS = 70;
const MAX_IN_FLIGHT = 2;
const REQUEST_TIMEOUT_MS = 1_500;

export function createGameRelay(onRtt: (ms: number) => void) {
  let seq = 0;
  let lastMeasured = 0;
  let nextSendAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let latest: { state: GameMatchState; relayId: string } | undefined;
  const requests = new Set<AbortController>();

  function flush() {
    if (!latest || timer !== undefined || requests.size >= MAX_IN_FLIGHT) return;
    const now = performance.now();
    if (now < nextSendAt) {
      timer = setTimeout(() => {
        timer = undefined;
        flush();
      }, Math.ceil(nextSendAt - now));
      return;
    }
    const { state, relayId } = latest;
    latest = undefined;
    nextSendAt = now + MIN_INTERVAL_MS;
    const id = ++seq;
    const request = new AbortController();
    requests.add(request);
    const timeout = setTimeout(() => request.abort(), REQUEST_TIMEOUT_MS);
    void fetch('/api/game/match/sync', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...state, seq: id, relayId }),
      signal: request.signal,
    }).then((response) => {
      if (response.ok && !request.signal.aborted && id > lastMeasured) {
        lastMeasured = id;
        onRtt(Math.round(performance.now() - now));
      }
    }).catch(() => { /* Later snapshots replace lost frames. */ }).finally(() => {
      clearTimeout(timeout);
      if (requests.delete(request)) flush();
    });
  }

  return {
    send(state: GameMatchState, relayId: string) {
      latest = { state, relayId };
      flush();
    },
    clear() {
      latest = undefined;
      clearTimeout(timer);
      timer = undefined;
      for (const request of requests) request.abort();
      requests.clear();
    },
  };
}
