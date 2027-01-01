import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import {
  GAME_KEY_LEVEL_FIDS,
  getVersusLevelSpec,
} from '../shared/game';
import { GameMatchmaker, computeEloUpdate, type OnMatchFinishFn } from '../server/services/game-matchmaker';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { gameLevelDevilStats, users } from '@server/db/schema';
import { hashPassword } from '@server/services/password';
import { MemoryKvStore } from '@server/services/cache-kv';
import { MemoryStorageService } from '@server/services/storage-r2';
import { saveSiteConfig } from '@server/db/queries/config';

const ORIGIN = 'https://wall.school.test';
const SETUP_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';

interface Envelope<T = Record<string, unknown>> {
  success: boolean;
  data?: T;
  error?: { code: string; message: string };
}

function extractSessionCookie(res: Response): string {
  const match = /cardien_session=([^;]+)/.exec(res.headers.get('set-cookie') || '');
  if (!match) throw new Error('Missing session cookie');
  return `cardien_session=${match[1]}`;
}

async function createHarness() {
  const dbHandle: PgliteDbHandle = await createPgliteDb({ applySchema: true });
  let clockMs = Date.now();
  const kv = new MemoryKvStore({ now: () => clockMs });
  await saveSiteConfig(dbHandle.db, { plugins: { game: true } }, true, kv);
  const app = createApp({
    db: dbHandle.db,
    kv,
    storage: new MemoryStorageService(),
    smsSender: { send: async () => ({}) },
    now: () => clockMs,
    env: {
      NODE_ENV: 'production',
      SETUP_TOKEN,
      SITE_ORIGIN: ORIGIN,
      IP_RATE_LIMIT: 500,
    },
  });

  async function req(
    path: string,
    opts: { method?: string; body?: unknown; cookie?: string; ip?: string } = {}
  ): Promise<Response> {
    const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
    const headers: Record<string, string> = { 'EO-Connecting-IP': opts.ip ?? '203.0.113.42' };
    if (method !== 'GET') {
      headers.Origin = ORIGIN;
      headers['Sec-Fetch-Site'] = 'same-origin';
      headers['Content-Type'] = 'application/json';
    }
    if (opts.cookie) headers.Cookie = opts.cookie;
    return app.request(`${ORIGIN}${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  }

  async function createAndLoginUser(id: string, username: string, name: string): Promise<string> {
    const passwordHash = await hashPassword('Pass1234!');
    await dbHandle.db.insert(users).values({
      id,
      username,
      name,
      passwordHash,
      role: 'user',
    });
    const res = await req('/api/auth/login', {
      body: { account: username, password: 'Pass1234!' },
    });
    expect(res.status).toBe(200);
    return extractSessionCookie(res);
  }

  const streams: Response[] = [];
  async function connect(...cookies: string[]) {
    for (const cookie of cookies) {
      const res = await req('/api/game/match/stream', { cookie });
      expect(res.status).toBe(200);
      streams.push(res);
    }
  }

  return {
    connect,
    dbHandle,
    req,
    createAndLoginUser,
    advanceMs: (ms: number) => {
      clockMs += ms;
    },
    async close() {
      await Promise.all(streams.map(res => res.body?.cancel()));
      await dbHandle.close();
    },
  };
}

describe('Game (Level Devil) leaderboard & online 2P matchmaking APIs', () => {
  let h: Awaited<ReturnType<typeof createHarness>>;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  it('syncs campaign progress monotonically and ranks campaign leaderboard accurately', async () => {
    const cookieA = await h.createAndLoginUser('u_game_a', 'gamer_a', '玩家A');
    const cookieB = await h.createAndLoginUser('u_game_b', 'gamer_b', '玩家B');

    const syncA1 = await h.req('/api/game/progress', {
      cookie: cookieA,
      body: { completed: [0, 1, 2], keys: ['1-1-4'], totalDeaths: 12, playSeconds: 180 },
    });
    expect(syncA1.status).toBe(200);

    // Syncing a subset merges monotonically without losing earlier levels
    const syncA2 = await h.req('/api/game/progress', {
      cookie: cookieA,
      body: { completed: [3], keys: [], totalDeaths: 15, playSeconds: 210 },
    });
    const syncA2Body = (await syncA2.json()) as Envelope<{ completed: number[]; keys: string[] }>;
    expect(syncA2Body.success).toBe(true);
    expect(syncA2Body.data?.completed).toEqual([0, 1, 2, 3]);
    expect(syncA2Body.data?.keys).toEqual(['1-1-4']);

    // Player B finishes 4 levels too, with 1 key, but fewer deaths -> ranks #1
    const syncB = await h.req('/api/game/progress', {
      cookie: cookieB,
      body: { completed: [0, 1, 2, 3], keys: ['1-1-4'], totalDeaths: 5, playSeconds: 190 },
    });
    expect(syncB.status).toBe(200);

    const boardRes = await h.req('/api/game/leaderboard?mode=campaign&limit=10', { cookie: cookieA });
    expect(boardRes.status).toBe(200);
    const board = (await boardRes.json()) as Envelope<{
      items: Array<{ rank: number; userId: string; completedCount: number; totalDeaths: number }>;
      myStats: { rank: number | null; completedCount: number } | null;
    }>;
    expect(board.success).toBe(true);
    expect(board.data?.items.map((x) => x.userId)).toEqual(['u_game_b', 'u_game_a']);
    expect(board.data?.myStats?.rank).toBe(2);
    expect(board.data?.myStats?.completedCount).toBe(4);
  });

  it('merges cloud saves when three devices sync at once', async () => {
    const cookie = await h.createAndLoginUser('u_sync', 'sync_user', '同步用户');
    const sampleKeys = ['1-1-4', '1-4-5', '1-7-5'] as const;
    const results = await Promise.all([1, 2, 3].map((n, idx) => h.req('/api/game/progress', {
      cookie, body: { completed: [n], keys: [sampleKeys[idx]], totalDeaths: n, playSeconds: 10 - n },
    })));
    expect(results.map(res => res.status)).toEqual([200, 200, 200]);
    const progress = await h.req('/api/game/progress', { cookie });
    expect((await progress.json()).data).toMatchObject({
      completed: [1, 2, 3], keys: ['1-1-4', '1-4-5', '1-7-5'], totalDeaths: 3, playSeconds: 9,
    });
  });

  it('rejects unknown/excess key IDs and filters legacy invalid keys on merge (PLG-BE-3)', async () => {
    const cookie = await h.createAndLoginUser('u_keys', 'keys_user', '钥匙玩家');
    const badRes = await h.req('/api/game/progress', {
      cookie,
      body: { completed: [0], keys: ['fake-key-1'], totalDeaths: 0, playSeconds: 10 },
    });
    expect(badRes.status).toBe(400);

    const tooManyRes = await h.req('/api/game/progress', {
      cookie,
      body: {
        completed: [0],
        keys: [...GAME_KEY_LEVEL_FIDS, '1-1-4'],
        totalDeaths: 0,
        playSeconds: 10,
      },
    });
    expect(tooManyRes.status).toBe(400);

    // Seed dirty legacy keys directly into DB and confirm GET + POST merge strip them
    await h.dbHandle.db.insert(gameLevelDevilStats).values({
      userId: 'u_keys',
      completedLevelsJson: [0],
      completedCount: 1,
      collectedKeysJson: ['1-1-4', 'bogus-1', 'bogus-2', '9-9-9'],
      keysCount: 4,
    });
    const readRes = await h.req('/api/game/progress', { cookie });
    expect((await readRes.json()).data.keys).toEqual(['1-1-4']);

    const mergeRes = await h.req('/api/game/progress', {
      cookie,
      body: { completed: [1], keys: ['1-4-5'], totalDeaths: 1, playSeconds: 20 },
    });
    expect(mergeRes.status).toBe(200);
    expect((await mergeRes.json()).data).toMatchObject({
      keys: ['1-1-4', '1-4-5'],
      keysCount: 2,
    });

    // All 15 real keys are accepted and capped at 15
    const all15Res = await h.req('/api/game/progress', {
      cookie,
      body: { completed: [0, 1], keys: [...GAME_KEY_LEVEL_FIDS], totalDeaths: 1, playSeconds: 30 },
    });
    expect(all15Res.status).toBe(200);
    expect((await all15Res.json()).data.keysCount).toBe(15);
  });

  it('rolls back both ratings on a failed match record and permits a single retry', async () => {
    const host = await h.createAndLoginUser('u_tx1', 'tx_host', '房主');
    const guest = await h.createAndLoginUser('u_tx2', 'tx_guest', '访客');
    expect((await h.req('/api/game/match/queue', { cookie: host, body: {} })).status).toBe(409);
    await h.connect(host, guest);
    await h.req('/api/game/match/queue', { cookie: host, body: {} });
    const joined = await h.req('/api/game/match/queue', { cookie: guest, body: {} });
    const { matchId } = (await joined.json()).data.match;
    const leave = () => h.req('/api/game/match/leave', { cookie: host, body: { matchId } });
    const status = async (cookie: string) => (await (await h.req('/api/game/match/status', { cookie })).json()).data;
    expect((await h.req('/api/game/match/status')).status).toBe(401);
    expect(await status(host)).toEqual({ status: 'active', matchId });
    await h.dbHandle.client.exec('ALTER TABLE game_level_devil_matches ADD CONSTRAINT test_failure CHECK (false)');
    expect((await leave()).status).toBe(500);
    expect(await status(host)).toEqual({ status: 'active', matchId });
    await h.dbHandle.client.exec('ALTER TABLE game_level_devil_matches DROP CONSTRAINT test_failure');
    h.advanceMs(16_000);
    for (const cookie of [host, guest]) {
      const progress = await h.req('/api/game/progress', { cookie });
      expect((await progress.json()).data).toMatchObject({ versusWins: 0, versusLosses: 0, versusRating: 1000 });
    }
    expect((await (await leave()).json()).data).toMatchObject({
      forfeited: true, summary: { matchId, winnerSlot: 1, finishReason: 'forfeit' },
    });
    expect(await status(guest)).toEqual({ status: 'idle', matchId: null });
    expect((await (await leave()).json()).data.forfeited).toBe(false);
    const progress = await h.req('/api/game/progress', { cookie: guest });
    expect((await progress.json()).data.versusWins).toBe(1);
  });

  it('pairs players in quick matchmaking, relays state, settles 5-point match and updates ELO', async () => {
    const cookie1 = await h.createAndLoginUser('u_vs_1', 'vs_p1', '红方');
    const cookie2 = await h.createAndLoginUser('u_vs_2', 'vs_p2', '棕方');
    const cookie3 = await h.createAndLoginUser('u_vs_3', 'vs_p3', '旁观者');

    await h.connect(cookie1, cookie2);
    const q1 = await h.req('/api/game/match/queue', { cookie: cookie1, body: {} });
    const q1Body = (await q1.json()) as Envelope<{ status: string; queuedCount: number }>;
    expect(q1Body.data?.status).toBe('queued');
    expect(q1Body.data?.queuedCount).toBe(1);

    const q2 = await h.req('/api/game/match/queue', { cookie: cookie2, body: {} });
    const q2Body = (await q2.json()) as Envelope<{
      status: string;
      match?: { matchId: string; mode: string; mySlot: number; round: number; levelIdx: number };
    }>;
    expect(q2Body.data?.status).toBe('matched');
    expect(q2Body.data?.match?.mode).toBe('queue');
    const matchId = q2Body.data?.match?.matchId!;
    expect(matchId).toBeTruthy();
    expect(q2Body.data?.match?.mySlot).toBe(1);
    let currentLevelIdx = q2Body.data!.match!.levelIdx;

    // Member state sync succeeds; non-member state sync is rejected
    const syncMember = await h.req('/api/game/match/sync', {
      cookie: cookie1,
      body: {
        matchId,
        round: 1,
        x: 64,
        y: 120,
        vx: 40,
        vy: 0,
        facing: 1,
        dead: false,
        respawnDelay: 0,
        inputs: { left: false, right: true, jump: false, down: false },
      },
    });
    expect(((await syncMember.json()) as Envelope<{ ok: boolean }>).data?.ok).toBe(true);

    const syncOutsider = await h.req('/api/game/match/sync', {
      cookie: cookie3,
      body: {
        matchId,
        round: 1,
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        facing: 1,
        dead: false,
        respawnDelay: 0,
        inputs: { left: false, right: false, jump: false, down: false },
      },
    });
    expect(((await syncOutsider.json()) as Envelope<{ ok: boolean }>).data?.ok).toBe(false);

    // P1 wins 5 rounds (5:1) via verified goal-state relay
    for (let round = 1; round <= 6; round += 1) {
      const winnerCookie = round === 2 ? cookie2 : cookie1;
      const spec = getVersusLevelSpec(currentLevelIdx);
      const door = spec.doors[0]!;
      const goalX = door.cx - 5;
      const goalY = door.cy - 6;

      // Instant claim before minimum round duration is rejected
      const tooFastRes = await h.req('/api/game/match/round-win', {
        cookie: winnerCookie,
        body: { matchId, round, x: goalX, y: goalY },
      });
      expect(((await tooFastRes.json()) as Envelope<{ accepted: boolean }>).data?.accepted).toBe(false);

      h.advanceMs(Math.max(4000, spec.minDurationMs + 200));

      // Blind claim without reaching goal via relay or opponent confirmation is NOT accepted
      const blindRes = await h.req('/api/game/match/round-win', {
        cookie: winnerCookie,
        body: { matchId, round },
      });
      expect(((await blindRes.json()) as Envelope<{ accepted: boolean }>).data?.accepted).toBe(false);

      // Relay player reaching goal door, then claim round win
      const relayGoal = await h.req('/api/game/match/sync', {
        cookie: winnerCookie,
        body: {
          matchId,
          round,
          x: goalX,
          y: goalY,
          vx: 10,
          vy: 0,
          facing: 1,
          dead: false,
          respawnDelay: 0,
          inputs: { left: false, right: true, jump: false, down: false },
        },
      });
      expect(((await relayGoal.json()) as Envelope<{ ok: boolean }>).data?.ok).toBe(true);

      const winRes = await h.req('/api/game/match/round-win', {
        cookie: winnerCookie,
        body: { matchId, round, x: goalX, y: goalY },
      });
      const winBody = (await winRes.json()) as Envelope<{ accepted: boolean; finished?: boolean }>;
      expect(winBody.data?.accepted).toBe(true);
      expect(Boolean(winBody.data?.finished)).toBe(round === 6);

      if (round < 6) {
        // Read next levelIdx via reconnect stream snapshot or queue status
        const nextStream = await h.req('/api/game/match/stream', { cookie: cookie1 });
        const reader = nextStream.body!.getReader();
        const snap = new TextDecoder().decode((await reader.read()).value);
        const matchData = JSON.parse(snap.split('data: ')[1]!) as { levelIdx: number };
        currentLevelIdx = matchData.levelIdx;
        await reader.cancel();
      }
    }

    // Verify versus leaderboard & recent match history
    const vsBoardRes = await h.req('/api/game/leaderboard?mode=versus&limit=10');
    const vsBoard = (await vsBoardRes.json()) as Envelope<{
      items: Array<{ userId: string; versusWins: number; versusLosses: number; versusRating: number }>;
    }>;
    expect(vsBoard.data?.items[0]?.userId).toBe('u_vs_1');
    expect(vsBoard.data?.items[0]?.versusWins).toBe(1);
    expect(vsBoard.data?.items[0]?.versusRating).toBeGreaterThan(1000);
    expect(vsBoard.data?.items[1]?.userId).toBe('u_vs_2');
    expect(vsBoard.data?.items[1]?.versusLosses).toBe(1);
    expect(vsBoard.data?.items[1]?.versusRating).toBeLessThan(1000);

    const lobbyRes = await h.req('/api/game/lobby');
    const lobby = (await lobbyRes.json()) as Envelope<{
      recentMatches: Array<{ p1Score: number; p2Score: number; winnerUserId: string }>;
    }>;
    expect(lobby.data?.recentMatches.length).toBe(1);
    expect(lobby.data?.recentMatches[0]?.p1Score).toBe(5);
    expect(lobby.data?.recentMatches[0]?.p2Score).toBe(1);
    expect(lobby.data?.recentMatches[0]?.winnerUserId).toBe('u_vs_1');
  });

  it('supports friend room create, join, and unranked forfeit settlement while requiring SSE streams (PLG-BE-1 & PLG-BE-2)', async () => {
    const cookie1 = await h.createAndLoginUser('u_rm_1', 'room_host', '房主');
    const cookie2 = await h.createAndLoginUser('u_rm_2', 'room_guest', '挑战者');

    // Offline room create is rejected (PLG-BE-2)
    const offlineCreate = await h.req('/api/game/match/room', { cookie: cookie1, body: {} });
    expect(offlineCreate.status).toBe(409);

    // Host connects and creates room
    const hostStream = await h.req('/api/game/match/stream', { cookie: cookie1 });
    expect(hostStream.status).toBe(200);
    const createRes = await h.req('/api/game/match/room', { cookie: cookie1, body: {} });
    const created = (await createRes.json()) as Envelope<{ code: string }>;
    expect(created.success).toBe(true);
    const code = created.data?.code ?? '';
    expect(code).toMatch(/^[A-Z0-9]{6}$/);

    // Offline guest cannot join (PLG-BE-2)
    const offlineJoin = await h.req('/api/game/match/room/join', {
      cookie: cookie2,
      body: { code },
    });
    expect(offlineJoin.status).toBe(409);

    // Host disconnects while room is waiting -> online guest join evicts stale room with 409 (PLG-BE-2)
    await hostStream.body?.cancel();
    await h.connect(cookie2);
    const staleJoin = await h.req('/api/game/match/room/join', {
      cookie: cookie2,
      body: { code },
    });
    expect(staleJoin.status).toBe(409);
    expect((await (await h.req('/api/game/match/status', { cookie: cookie1 })).json()).data).toEqual({
      status: 'idle',
      matchId: null,
    });

    // Reconnect host, recreate room, join while both are online
    await h.connect(cookie1);
    const createRes2 = await h.req('/api/game/match/room', { cookie: cookie1, body: {} });
    const code2 = ((await createRes2.json()) as Envelope<{ code: string }>).data!.code;

    const joinRes = await h.req('/api/game/match/room/join', {
      cookie: cookie2,
      body: { code: code2 },
    });
    const joined = (await joinRes.json()) as Envelope<{ match: { matchId: string; mode: string } }>;
    expect(joined.success).toBe(true);
    expect(joined.data?.match.mode).toBe('room');
    const matchId = joined.data?.match.matchId;
    expect(matchId).toBeTruthy();

    // Host forfeits -> guest wins match history, but ranked Elo/wins/losses stay untouched (PLG-BE-1)
    h.advanceMs(20_000);
    const leaveRes = await h.req('/api/game/match/leave', {
      cookie: cookie1,
      body: { matchId },
    });
    const leaveBody = (await leaveRes.json()) as Envelope<{
      forfeited: boolean;
      summary: { mode: string; ranked: boolean; ratingDelta: { p1: number; p2: number } };
    }>;
    expect(leaveBody.data?.forfeited).toBe(true);
    expect(leaveBody.data?.summary).toMatchObject({
      mode: 'room',
      ranked: false,
      ratingDelta: { p1: 0, p2: 0 },
    });

    for (const cookie of [cookie1, cookie2]) {
      const prog = (await (await h.req('/api/game/progress', { cookie })).json()).data;
      expect(prog).toMatchObject({ versusWins: 0, versusLosses: 0, versusRating: 1000 });
    }

    const lobbyRes = await h.req('/api/game/lobby');
    const lobby = (await lobbyRes.json()) as Envelope<{
      recentMatches: Array<{ winnerUserId: string; finishReason: string }>;
    }>;
    expect(lobby.data?.recentMatches[0]?.winnerUserId).toBe('u_rm_2');
    expect(lobby.data?.recentMatches[0]?.finishReason).toBe('forfeit');
  });

  it('prevents instant-forfeit Elo farming in ranked queue and validates P2P dual-client round claims (PLG-BE-1)', async () => {
    const c1 = await h.createAndLoginUser('u_ac_1', 'ac_p1', '玩家一');
    const c2 = await h.createAndLoginUser('u_ac_2', 'ac_p2', '玩家二');

    const s1 = await h.req('/api/game/match/stream', { cookie: c1 });
    const s2 = await h.req('/api/game/match/stream', { cookie: c2 });
    const r1 = s1.body!.getReader();
    const r2 = s2.body!.getReader();
    const dec = new TextDecoder();
    const readEvt = async (reader: ReadableStreamDefaultReader<Uint8Array>) => dec.decode((await reader.read()).value);
    await readEvt(r1);
    await readEvt(r2);

    // 1. Instant ranked forfeit (< 15s, 0 rounds): winner gains 0 Elo / 0 wins; forfeiter is penalized
    await h.req('/api/game/match/queue', { cookie: c1, body: {} });
    const m1Res = await h.req('/api/game/match/queue', { cookie: c2, body: {} });
    const m1 = (await m1Res.json()).data.match as { matchId: string };
    await readEvt(r1);
    await readEvt(r2);

    h.advanceMs(2_000);
    const earlyLeave = await (await h.req('/api/game/match/leave', { cookie: c1, body: { matchId: m1.matchId } })).json();
    expect(earlyLeave.data.forfeited).toBe(true);
    expect(earlyLeave.data.summary.ranked).toBe(false);
    expect(earlyLeave.data.summary.ratingDelta.p2).toBe(0);
    expect(earlyLeave.data.summary.ratingDelta.p1).toBeLessThan(0);
    await readEvt(r1);
    await readEvt(r2);

    const p2Prog = (await (await h.req('/api/game/progress', { cookie: c2 })).json()).data;
    expect(p2Prog).toMatchObject({ versusWins: 0, versusRating: 1000 });
    const p1Prog = (await (await h.req('/api/game/progress', { cookie: c1 })).json()).data;
    expect(p1Prog.versusLosses).toBe(1);
    expect(p1Prog.versusRating).toBeLessThan(1000);

    // 2. P2P-style dual-client round verification: disputed claim rejected, confirmed claim accepted
    await h.req('/api/game/match/queue', { cookie: c1, body: {} });
    const m2Res = await h.req('/api/game/match/queue', { cookie: c2, body: {} });
    const m2 = (await m2Res.json()).data.match as { matchId: string; levelIdx: number };
    await readEvt(r1);
    await readEvt(r2);

    const spec = getVersusLevelSpec(m2.levelIdx);
    const door = spec.doors[0]!;
    const goalX = door.cx - 5;
    const goalY = door.cy - 6;
    h.advanceMs(spec.minDurationMs + 500);

    // Forged spawn coords rejected outright
    const spawnClaim = await (await h.req('/api/game/match/round-win', {
      cookie: c1,
      body: { matchId: m2.matchId, round: 1, x: spec.spawns[0].x, y: spec.spawns[0].y },
    })).json();
    expect(spawnClaim.data.accepted).toBe(false);

    // Forged door coords without relay triggers round_verify to opponent
    const spoofClaim = await (await h.req('/api/game/match/round-win', {
      cookie: c1,
      body: { matchId: m2.matchId, round: 1, x: goalX, y: goalY },
    })).json();
    expect(spoofClaim.data).toMatchObject({ accepted: false, pending: true });
    const verifyEvt = await readEvt(r2);
    expect(verifyEvt).toContain('event: round_verify');

    // Opponent disputes because cheater never moved -> rejected!
    const disputeRes = await (await h.req('/api/game/match/round-confirm', {
      cookie: c2,
      body: { matchId: m2.matchId, round: 1, winnerSlot: 0, confirmed: false },
    })).json();
    expect(disputeRes.data).toMatchObject({ accepted: false, disputed: true });
    const retryAfterDispute = await (await h.req('/api/game/match/round-win', {
      cookie: c1,
      body: { matchId: m2.matchId, round: 1, x: goalX, y: goalY },
    })).json();
    expect(retryAfterDispute.data).toMatchObject({ accepted: false, disputed: true });

    // Legitimate P2P win by P2: P2 claims goal, P1 confirms -> round advances immediately!
    const p2Claim = await (await h.req('/api/game/match/round-win', {
      cookie: c2,
      body: { matchId: m2.matchId, round: 1, x: goalX, y: goalY },
    })).json();
    expect(p2Claim.data).toMatchObject({ accepted: false, pending: true });
    expect(await readEvt(r1)).toContain('event: round_verify');

    // Self-confirmation by P2 is ignored
    const selfConfirm = await (await h.req('/api/game/match/round-confirm', {
      cookie: c2,
      body: { matchId: m2.matchId, round: 1, winnerSlot: 1, confirmed: true },
    })).json();
    expect(selfConfirm.data.accepted).toBe(false);

    // Opponent P1 confirms -> round 2 begins immediately
    const confirmRes = await (await h.req('/api/game/match/round-confirm', {
      cookie: c1,
      body: { matchId: m2.matchId, round: 1, winnerSlot: 1, confirmed: true },
    })).json();
    expect(confirmRes.data).toEqual({ accepted: true, finished: false });
    expect(await readEvt(r1)).toContain('event: round_start');
    expect(await readEvt(r2)).toContain('event: round_start');

    await r1.cancel();
    await r2.cancel();
  });

  it('masks actively banned players in GET /api/game/lobby recentMatches while preserving expired timed bans (PLG-BE-7)', async () => {
    const cBanned = await h.createAndLoginUser('u_ban_1', 'ban_active', '违规昵称');
    const cExpired = await h.createAndLoginUser('u_ban_2', 'ban_expired', '已解封玩家');
    await h.connect(cBanned, cExpired);

    const roomCode = (await (await h.req('/api/game/match/room', { cookie: cBanned, body: {} })).json()).data.code;
    const matchId = (await (await h.req('/api/game/match/room/join', { cookie: cExpired, body: { code: roomCode } })).json()).data.match.matchId;
    await h.req('/api/game/match/leave', { cookie: cBanned, body: { matchId } });

    await h.dbHandle.db.update(users).set({ isBanned: true, bannedUntil: null }).where(eq(users.id, 'u_ban_1'));
    await h.dbHandle.db
      .update(users)
      .set({ isBanned: true, bannedUntil: new Date(Date.now() - 60_000) })
      .where(eq(users.id, 'u_ban_2'));

    const lobby = (await (await h.req('/api/game/lobby')).json()).data as {
      recentMatches: Array<{ p1Name: string; p2Name: string }>;
    };
    expect(lobby.recentMatches[0]?.p1Name).toBe('用户');
    expect(lobby.recentMatches[0]?.p2Name).toBe('已解封玩家');
  });

  it('streams SSE match_found, peer_state, and round_start events without ETag buffering deadlock', async () => {
    const cookie1 = await h.createAndLoginUser('u_sse_1', 'sse_p1', '实时玩家1');
    const cookie2 = await h.createAndLoginUser('u_sse_2', 'sse_p2', '实时玩家2');

    const stream1Res = await h.req('/api/game/match/stream', { cookie: cookie1 });
    expect(stream1Res.status).toBe(200);
    expect(stream1Res.headers.get('content-type')).toContain('text/event-stream');
    expect(stream1Res.body).toBeTruthy();

    const stream2Res = await h.req('/api/game/match/stream', { cookie: cookie2 });
    expect(stream2Res.status).toBe(200);
    expect(stream2Res.body).toBeTruthy();

    const reader1 = stream1Res.body!.getReader();
    const reader2 = stream2Res.body!.getReader();
    const decoder = new TextDecoder();

    const readChunk = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
      const { value, done } = await reader.read();
      expect(done).toBe(false);
      return decoder.decode(value);
    };

    // 1. Initial connected event flushes immediately (not buffered by ETag)
    expect(await readChunk(reader1)).toContain('event: connected');
    expect(await readChunk(reader2)).toContain('event: connected');

    // 2. P1 queues, P2 queues -> P1 immediately receives match_found via SSE
    await h.req('/api/game/match/queue', { cookie: cookie1, body: {} });
    const q2Res = await h.req('/api/game/match/queue', { cookie: cookie2, body: {} });
    const q2Body = (await q2Res.json()) as Envelope<{ match: { matchId: string; levelIdx: number } }>;
    const matchId = q2Body.data!.match.matchId;
    const levelIdx = q2Body.data!.match.levelIdx;

    const p1Matched = await readChunk(reader1);
    expect(p1Matched).toContain('event: match_found');
    expect(p1Matched).toContain(matchId);

    const p2Matched = await readChunk(reader2);
    expect(p2Matched).toContain('event: match_found');
    expect(p2Matched).toContain(matchId);

    // 3. P1 syncs position -> P2 immediately receives peer_state via SSE
    const spec = getVersusLevelSpec(levelIdx);
    const door = spec.doors[0]!;
    await h.req('/api/game/match/sync', {
      cookie: cookie1,
      body: {
        matchId,
        round: 1,
        x: door.cx - 5,
        y: door.cy - 6,
        vx: 80,
        vy: -120,
        facing: 1,
        dead: false,
        respawnDelay: 0,
        inputs: { left: false, right: true, jump: true, down: false },
      },
    });
    const peerChunk = await readChunk(reader2);
    expect(peerChunk).toContain('event: peer_state');
    expect(peerChunk).toContain(`"x":${door.cx - 5}`);

    // 4. P1 wins round 1 -> both receive round_start via SSE
    h.advanceMs(Math.max(4000, spec.minDurationMs + 200));
    await h.req('/api/game/match/round-win', {
      cookie: cookie1,
      body: { matchId, round: 1, x: door.cx - 5, y: door.cy - 6 },
    });
    expect(await readChunk(reader1)).toContain('event: round_start');
    expect(await readChunk(reader2)).toContain('event: round_start');

    await reader1.cancel();
    await reader2.cancel();
  });

  it('negotiates P2P only for two opted-in match members and replaces stale sessions on reconnect', async () => {
    const host = await h.createAndLoginUser('u_pc_1', 'pc_host', '房主');
    const guest = await h.createAndLoginUser('u_pc_2', 'pc_guest', '客人');
    const other = await h.createAndLoginUser('u_pc_3', 'pc_other', '旁观者');
    const open = async (cookie: string, p2p = true, trickle = true) => {
      const stream = await h.req('/api/game/match/stream' + (p2p ? '?p2p=1' + (trickle ? '&trickle=1' : '') : ''), { cookie });
      const reader = stream.body!.getReader();
      return {
        close: () => reader.cancel(),
        async next(event: string) {
          const chunk = new TextDecoder().decode((await reader.read()).value);
          expect(chunk).toContain('event: ' + event);
          return JSON.parse(chunk.split('data: ')[1]!);
        },
      };
    };
    const p1 = await open(host);
    await p1.next('connected');
    const room = await h.req('/api/game/match/room', { cookie: host, body: {} });
    const { code } = (await room.json()).data;
    const legacy = await open(guest, false);
    await legacy.next('connected');
    await h.req('/api/game/match/room/join', { cookie: guest, body: { code } });
    const { matchId } = await p1.next('match_found');
    await legacy.next('match_found');
    await legacy.close();

    // A late stream must receive its match snapshot before the new session.
    const p2 = await open(guest);
    await p2.next('match_found');
    const session = await p2.next('peer_connect');
    expect(session).toEqual(await p1.next('peer_connect'));
    expect(session.matchId).toBe(matchId);
    expect(session.trickleIce).toBe(true);
    const offer = { matchId, sessionId: session.sessionId, type: 'offer', sdp: 'v=0\r\n' };
    const answer = { ...offer, type: 'answer' };
    const ice = { matchId, sessionId: session.sessionId, type: 'ice', candidates: ['candidate:1 typ host'] };
    const post = (cookie: string, body: unknown) => h.req('/api/game/match/signal', { cookie, body });
    const signal = async (cookie: string, body: unknown) => (await (await post(cookie, body)).json()).data.ok;
    expect((await post(host, { ...offer, sdp: 'x'.repeat(16385) })).status).toBe(400);
    expect(await signal(other, offer)).toBe(false);
    expect(await signal(guest, offer)).toBe(false);
    expect(await signal(guest, answer)).toBe(false);
    expect((await post(host, { ...ice, candidates: ['invalid'] })).status).toBe(400);
    expect((await post(host, { ...ice, candidates: Array(17).fill('candidate:test') })).status).toBe(400);
    expect(await signal(host, ice)).toBe(false);
    expect(await signal(host, offer)).toBe(true);
    expect(await p2.next('peer_signal')).toEqual(offer);
    expect(await signal(other, ice)).toBe(false);
    expect(await signal(guest, ice)).toBe(false);
    expect(await signal(host, ice)).toBe(true);
    expect(await p2.next('peer_signal')).toEqual(ice);
    expect(await signal(host, offer)).toBe(false);
    expect(await signal(guest, answer)).toBe(true);
    expect(await p1.next('peer_signal')).toEqual(answer);
    expect(await signal(guest, ice)).toBe(true);
    expect(await p1.next('peer_signal')).toEqual(ice);
    const restart = async (cookie: string) => (await (await h.req('/api/game/match/peer/restart', {
      cookie, body: { matchId, sessionId: session.sessionId },
    })).json()).data.ok;
    expect(await restart(other)).toBe(false);
    expect(await restart(host)).toBe(true);
    expect(await restart(guest)).toBe(false);
    const restarted = await p1.next('peer_connect');
    expect(restarted).toEqual(await p2.next('peer_connect'));
    expect(restarted.sessionId).not.toBe(session.sessionId);
    expect(restarted.matchId).toBe(matchId);
    expect(await signal(host, ice)).toBe(false);

    await p2.close();
    expect(await p1.next('peer_stop')).toEqual({ matchId });
    const rejoined = await open(guest, true, false);
    await rejoined.next('match_found');
    const fresh = await rejoined.next('peer_connect');
    expect(fresh).toEqual(await p1.next('peer_connect'));
    expect(fresh.sessionId).not.toBe(session.sessionId);
    expect(fresh.trickleIce).toBeUndefined();
    expect(await signal(host, offer)).toBe(false);
    expect(await signal(host, { ...offer, sessionId: fresh.sessionId })).toBe(true);
    expect(await signal(host, { ...ice, sessionId: fresh.sessionId })).toBe(false);
    await rejoined.close();
    await p1.close();
  });
});

it('expires unrenewed queue entries and skips disconnected opponents', () => {
  let now = 0;
  const mm = new GameMatchmaker([], { now: () => now });
  const a = { userId: 'a', name: 'A', avatarUrl: null, rating: 1000 };
  const b = { ...a, userId: 'b' };
  const connect = (id: string) => mm.registerStream(id, () => {}, async () => computeEloUpdate(1000, 1000, 0));
  expect(mm.enqueue(a).status).toBe('offline');
  const leave = connect('a');
  connect('b');
  expect(mm.enqueue(a).status).toBe('queued');
  now += 40_000;
  mm.renewQueue('a');
  now += 40_000;
  expect(mm.getLobbyCounts().queuedCount).toBe(1);
  now += 40_000;
  expect(mm.getLobbyCounts().queuedCount).toBe(0);
  mm.enqueue(a);
  leave();
  expect(mm.enqueue(b).status).toBe('queued');
});

it('holds players during settlement and restores the round after a failed score write', async () => {
  const matches = new GameMatchmaker([], { minRoundDurationMs: 0 });
  const a = { userId: 'a', name: 'A', avatarUrl: null, rating: 1000 };
  const b = { ...a, userId: 'b', name: 'B' };
  for (const player of [a, b]) matches.registerStream(player.userId, () => {}, async () => computeEloUpdate(1000, 1000, 0));
  matches.enqueue(a);
  const firstMatch = matches.enqueue(b).match!;
  const id = firstMatch.matchId;
  const scores: number[] = [];
  let reject!: (error: Error) => void;
  const finish: OnMatchFinishFn = async (match, slot) => {
    scores.push(match.scores.p1);
    if (scores.length === 1) return new Promise((_, fail) => { reject = fail; });
    return computeEloUpdate(1000, 1000, slot);
  };
  for (let i = 1; i <= 4; i++) {
    await matches.confirmRoundWin('b', id, i, 0, true, finish);
    await matches.claimRoundWin('a', id, i, finish);
  }
  await matches.confirmRoundWin('b', id, 5, 0, true, finish);
  const pending = matches.claimRoundWin('a', id, 5, finish);
  expect(matches.getMatchStatus('a')).toEqual({ status: 'settling', matchId: id });
  expect(matches.getMatchStatus('another')).toEqual({ status: 'idle', matchId: null });
  expect(matches.enqueue(a).match?.matchId).toBe(id);
  expect(matches.createRoom(b)).toHaveProperty('error');
  expect(await matches.finishByLeave('b', id, 'forfeit', finish)).toBe(false);
  reject(new Error('write failed'));
  await expect(pending).rejects.toThrow('write failed');
  expect(matches.getMatchStatus('b')).toEqual({ status: 'active', matchId: id });
  expect(await matches.claimRoundWin('a', id, 5, finish)).toEqual({ accepted: true, finished: true });
  expect(scores).toEqual([5, 5]);
  expect(matches.getLobbyCounts().activeMatches).toBe(0);
});

it('delivers identical deterministic round seeds to both players across match_found and round_start', async () => {
  const matches = new GameMatchmaker([], { minRoundDurationMs: 0 });
  const events: Record<string, Array<{ event: string; data: Record<string, unknown> }>> = { a: [], b: [] };
  const a = { userId: 'a', name: 'A', avatarUrl: null, rating: 1000 };
  const b = { ...a, userId: 'b', name: 'B' };
  const finish: OnMatchFinishFn = async (_m, slot) => computeEloUpdate(1000, 1000, slot);
  for (const player of [a, b]) {
    matches.registerStream(player.userId, (event, data) => {
      events[player.userId]!.push({ event, data: data as Record<string, unknown> });
    }, finish);
  }
  matches.enqueue(a);
  const joined = matches.enqueue(b).match!;
  const foundA = events.a!.find((e) => e.event === 'match_found')!.data;
  const foundB = events.b!.find((e) => e.event === 'match_found')!.data;
  expect(foundA.mySlot).toBe(0);
  expect(foundB.mySlot).toBe(1);
  expect(typeof foundA.seed).toBe('number');
  expect(foundA.seed).toBe(foundB.seed);

  await matches.confirmRoundWin('a', joined.matchId, 1, 1, true, finish);
  await matches.claimRoundWin('b', joined.matchId, 1, finish);
  const r2A = events.a!.find((e) => e.event === 'round_start')!.data;
  const r2B = events.b!.find((e) => e.event === 'round_start')!.data;
  expect(typeof r2A.seed).toBe('number');
  expect(r2A.seed).toBe(r2B.seed);
  expect(r2A.levelIdx).toBe(r2B.levelIdx);
});

it('only publishes complete TURN settings to active peers and keeps them on restart', () => {
  const turnUrls = ['turn:relay.example.test:3478'];
  const settings = { turnUsername: 'test', turnCredential: 'test-only' };
  const finish: OnMatchFinishFn = async () => computeEloUpdate(1000, 1000, 0);
  for (const [urls, opts, enabled] of [
    [turnUrls, settings, true],
    [[], settings, false],
    [turnUrls, { turnUsername: 'test' }, false],
  ] as const) {
    const mm = new GameMatchmaker([], [...urls], opts);
    const events: unknown[] = [];
    for (const userId of ['a', 'b']) {
      mm.registerStream(userId, (event, data) => {
        if (event === 'peer_connect') events.push(data);
      }, finish, true);
      mm.enqueue({ userId, name: userId, avatarUrl: null, rating: 1000 });
    }
    const first = events[0] as { matchId: string; sessionId: string };
    expect(mm.restartPeerSession('a', first.matchId, first.sessionId)).toBe(true);
    expect(events).toHaveLength(4);
    for (const session of events) {
      if (enabled) expect(session).toMatchObject({ turnUrls, ...settings });
      else expect(Object.keys(session as object)).not.toContainEqual(expect.stringMatching(/^turn/));
    }
  }
});

it('drops out-of-order HTTP relay frames and negotiates P2P on the latest stream even with a stale tab', () => {
  const matches = new GameMatchmaker(['stun:stun.miwifi.com:3478'], { minRoundDurationMs: 0 });
  const aEvents: Array<{ event: string; data: unknown }> = [];
  const bOldEvents: Array<{ event: string; data: unknown }> = [];
  const bNewEvents: Array<{ event: string; data: unknown }> = [];
  const finish: OnMatchFinishFn = async (_m, slot) => computeEloUpdate(1000, 1000, slot);
  const a = { userId: 'a', name: 'A', avatarUrl: null, rating: 1000 };
  const b = { ...a, userId: 'b', name: 'B' };

  matches.registerStream('a', (event, data) => aEvents.push({ event, data }), finish, true);
  const closeOld = matches.registerStream('b', (event, data) => bOldEvents.push({ event, data }), finish, true);
  matches.enqueue(a);
  const joined = matches.enqueue(b).match!;

  // Extra/stale SSE stream for B must still trigger peer_connect on the latest stream only.
  aEvents.length = 0;
  matches.registerStream('b', (event, data) => bNewEvents.push({ event, data }), finish, true);
  expect(aEvents.some((e) => e.event === 'peer_connect')).toBe(true);
  expect(bNewEvents.some((e) => e.event === 'peer_connect')).toBe(true);
  expect(bOldEvents.some((e) => e.event === 'peer_stop')).toBe(true);
  closeOld();
  expect(bNewEvents.filter(e => e.event === 'peer_connect')).toHaveLength(1);

  bNewEvents.length = 0;
  const base = {
    matchId: joined.matchId, round: 1, y: 144, vx: 0, vy: 0, facing: 1 as const,
    dead: false, respawnDelay: 0, inputs: { left: false, right: true, jump: false, down: false },
  };
  expect(matches.relayState('a', { ...base, x: 120, seq: 5 })).toBe(true);
  expect(matches.relayState('a', { ...base, x: 100, seq: 4 })).toBe(true);
  expect(matches.relayState('a', { ...base, x: 140, seq: 6 })).toBe(true);
  const relayed = bNewEvents.filter((e) => e.event === 'peer_state').map((e) => (e.data as { x: number }).x);
  expect(relayed).toEqual([120, 140]);
});

it('resumes relay immediately after a page reload while ignoring late packets from the old page', () => {
  const mm = new GameMatchmaker();
  const finish: OnMatchFinishFn = async () => computeEloUpdate(1000, 1000, 0);
  const received: number[] = [];
  const a = { userId: 'a', name: 'A', avatarUrl: null, rating: 1000 };
  const disconnect = mm.registerStream('a', () => {}, finish, false, undefined, 'old');
  mm.registerStream('b', (event, data) => {
    if (event === 'peer_state') received.push((data as { seq: number }).seq);
  }, finish);
  mm.enqueue(a);
  const { matchId } = mm.enqueue({ ...a, userId: 'b' }).match!;
  const frame = { matchId, round: 1, x: 120, y: 144, vx: 0, vy: 0, dead: false, facing: 1 as const,
    respawnDelay: 0, inputs: { left: false, right: true, jump: false, down: false } };
  mm.relayState('a', { ...frame, seq: 750, relayId: 'old' });
  disconnect();
  mm.registerStream('a', () => {}, finish, false, undefined, 'new');
  expect(mm.relayState('a', { ...frame, seq: 751, relayId: 'old' })).toBe(false);
  for (const seq of [1, 1, 3, 2]) mm.relayState('a', { ...frame, seq, relayId: 'new' });
  mm.registerStream('a', () => {}, finish, false, undefined, 'new');
  for (const seq of [2, 4]) mm.relayState('a', { ...frame, seq, relayId: 'new' });
  expect(received).toEqual([750, 752, 754, 755]);
});
