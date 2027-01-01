/* ==========================================================================
   Level Devil Online 2P Matchmaker & Realtime SSE Relay
   - Quick matchmaking queue (FIFO) + private room code invite
   - WebRTC signaling over SSE + HTTP state relay fallback
   - Server-authoritative round progression, win verification & disconnect grace
   ========================================================================== */

import {
  GAME_VERSUS_RACE_COUNT,
  GAME_VERSUS_WIN_SCORE,
  getVersusLevelSpec,
  isPointNearVersusGoal,
  type GameMatchMode,
  type GameMatchSignal,
  type GameMatchState,
  type GameMatchStatus,
  type GamePeerSession,
  type MatchFinishSummary,
} from '../../shared/game';
import { randomId } from '../../../server/services/password';

export interface MatchPlayerInfo {
  userId: string;
  name: string;
  avatarUrl: string | null;
  rating: number;
}

export interface RoundRelayTrack {
  frames: number;
  sawMoved: boolean;
  sawNearGoal: boolean;
  lastX?: number;
  lastY?: number;
}

export interface PendingRoundClaim {
  round: number;
  winnerSlot: 0 | 1;
  x: number;
  y: number;
  claimedAt: number;
  disputed: boolean;
}

export interface ActiveMatch {
  id: string;
  mode: GameMatchMode;
  p1: MatchPlayerInfo;
  p2: MatchPlayerInfo;
  scores: { p1: number; p2: number };
  round: number;
  levelIdx: number;
  roundSeed: number;
  relaySeq: [number, number];
  relayOffset: [number, number];
  relaySender: [string | undefined, string | undefined];
  roundRelay: [RoundRelayTrack, RoundRelayTrack];
  roundConfirmedByOpponent: [boolean, boolean];
  pendingClaim?: PendingRoundClaim;
  deck: number[];
  status: 'active' | 'settling' | 'finished';
  createdAt: number;
  roundStartedAt: number;
  updatedAt: number;
  peerSession?: { id: string; next: 'offer' | 'answer' | 'done'; trickleIce: boolean };
}

export type { MatchFinishSummary } from '../../shared/game';

export type OnMatchFinishFn = (
  match: ActiveMatch,
  winnerSlot: 0 | 1,
  finishReason: 'score' | 'forfeit' | 'disconnect'
) => Promise<{
  ratingDelta: { p1: number; p2: number };
  newRating: { p1: number; p2: number };
  ranked?: boolean;
}>;

interface StreamClient {
  p2p: boolean;
  trickleIce: boolean;
  relayId?: string;
  send: (event: string, data: unknown) => void;
  close?: () => void;
}

interface QueueEntry {
  player: MatchPlayerInfo;
  renewedAt: number;
}

interface WaitingRoom {
  code: string;
  host: MatchPlayerInfo;
  createdAt: number;
}

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_TTL_MS = 10 * 60_000;
const MATCH_IDLE_TTL_MS = 15 * 60_000;
const QUEUE_TTL_MS = 60_000;
const DISCONNECT_GRACE_MS = 12_000;
const DISCONNECT_RETRY_MS = 30_000;
const MAX_STREAMS_PER_USER = 3;
const MIN_ROUND_DURATION_MS = 2200;
export const MIN_RANKED_FORFEIT_DURATION_MS = 15_000;

function createEmptyRelayTrack(): RoundRelayTrack {
  return { frames: 0, sawMoved: false, sawNearGoal: false };
}

function buildShuffledDeck(): number[] {
  const deck = Array.from({ length: GAME_VERSUS_RACE_COUNT }, (_, i) => i);
  for (let i = deck.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = deck[i]!;
    deck[i] = deck[j]!;
    deck[j] = tmp;
  }
  return deck;
}

function generateRoundSeed(): number {
  return Math.floor(Math.random() * 0x100000000) >>> 0;
}

function drawNextLevel(deck: number[]): number {
  if (deck.length === 0) {
    deck.push(...buildShuffledDeck());
  }
  return deck.pop() ?? 0;
}

function generateRoomCode(existing: Map<string, WaitingRoom>): string {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    let code = '';
    for (let i = 0; i < 6; i += 1) {
      code += ROOM_CODE_ALPHABET[Math.floor(Math.random() * ROOM_CODE_ALPHABET.length)];
    }
    if (!existing.has(code)) return code;
  }
  return randomId('RM').slice(-6).toUpperCase();
}

export function computeEloUpdate(
  ratingA: number,
  ratingB: number,
  winnerSlot: 0 | 1
): { ratingDelta: { p1: number; p2: number }; newRating: { p1: number; p2: number } } {
  const k = 32;
  const expectedA = 1 / (1 + Math.pow(10, (ratingB - ratingA) / 400));
  const actualA = winnerSlot === 0 ? 1 : 0;
  const deltaA = Math.round(k * (actualA - expectedA));
  const deltaB = -deltaA;
  const nextA = Math.max(100, ratingA + deltaA);
  const nextB = Math.max(100, ratingB + deltaB);
  return {
    ratingDelta: { p1: nextA - ratingA, p2: nextB - ratingB },
    newRating: { p1: nextA, p2: nextB },
  };
}

export class GameMatchmaker {
  private readonly now: () => number;
  private readonly minRoundDurationMsOverride: number | undefined;
  private readonly turnUrls: string[];
  private readonly turnUsername: string;
  private readonly turnCredential: string;

  constructor(
    private readonly stunUrls: string[] = [],
    turnUrlsOrOpts: string[] | {
      now?: () => number;
      minRoundDurationMs?: number;
      turnUsername?: string;
      turnCredential?: string;
    } = [],
    opts: {
      now?: () => number;
      minRoundDurationMs?: number;
      turnUsername?: string;
      turnCredential?: string;
    } = {},
  ) {
    const turnUrls = Array.isArray(turnUrlsOrOpts) ? turnUrlsOrOpts : [];
    const resolvedOpts = (Array.isArray(turnUrlsOrOpts) ? opts : turnUrlsOrOpts) as typeof opts;
    this.turnUrls = turnUrls;
    this.turnUsername = resolvedOpts.turnUsername ?? '';
    this.turnCredential = resolvedOpts.turnCredential ?? '';
    this.now = resolvedOpts.now ?? (() => Date.now());
    this.minRoundDurationMsOverride = resolvedOpts.minRoundDurationMs;
  }

  private readonly streams = new Map<string, Set<StreamClient>>();
  private readonly queue = new Map<string, QueueEntry>();
  private readonly rooms = new Map<string, WaitingRoom>();
  private readonly userToRoom = new Map<string, string>();
  private readonly matches = new Map<string, ActiveMatch>();
  private readonly userToMatch = new Map<string, string>();
  private readonly disconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();

  renewQueue(userId: string) {
    const entry = this.queue.get(userId);
    if (entry && this.streams.has(userId)) entry.renewedAt = this.now();
    // A quiet lobby still needs to retire expired invitations on its SSE heartbeat.
    const code = this.userToRoom.get(userId);
    const room = code && this.rooms.get(code);
    if (room) this.expireRoom(room, this.now());
  }

  private expireRoom(room: WaitingRoom, nowMs: number) {
    if (nowMs - room.createdAt < ROOM_TTL_MS) return;
    this.rooms.delete(room.code);
    if (this.userToRoom.get(room.host.userId) === room.code) {
      this.userToRoom.delete(room.host.userId);
      this.pushToUser(room.host.userId, 'room_expired', { code: room.code });
    }
  }

  private cleanupStale(nowMs = this.now()): void {
    for (const [uid, entry] of this.queue) {
      if (nowMs - entry.renewedAt >= QUEUE_TTL_MS) {
        this.queue.delete(uid);
        this.pushToUser(uid, 'queue_status', { state: 'idle', queuedCount: this.queue.size });
      }
    }
    for (const room of this.rooms.values()) this.expireRoom(room, nowMs);
    for (const [matchId, match] of this.matches.entries()) {
      // Direct games have no periodic state POSTs while both streams are live.
      if (match.status === 'settling' || match.peerSession?.next === 'done') continue;
      if (nowMs - match.updatedAt > MATCH_IDLE_TTL_MS) {
        this.matches.delete(matchId);
        if (this.userToMatch.get(match.p1.userId) === matchId) this.userToMatch.delete(match.p1.userId);
        if (this.userToMatch.get(match.p2.userId) === matchId) this.userToMatch.delete(match.p2.userId);
        this.pushToUser(match.p1.userId, 'match_expired', { matchId });
        this.pushToUser(match.p2.userId, 'match_expired', { matchId });
      }
    }
  }

  getLobbyCounts(): { queuedCount: number; activeMatches: number; waitingRooms: number } {
    this.cleanupStale();
    return {
      queuedCount: this.queue.size,
      activeMatches: this.matches.size,
      waitingRooms: this.rooms.size,
    };
  }

  getMatchStatus(userId: string): GameMatchStatus {
    const matchId = this.userToMatch.get(userId);
    const match = matchId ? this.matches.get(matchId) : undefined;
    if (!match || match.status === 'finished') return { status: 'idle', matchId: null };
    return { status: match.status, matchId: match.id };
  }

  serializeMatchForUser(match: ActiveMatch, userId: string) {
    const mySlot: 0 | 1 = match.p1.userId === userId ? 0 : 1;
    return {
      matchId: match.id,
      mode: match.mode,
      mySlot,
      p1: match.p1,
      p2: match.p2,
      scores: { ...match.scores },
      round: match.round,
      levelIdx: match.levelIdx,
      seed: match.roundSeed,
      winScore: GAME_VERSUS_WIN_SCORE,
    };
  }

  private pushToUser(userId: string, event: string, data: unknown): void {
    const clients = this.streams.get(userId);
    if (!clients || clients.size === 0) return;
    for (const client of clients) {
      try {
        client.send(event, data);
      } catch {
        /* ignore broken stream */
      }
    }
  }

  registerStream(
    userId: string,
    send: (event: string, data: unknown) => void,
    onMatchFinish: OnMatchFinishFn,
    p2p = false,
    close?: () => void,
    relayId?: string,
    trickleIce = false
  ): () => void {
    this.cleanupStale();
    const client: StreamClient = { p2p, send, close, relayId, trickleIce };
    let set = this.streams.get(userId);
    if (!set) {
      set = new Set();
      this.streams.set(userId, set);
    }
    while (set.size >= MAX_STREAMS_PER_USER) {
      const oldest = set.values().next().value;
      if (!oldest) break;
      set.delete(oldest);
      try {
        oldest.close?.();
      } catch {
        /* ignore broken stream close */
      }
    }
    set.add(client);
    this.renewQueue(userId);

    const existingTimer = this.disconnectTimers.get(userId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.disconnectTimers.delete(userId);
    }

    // Push immediate snapshot so reconnects resume cleanly
    const matchId = this.userToMatch.get(userId);
    const match = matchId ? this.matches.get(matchId) : undefined;
    if (match && match.status === 'active') {
      this.resumeRelay(match, userId);
      client.send('match_found', this.serializeMatchForUser(match, userId));
      this.refreshPeerSession(match);
    } else if (this.queue.has(userId)) {
      // An opponent may have queued during this player's disconnect grace.
      if (!this.pairQueuedPlayers()) {
        client.send('queue_status', { state: 'queued', queuedCount: this.queue.size });
      }
    } else if (this.userToRoom.has(userId)) {
      client.send('room_waiting', { code: this.userToRoom.get(userId) });
    } else {
      client.send('connected', { ok: true });
    }

    return () => {
      const currentSet = this.streams.get(userId);
      const wasLatest = this.latestStream(userId) === client;
      if (currentSet?.delete(client)) {
        if (currentSet.size === 0) {
          this.streams.delete(userId);
          this.scheduleDisconnectGrace(userId, onMatchFinish);
        }
        const activeId = this.userToMatch.get(userId);
        const active = activeId && this.matches.get(activeId);
        if (active && wasLatest && currentSet.size) this.resumeRelay(active, userId);
        if (active && wasLatest) this.refreshPeerSession(active);
      }
    };
  }

  // Sender counters restart on page reload. Keep the opponent's sequence
  // monotonic even when the active sender changes within the same round.
  private resumeRelay(match: ActiveMatch, userId: string) {
    const slot = match.p1.userId === userId ? 0 : 1;
    const sender = this.latestStream(userId)?.relayId;
    // EventSource reconnects keep their page id and counter. Do not make a
    // delayed frame from that same page look newer by adding a second offset.
    if (sender && sender === match.relaySender[slot]) return;
    match.relaySender[slot] = sender;
    match.relayOffset[slot] = Math.max(0, match.relaySeq[slot] + 1);
  }

  private latestStream(userId: string): StreamClient | undefined {
    const clients = this.streams.get(userId);
    if (!clients || clients.size === 0) return undefined;
    let last: StreamClient | undefined;
    for (const c of clients) last = c;
    return last;
  }

  // Start once both players have an active P2P-capable stream. Targeting only
  // the latest stream per user prevents stale mobile reconnect sockets or an
  // extra tab from permanently suppressing negotiation or racing on answers.
  private refreshPeerSession(match: ActiveMatch): void {
    const players = [match.p1.userId, match.p2.userId] as const;
    const latest = players.map((id) => this.latestStream(id));
    const ready = latest.every((c) => Boolean(c?.p2p));
    if (!ready && !match.peerSession) return;
    match.updatedAt = this.now();
    if (!ready) {
      delete match.peerSession;
      for (const id of players) this.pushToUser(id, 'peer_stop', { matchId: match.id });
      return;
    }
    const sessionId = randomId('rtc');
    const trickleIce = latest.every((c) => c?.trickleIce);
    match.peerSession = { id: sessionId, next: 'offer', trickleIce };
    const session: GamePeerSession = {
      matchId: match.id,
      sessionId,
      stunUrls: this.stunUrls,
      ...(trickleIce ? { trickleIce } : {}),
      ...(this.turnUrls.length && this.turnUsername && this.turnCredential ? {
        turnUrls: this.turnUrls,
        turnUsername: this.turnUsername,
        turnCredential: this.turnCredential,
      } : {}),
    };
    for (let i = 0; i < players.length; i += 1) {
      const target = latest[i];
      const clients = this.streams.get(players[i]!);
      if (clients) {
        for (const c of clients) {
          if (c !== target) {
            try { c.send('peer_stop', { matchId: match.id }); } catch { /* ignore */ }
          }
        }
      }
      try { target?.send('peer_connect', session); } catch { /* ignore */ }
    }
  }

  relaySignal(userId: string, signal: GameMatchSignal): boolean {
    const match = this.matches.get(signal.matchId);
    const session = match?.peerSession;
    if (!match || match.status !== 'active' || !session || session.id !== signal.sessionId) return false;
    const host = userId === match.p1.userId;
    if (!host && userId !== match.p2.userId) return false;
    if (signal.type === 'ice') {
      // Each side must have sent its own SDP first. ICE never advances the handshake.
      if (!session.trickleIce || session.next === 'offer' || (!host && session.next !== 'done')) return false;
    } else {
      if (session.next !== signal.type || host !== (signal.type === 'offer')) return false;
      session.next = host ? 'answer' : 'done';
    }
    const recipient = this.latestStream((host ? match.p2 : match.p1).userId);
    try { recipient?.send('peer_signal', signal); } catch { /* ignore */ }
    return true;
  }

  /**
   * Ask the matchmaker to issue a fresh ICE session after a failed connection.
   * The active SSE streams remain intact, so Auto mode can recover without
   * dropping the match or making either player rejoin the queue.
   */
  restartPeerSession(userId: string, matchId: string, sessionId?: string): boolean {
    const match = this.matches.get(matchId);
    if (!match || match.status !== 'active') return false;
    // Both ends may detect a failure together. Only replace the failed session once.
    if (sessionId && match.peerSession?.id !== sessionId) return false;
    if (match.p1.userId !== userId && match.p2.userId !== userId) return false;
    const players = [match.p1.userId, match.p2.userId] as const;
    if (!players.every((id) => this.latestStream(id)?.p2p)) return false;
    this.refreshPeerSession(match);
    return Boolean(match.peerSession);
  }

  private scheduleDisconnectGrace(userId: string, onMatchFinish: OnMatchFinishFn, delayMs = DISCONNECT_GRACE_MS): void {
    if (this.disconnectTimers.has(userId)) return;
    const timer = setTimeout(() => {
      this.disconnectTimers.delete(userId);
      if (this.streams.has(userId)) return;

      // Remove from queue if disconnected
      this.queue.delete(userId);
      const roomCode = this.userToRoom.get(userId);
      if (roomCode) {
        this.userToRoom.delete(userId);
        this.rooms.delete(roomCode);
      }

      // Forfeit active match if still disconnected
      const matchId = this.userToMatch.get(userId);
      if (matchId) {
        void this.finishByLeave(userId, matchId, 'disconnect', onMatchFinish).catch(error => {
          console.error('[game] 对局结算失败，将在稍后重试', matchId, error);
          if (!this.streams.has(userId) && this.userToMatch.get(userId) === matchId && this.matches.has(matchId)) {
            this.scheduleDisconnectGrace(userId, onMatchFinish, DISCONNECT_RETRY_MS);
          }
        });
      }
    }, delayMs);
    timer.unref?.();
    this.disconnectTimers.set(userId, timer);
  }

  private removeUserFromWaiting(userId: string): void {
    this.queue.delete(userId);
    const existingCode = this.userToRoom.get(userId);
    if (existingCode) {
      this.userToRoom.delete(userId);
      this.rooms.delete(existingCode);
    }
  }

  private createActiveMatch(p1: MatchPlayerInfo, p2: MatchPlayerInfo, mode: GameMatchMode): ActiveMatch {
    const deck = buildShuffledDeck();
    const levelIdx = drawNextLevel(deck);
    const now = this.now();
    const match: ActiveMatch = {
      id: randomId('ldm'),
      mode,
      p1,
      p2,
      scores: { p1: 0, p2: 0 },
      round: 1,
      levelIdx,
      roundSeed: generateRoundSeed(),
      relaySeq: [-1, -1],
      relayOffset: [0, 0],
      relaySender: [this.latestStream(p1.userId)?.relayId, this.latestStream(p2.userId)?.relayId],
      roundRelay: [createEmptyRelayTrack(), createEmptyRelayTrack()],
      roundConfirmedByOpponent: [false, false],
      deck,
      status: 'active',
      createdAt: now,
      roundStartedAt: now,
      updatedAt: now,
    };
    this.matches.set(match.id, match);
    this.userToMatch.set(p1.userId, match.id);
    this.userToMatch.set(p2.userId, match.id);

    this.pushToUser(p1.userId, 'match_found', this.serializeMatchForUser(match, p1.userId));
    this.pushToUser(p2.userId, 'match_found', this.serializeMatchForUser(match, p2.userId));
    this.refreshPeerSession(match);
    return match;
  }

  private pairQueuedPlayers(): ActiveMatch | undefined {
    let first: MatchPlayerInfo | undefined;
    for (const { player } of this.queue.values()) {
      if (!this.streams.has(player.userId)) continue;
      if (first) {
        this.queue.delete(first.userId);
        this.queue.delete(player.userId);
        return this.createActiveMatch(first, player, 'queue');
      }
      first = player;
    }
  }

  enqueue(player: MatchPlayerInfo): {
    status: 'matched' | 'queued' | 'offline';
    match?: ReturnType<GameMatchmaker['serializeMatchForUser']>;
    queuedCount: number;
  } {
    this.cleanupStale();
    if (!this.streams.has(player.userId)) return { status: 'offline', queuedCount: this.queue.size };
    const existingMatchId = this.userToMatch.get(player.userId);
    if (existingMatchId) {
      const existingMatch = this.matches.get(existingMatchId);
      if (existingMatch) {
        return {
          status: 'matched',
          match: this.serializeMatchForUser(existingMatch, player.userId),
          queuedCount: this.queue.size,
        };
      }
    }

    if (this.userToRoom.has(player.userId)) this.removeUserFromWaiting(player.userId);
    this.queue.set(player.userId, { player, renewedAt: this.now() });
    const match = this.pairQueuedPlayers();
    if (match) {
      return {
        status: 'matched',
        match: this.serializeMatchForUser(match, player.userId),
        queuedCount: this.queue.size,
      };
    }

    return { status: 'queued', queuedCount: this.queue.size };
  }

  cancelWaiting(userId: string): void {
    if (!this.queue.has(userId) && !this.userToRoom.has(userId)) return;
    this.removeUserFromWaiting(userId);
    this.pushToUser(userId, 'queue_status', { state: 'idle', queuedCount: this.queue.size });
  }

  createRoom(player: MatchPlayerInfo): { code: string } | { error: string; status: 400 | 409 } {
    this.cleanupStale();
    if (!this.streams.has(player.userId)) {
      return { error: '请先连接对战服务', status: 409 };
    }
    const existingMatchId = this.userToMatch.get(player.userId);
    if (existingMatchId && this.matches.has(existingMatchId)) {
      return { error: '你当前已在一场对局中', status: 409 };
    }
    this.removeUserFromWaiting(player.userId);
    const code = generateRoomCode(this.rooms);
    this.rooms.set(code, { code, host: player, createdAt: this.now() });
    this.userToRoom.set(player.userId, code);
    return { code };
  }

  joinRoom(
    player: MatchPlayerInfo,
    rawCode: string
  ): { match: ReturnType<GameMatchmaker['serializeMatchForUser']> } | { error: string; status: 400 | 409 } {
    this.cleanupStale();
    if (!this.streams.has(player.userId)) {
      return { error: '请先连接对战服务', status: 409 };
    }
    const code = rawCode.trim().toUpperCase();
    const room = this.rooms.get(code);
    if (!room) {
      return { error: '房间不存在或已过期', status: 400 };
    }
    if (!this.streams.has(room.host.userId)) {
      this.rooms.delete(code);
      if (this.userToRoom.get(room.host.userId) === code) {
        this.userToRoom.delete(room.host.userId);
      }
      return { error: '房主已离线，房间已关闭', status: 409 };
    }
    if (room.host.userId === player.userId) {
      return { error: '不能加入自己创建的房间', status: 400 };
    }
    const existingMatchId = this.userToMatch.get(player.userId);
    if (existingMatchId && this.matches.has(existingMatchId)) {
      return { error: '你当前已在一场对局中', status: 409 };
    }

    this.rooms.delete(code);
    this.userToRoom.delete(room.host.userId);
    this.removeUserFromWaiting(player.userId);

    const match = this.createActiveMatch(room.host, player, 'room');
    return { match: this.serializeMatchForUser(match, player.userId) };
  }

  relayState(userId: string, payload: GameMatchState & { seq?: number; relayId?: string }): boolean {
    const match = this.matches.get(payload.matchId);
    if (!match || match.status !== 'active' || match.round !== payload.round) return false;
    let slot: 0 | 1;
    let opponentId: string;
    if (match.p1.userId === userId) {
      slot = 0;
      opponentId = match.p2.userId;
    } else if (match.p2.userId === userId) {
      slot = 1;
      opponentId = match.p1.userId;
    } else {
      return false;
    }
    const { relayId, seq, ...state } = payload;
    const current = this.latestStream(userId);
    if (!current || current.relayId !== relayId) return false;
    const sequence = seq === undefined ? undefined : match.relayOffset[slot] + seq;
    if (sequence !== undefined) {
      if (!Number.isSafeInteger(sequence)) return false;
      if (sequence <= match.relaySeq[slot]) return true;
      match.relaySeq[slot] = sequence;
    }
    match.updatedAt = this.now();
    // Track server-observed relay trajectory for goal-state verification.
    const track = match.roundRelay[slot];
    track.frames += 1;
    const spawn = getVersusLevelSpec(match.levelIdx).spawns[slot];
    if (Math.hypot(state.x - spawn.x, state.y - spawn.y) > 20) {
      track.sawMoved = true;
    }
    if (!state.dead && track.sawMoved && isPointNearVersusGoal(match.levelIdx, state.x, state.y, 20)) {
      track.sawNearGoal = true;
    }
    track.lastX = state.x;
    track.lastY = state.y;
    // Only the latest stream receives high-frequency state. Older tabs are
    // still allowed to receive match lifecycle events, but must not add relay
    // latency or compete with the active tab.
    try {
      this.latestStream(opponentId)?.send('peer_state', {
        ...state,
        seq: sequence,
        slot,
      });
    } catch {
      /* The SSE cleanup path will remove a broken stream on its next tick. */
    }
    return true;
  }

  private getRequiredRoundDurationMs(levelIdx: number): number {
    if (this.minRoundDurationMsOverride !== undefined) {
      return this.minRoundDurationMsOverride;
    }
    return Math.max(MIN_ROUND_DURATION_MS, getVersusLevelSpec(levelIdx).minDurationMs);
  }

  private async advanceOrSettleRoundWin(
    match: ActiveMatch,
    winnerSlot: 0 | 1,
    nowMs: number,
    onMatchFinish: OnMatchFinishFn
  ): Promise<{ accepted: true; finished: boolean }> {
    if (winnerSlot === 0) match.scores.p1 += 1;
    else match.scores.p2 += 1;
    match.updatedAt = nowMs;

    if (match.scores.p1 >= GAME_VERSUS_WIN_SCORE || match.scores.p2 >= GAME_VERSUS_WIN_SCORE) {
      try {
        await this.settle(match, winnerSlot, 'score', onMatchFinish);
      } catch (error) {
        // Retrying this round must not count the winning point twice.
        if (winnerSlot === 0) match.scores.p1 -= 1;
        else match.scores.p2 -= 1;
        throw error;
      }
      return { accepted: true, finished: true };
    }

    match.round += 1;
    match.roundStartedAt = nowMs;
    match.levelIdx = drawNextLevel(match.deck);
    match.roundSeed = generateRoundSeed();
    match.relaySeq = [-1, -1];
    match.relayOffset = [0, 0];
    match.roundRelay = [createEmptyRelayTrack(), createEmptyRelayTrack()];
    match.roundConfirmedByOpponent = [false, false];
    delete match.pendingClaim;
    const nextRoundPayload = {
      matchId: match.id,
      round: match.round,
      levelIdx: match.levelIdx,
      seed: match.roundSeed,
      scores: { ...match.scores },
      lastWinnerSlot: winnerSlot,
    };
    this.pushToUser(match.p1.userId, 'round_start', nextRoundPayload);
    this.pushToUser(match.p2.userId, 'round_start', nextRoundPayload);
    return { accepted: true, finished: false };
  }

  async claimRoundWin(
    userId: string,
    matchId: string,
    round: number,
    onMatchFinish: OnMatchFinishFn,
    claimPos?: { x?: number; y?: number }
  ): Promise<{ accepted: boolean; finished?: boolean; pending?: boolean; disputed?: boolean }> {
    const match = this.matches.get(matchId);
    if (!match || match.status !== 'active') return { accepted: false };
    if (match.round !== round) return { accepted: false };
    const nowMs = this.now();
    const requiredMs = this.getRequiredRoundDurationMs(match.levelIdx);
    if (requiredMs > 0 && nowMs - match.roundStartedAt < requiredMs) {
      return { accepted: false };
    }

    let winnerSlot: 0 | 1;
    if (match.p1.userId === userId) winnerSlot = 0;
    else if (match.p2.userId === userId) winnerSlot = 1;
    else return { accepted: false };

    const hasClaimPos =
      typeof claimPos?.x === 'number' &&
      Number.isFinite(claimPos.x) &&
      typeof claimPos?.y === 'number' &&
      Number.isFinite(claimPos.y);
    if (hasClaimPos && !isPointNearVersusGoal(match.levelIdx, claimPos.x!, claimPos.y!)) {
      return { accepted: false };
    }

    const relayTrack = match.roundRelay[winnerSlot];
    const corroboratedByRelay = relayTrack.sawNearGoal && relayTrack.sawMoved;
    const corroboratedByOpponent = match.roundConfirmedByOpponent[winnerSlot];

    if (!corroboratedByRelay && !corroboratedByOpponent) {
      if (!hasClaimPos) {
        return { accepted: false };
      }
      if (
        match.pendingClaim &&
        match.pendingClaim.round === round &&
        match.pendingClaim.winnerSlot === winnerSlot &&
        match.pendingClaim.disputed
      ) {
        return { accepted: false, disputed: true };
      }
      match.pendingClaim = {
        round,
        winnerSlot,
        x: claimPos.x!,
        y: claimPos.y!,
        claimedAt: nowMs,
        disputed: false,
      };
      const opponentId = winnerSlot === 0 ? match.p2.userId : match.p1.userId;
      // Older tabs receive lifecycle events but no live state. They cannot
      // verify the trajectory and would dispute every point from a P2P game.
      try {
        this.latestStream(opponentId)?.send('round_verify', {
          matchId: match.id,
          round,
          winnerSlot,
          x: claimPos.x!,
          y: claimPos.y!,
        });
      } catch {
        /* The pending claim can be retried when the opponent reconnects. */
      }
      return { accepted: false, pending: true };
    }

    return this.advanceOrSettleRoundWin(match, winnerSlot, nowMs, onMatchFinish);
  }

  async confirmRoundWin(
    userId: string,
    matchId: string,
    round: number,
    winnerSlot: 0 | 1,
    confirmed: boolean,
    onMatchFinish: OnMatchFinishFn
  ): Promise<{ accepted: boolean; finished?: boolean; disputed?: boolean }> {
    const match = this.matches.get(matchId);
    if (!match || match.status !== 'active' || match.round !== round) {
      return { accepted: false };
    }
    const opponentId = winnerSlot === 0 ? match.p2.userId : match.p1.userId;
    if (userId !== opponentId) {
      return { accepted: false };
    }
    if (!confirmed) {
      if (
        match.pendingClaim &&
        match.pendingClaim.round === round &&
        match.pendingClaim.winnerSlot === winnerSlot
      ) {
        match.pendingClaim.disputed = true;
      }
      return { accepted: false, disputed: true };
    }

    match.roundConfirmedByOpponent[winnerSlot] = true;
    const nowMs = this.now();
    const claim = match.pendingClaim;
    if (
      claim &&
      claim.round === round &&
      claim.winnerSlot === winnerSlot &&
      !claim.disputed &&
      isPointNearVersusGoal(match.levelIdx, claim.x, claim.y)
    ) {
      const requiredMs = this.getRequiredRoundDurationMs(match.levelIdx);
      if (requiredMs <= 0 || nowMs - match.roundStartedAt >= requiredMs) {
        return this.advanceOrSettleRoundWin(match, winnerSlot, nowMs, onMatchFinish);
      }
    }
    return { accepted: true, finished: false };
  }

  async finishByLeave(
    userId: string,
    matchId: string | undefined,
    reason: 'forfeit' | 'disconnect',
    onMatchFinish: OnMatchFinishFn
  ): Promise<MatchFinishSummary | false> {
    const resolvedId = matchId || this.userToMatch.get(userId);
    if (!resolvedId) return false;
    const match = this.matches.get(resolvedId);
    if (!match || match.status !== 'active') return false;

    let winnerSlot: 0 | 1;
    if (match.p1.userId === userId) winnerSlot = 1;
    else if (match.p2.userId === userId) winnerSlot = 0;
    else return false;

    return this.settle(match, winnerSlot, reason, onMatchFinish);
  }

  private async settle(
    match: ActiveMatch,
    winnerSlot: 0 | 1,
    reason: MatchFinishSummary['finishReason'],
    onMatchFinish: OnMatchFinishFn
  ): Promise<MatchFinishSummary> {
    // Reserve both players until commit; a failed write can then be retried.
    match.status = 'settling';
    let ratingRes: Awaited<ReturnType<OnMatchFinishFn>>;
    try {
      ratingRes = await onMatchFinish(match, winnerSlot, reason);
    } catch (error) {
      match.status = 'active';
      match.updatedAt = this.now();
      throw error;
    }
    match.status = 'finished';
    this.matches.delete(match.id);
    for (const player of [match.p1, match.p2]) {
      if (this.userToMatch.get(player.userId) === match.id) this.userToMatch.delete(player.userId);
    }

    const summary: MatchFinishSummary = {
      matchId: match.id,
      mode: match.mode,
      ranked: ratingRes.ranked ?? (match.mode === 'queue'),
      p1Score: match.scores.p1,
      p2Score: match.scores.p2,
      winnerSlot,
      winnerUserId: winnerSlot === 0 ? match.p1.userId : match.p2.userId,
      finishReason: reason,
      ratingDelta: ratingRes.ratingDelta,
      newRating: ratingRes.newRating,
    };
    this.pushToUser(match.p1.userId, 'match_end', summary);
    this.pushToUser(match.p2.userId, 'match_end', summary);
    return summary;
  }
}
