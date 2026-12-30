import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createGameRelay } from '../web/views/game/gameRelay';
import type { GameMatchState } from '../shared/game';

const frame: GameMatchState = {
  matchId: 'm', round: 1, x: 0, y: 0, vx: 0, vy: 0, facing: 1, dead: false, respawnDelay: 0,
  inputs: { left: false, right: true, jump: false, down: false },
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('sends fresh positions despite a slow first response and ignores outdated RTT samples', async () => {
  const rtt = vi.fn();
  const relay = createGameRelay(rtt);
  const sent: { x: number; seq: number; relayId: string }[] = [];
  const replies: (() => void)[] = [];
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise(resolve => {
    sent.push(JSON.parse(String(init.body)));
    replies.push(() => resolve({ ok: true }));
  }));
  relay.send(frame, 'page');
  for (let i = 1; i <= 20; i++) {
    relay.send({ ...frame, x: i }, 'page');
    await vi.advanceTimersByTimeAsync(10);
  }
  expect(sent.map(p => p.x)).toEqual([0, 7]);
  replies[1]!();
  await vi.advanceTimersByTimeAsync(0);
  expect(sent.map(p => p.x)).toEqual([0, 7, 20]);
  expect(sent.map(p => p.seq)).toEqual([1, 2, 3]);
  expect(sent[2]?.relayId).toBe('page');
  expect(rtt).toHaveBeenCalledWith(130);
  replies[0]!();
  await vi.advanceTimersByTimeAsync(0);
  expect(rtt).toHaveBeenCalledOnce();
  relay.clear();
});

it('aborts stuck requests and drops pending snapshots on round or transport changes', async () => {
  const relay = createGameRelay(vi.fn());
  const signals: AbortSignal[] = [];
  vi.stubGlobal('fetch', (_url: string, { signal }: { signal: AbortSignal }) => new Promise((_, reject) => {
    signals.push(signal);
    signal.addEventListener('abort', () => reject(new Error('cancelled')));
  }));
  relay.send(frame, 'page');
  await vi.advanceTimersByTimeAsync(70);
  relay.send(frame, 'page');
  relay.send(frame, 'page');
  await vi.advanceTimersByTimeAsync(1_430);
  expect(signals.map(s => s.aborted)).toEqual([true, false, false]);
  relay.send(frame, 'page');
  relay.clear();
  await vi.runAllTimersAsync();
  expect(signals.map(s => s.aborted)).toEqual([true, true, true]);
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps two active players within 30 requests in any sliding second, including input bursts', async () => {
  const times: number[] = [];
  vi.stubGlobal('fetch', async () => {
    times.push(performance.now());
    return { ok: true };
  });
  const players = [createGameRelay(vi.fn()), createGameRelay(vi.fn())];
  for (let i = 0; i < 160; i++) {
    for (const player of players) {
      player.send(frame, 'page');
      player.send(frame, 'page');
    }
    await vi.advanceTimersByTimeAsync(16);
  }
  expect(times.length).toBeGreaterThan(70);
  for (const start of times) {
    expect(times.filter(t => t >= start && t < start + 1000).length).toBeLessThanOrEqual(30);
  }
  for (const player of players) player.clear();
});
