import { apiRequest } from '@web/api/client';
import type { UserRole } from '@shared/permissions';
import type { GameMatchSignal, GameMatchState, GameMatchStatus, MatchFinishSummary } from '../shared/game';

export const gameApi = {
  /* -------- Game: Level Devil Leaderboard & Online 2P Matchmaking -------- */
  getGameLeaderboard: (mode: 'campaign' | 'versus' = 'campaign', limit = 30) =>
    apiRequest<{
      mode: 'campaign' | 'versus';
      totalLevels: number;
      items: Array<{
        rank: number;
        userId: string;
        name: string;
        avatarUrl: string | null;
        role: UserRole;
        level: number;
        nameColor: string;
        isVerified: boolean;
        completedCount: number;
        keysCount: number;
        totalDeaths: number;
        playSeconds: number;
        versusWins: number;
        versusLosses: number;
        versusRating: number;
        updatedAt: string;
      }>;
      myStats: {
        rank: number | null;
        completedCount: number;
        keysCount: number;
        totalDeaths: number;
        playSeconds: number;
        versusWins: number;
        versusLosses: number;
        versusRating: number;
      } | null;
      lobby: {
        queuedCount: number;
        activeMatches: number;
        waitingRooms: number;
      };
    }>('/api/game/leaderboard', { query: { mode, limit }, fresh: true }),

  getGameLobby: () =>
    apiRequest<{
      queuedCount: number;
      activeMatches: number;
      waitingRooms: number;
      recentMatches: Array<{
        id: string;
        p1UserId: string;
        p1Name: string;
        p2UserId: string;
        p2Name: string;
        p1Score: number;
        p2Score: number;
        winnerUserId: string | null;
        finishReason: string;
        createdAt: string;
      }>;
    }>('/api/game/lobby', { fresh: true }),

  getGameProgress: () =>
    apiRequest<{
      completed: number[];
      keys: string[];
      totalDeaths: number;
      playSeconds: number;
      versusWins: number;
      versusLosses: number;
      versusRating: number;
    }>('/api/game/progress', { fresh: true }),

  syncGameProgress: (payload: {
    completed: number[];
    keys: string[];
    totalDeaths: number;
    playSeconds: number;
  }) =>
    apiRequest<{
      completed: number[];
      keys: string[];
      completedCount: number;
      keysCount: number;
      totalDeaths: number;
      playSeconds: number;
    }>('/api/game/progress', { method: 'POST', body: payload }),

  joinGameQueue: () =>
    apiRequest<{
      status: 'matched' | 'queued';
      queuedCount: number;
      match?: {
        matchId: string;
        mode?: 'queue' | 'room';
        mySlot: 0 | 1;
        p1: { userId: string; name: string; avatarUrl: string | null; rating: number };
        p2: { userId: string; name: string; avatarUrl: string | null; rating: number };
        scores: { p1: number; p2: number };
        round: number;
        levelIdx: number;
        seed?: number;
        winScore: number;
      };
    }>('/api/game/match/queue', { method: 'POST', body: {} }),

  cancelGameQueue: () =>
    apiRequest<{ cancelled: boolean }>('/api/game/match/queue/cancel', { method: 'POST', body: {} }),

  createGameRoom: () =>
    apiRequest<{ code: string }>('/api/game/match/room', { method: 'POST', body: {} }),

  joinGameRoom: (code: string) =>
    apiRequest<{
      match: {
        matchId: string;
        mode?: 'queue' | 'room';
        mySlot: 0 | 1;
        p1: { userId: string; name: string; avatarUrl: string | null; rating: number };
        p2: { userId: string; name: string; avatarUrl: string | null; rating: number };
        scores: { p1: number; p2: number };
        round: number;
        levelIdx: number;
        seed?: number;
        winScore: number;
      };
    }>('/api/game/match/room/join', { method: 'POST', body: { code } }),

  signalGameMatch: (payload: GameMatchSignal) =>
    apiRequest<{ ok: boolean }>('/api/game/match/signal', { method: 'POST', body: payload }),

  restartGameMatchPeer: (payload: { matchId: string; sessionId?: string }) =>
    apiRequest<{ ok: boolean }>('/api/game/match/peer/restart', { method: 'POST', body: payload }),

  syncGameMatchState: (payload: GameMatchState) =>
    apiRequest<{ ok: boolean }>('/api/game/match/sync', { method: 'POST', body: payload }),

  claimGameRoundWin: (payload: { matchId: string; round: number; x?: number; y?: number }) =>
    apiRequest<{ accepted: boolean; finished?: boolean; pending?: boolean; disputed?: boolean }>(
      '/api/game/match/round-win',
      {
        method: 'POST',
        body: payload,
      }
    ),

  confirmGameRoundWin: (payload: {
    matchId: string;
    round: number;
    winnerSlot: 0 | 1;
    confirmed: boolean;
  }) =>
    apiRequest<{ accepted: boolean; finished?: boolean; disputed?: boolean }>(
      '/api/game/match/round-confirm',
      {
        method: 'POST',
        body: payload,
      }
    ),

  getGameMatchStatus: () =>
    apiRequest<GameMatchStatus>('/api/game/match/status', { fresh: true, timeoutMs: 5000 }),

  leaveGameMatch: (matchId?: string) =>
    apiRequest<{ forfeited: boolean; summary?: MatchFinishSummary }>('/api/game/match/leave', {
      method: 'POST',
      body: matchId ? { matchId } : {},
    }),
};
