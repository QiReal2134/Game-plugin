import { expect, it, vi } from 'vitest';
import { getVersusLevelSpec } from '../shared/game';
import { computeEloUpdate, GameMatchmaker, type OnMatchFinishFn } from '../server/services/game-matchmaker';

const a = { userId: 'a', name: 'A', avatarUrl: null, rating: 1000 };
const b = { ...a, userId: 'b', name: 'B' };
const finish: OnMatchFinishFn = async (_match, slot) => computeEloUpdate(1000, 1000, slot);

it('pairs a queued player who reconnects while another player is waiting', () => {
  const mm = new GameMatchmaker();
  const close = mm.registerStream('a', () => {}, finish);
  const opponent = vi.fn();
  mm.registerStream('b', opponent, finish);
  expect(mm.enqueue(a).status).toBe('queued');
  close();
  expect(mm.enqueue(b).status).toBe('queued');
  const reconnected = vi.fn();
  mm.registerStream('a', reconnected, finish);
  expect(mm.getLobbyCounts()).toMatchObject({ queuedCount: 0, activeMatches: 1 });
  expect(reconnected).toHaveBeenCalledExactlyOnceWith('match_found', expect.objectContaining({ p1: a, p2: b }));
  expect(opponent).toHaveBeenLastCalledWith('match_found', expect.objectContaining({ p1: a, p2: b }));
});

it('retires an expired room on heartbeat and notifies its host only once', () => {
  let now = 0;
  const mm = new GameMatchmaker([], { now: () => now });
  const send = vi.fn();
  mm.registerStream('a', send, finish);
  const room = mm.createRoom(a);
  send.mockClear();
  now = 600_000;
  mm.renewQueue('a');
  mm.renewQueue('a');
  expect(send).toHaveBeenCalledExactlyOnceWith('room_expired', room);
  expect(mm.getLobbyCounts().waitingRooms).toBe(0);
});

it('asks only the opponent tab receiving gameplay packets to verify a win', async () => {
  const mm = new GameMatchmaker([], { minRoundDurationMs: 0 });
  const stale = vi.fn(), latest = vi.fn();
  mm.registerStream('a', () => {}, finish);
  mm.registerStream('b', stale, finish);
  mm.registerStream('b', latest, finish);
  mm.enqueue(a);
  const match = mm.enqueue(b).match!;
  const door = getVersusLevelSpec(match.levelIdx).doors[0]!;
  await mm.claimRoundWin('a', match.matchId, 1, finish, { x: door.cx - 5, y: door.cy - 6 });
  expect(stale).not.toHaveBeenCalledWith('round_verify', expect.anything());
  expect(latest).toHaveBeenLastCalledWith('round_verify', expect.objectContaining({ matchId: match.matchId }));
});

it('clears queued, cancelled and expired states on all open tabs', () => {
  let now = 0;
  const mm = new GameMatchmaker([], { now: () => now });
  const send = vi.fn();
  mm.registerStream('a', send, finish);
  mm.enqueue(a);
  now += 60_000;
  mm.getLobbyCounts();
  expect(send).toHaveBeenLastCalledWith('queue_status', { state: 'idle', queuedCount: 0 });
  mm.createRoom(a);
  const other = vi.fn();
  mm.registerStream('a', other, finish);
  mm.cancelWaiting('a');
  expect(other).toHaveBeenLastCalledWith('queue_status', { state: 'idle', queuedCount: 0 });
  mm.registerStream('b', () => {}, finish);
  mm.enqueue(a);
  const { matchId } = mm.enqueue(b).match!;
  now += 901_000;
  expect(mm.getLobbyCounts().activeMatches).toBe(0);
  for (const tab of [send, other]) {
    expect(tab).toHaveBeenLastCalledWith('match_expired', { matchId });
  }
});
