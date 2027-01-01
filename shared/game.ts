/* ==========================================================================
   Game Schemas · Level Devil 存档同步 / 排行榜 / 在线双人匹配与状态同步
   ========================================================================== */

import { z } from 'zod';

export const GAME_LEVEL_COUNT = 254;
export const GAME_VERSUS_RACE_COUNT = 14;
export const GAME_VERSUS_WIN_SCORE = 5;

export const GAME_KEY_LEVEL_FIDS = [
  '1-1-4',
  '1-4-5',
  '1-7-5',
  '1-13-1',
  '1-15-5',
  '2-1-5',
  '2-2-3',
  '2-2-5',
  '2-4-3',
  '2-6-4',
  '2-7-2',
  '2-8-2',
  '2-9-1',
  '2-10-2',
  '2-11-3',
] as const;

export const GAME_KEY_LEVEL_FID_SET: ReadonlySet<string> = new Set(GAME_KEY_LEVEL_FIDS);

export interface VersusDoorSpec {
  cx: number;
  cy: number;
  moveX?: number;
}

export interface VersusLevelSpec {
  fid: string;
  spawns: readonly [{ x: number; y: number }, { x: number; y: number }];
  doors: readonly VersusDoorSpec[];
  minDurationMs: number;
}

// Derived directly from public/game/data/versus.json (14 race stages) and engine.js physics:
// each round has a 3-2-1 countdown (1.65s), travel from spawn to door (max_speed ~81.4 px/s),
// plus winTimer (0.52s). Conservative minimums guarantee zero false rejections while blocking
// instant blind-POST win spoofing.
export const GAME_VERSUS_LEVEL_SPECS: readonly VersusLevelSpec[] = [
  { fid: '0-1-1', spawns: [{ x: 100.8, y: 147.2 }, { x: 420.8, y: 147.2 }], doors: [{ cx: 264, cy: 72 }], minDurationMs: 2600 },
  { fid: '0-1-2', spawns: [{ x: 68.8, y: 147.2 }, { x: 84.8, y: 147.2 }], doors: [{ cx: 456, cy: 152 }], minDurationMs: 3600 },
  { fid: '0-1-3', spawns: [{ x: 68.8, y: 147.2 }, { x: 68.8, y: 99.2 }], doors: [{ cx: 104, cy: 56 }], minDurationMs: 2200 },
  { fid: '0-1-4', spawns: [{ x: 452.8, y: 35.2 }, { x: 452.8, y: 83.2 }], doors: [{ cx: 72, cy: 120 }], minDurationMs: 3600 },
  { fid: '0-1-5', spawns: [{ x: 100.8, y: 147.2 }, { x: 420.8, y: 147.2 }], doors: [{ cx: 456, cy: 56, moveX: 16 }, { cx: 56, cy: 56, moveX: 16 }], minDurationMs: 2400 },
  { fid: '0-1-6', spawns: [{ x: 116.8, y: 19.2 }, { x: 132.8, y: 19.2 }], doors: [{ cx: 408, cy: 168 }], minDurationMs: 3200 },
  { fid: '0-1-7', spawns: [{ x: 100.8, y: 51.2 }, { x: 100.8, y: 147.2 }], doors: [{ cx: 456, cy: 120 }], minDurationMs: 3500 },
  { fid: '0-2-1', spawns: [{ x: 196.8, y: 147.2 }, { x: 324.8, y: 147.2 }], doors: [{ cx: 264, cy: 40 }], minDurationMs: 2400 },
  { fid: '0-2-2', spawns: [{ x: 68.8, y: 147.2 }, { x: 68.8, y: 125.2 }], doors: [{ cx: 456, cy: 152 }], minDurationMs: 3600 },
  { fid: '0-2-3', spawns: [{ x: 84.8, y: 51.2 }, { x: 436.8, y: 51.2 }], doors: [{ cx: 264, cy: 152 }], minDurationMs: 2600 },
  { fid: '0-2-4', spawns: [{ x: 68.8, y: 35.2 }, { x: 452.8, y: 35.2 }], doors: [{ cx: 264, cy: 168 }], minDurationMs: 2800 },
  { fid: '0-2-5', spawns: [{ x: 68.8, y: 83.2 }, { x: 68.8, y: 35.2 }], doors: [{ cx: 456, cy: 120 }], minDurationMs: 3600 },
  { fid: '0-2-6', spawns: [{ x: 68.8, y: 163.2 }, { x: 452.8, y: 163.2 }], doors: [{ cx: 264, cy: 40 }], minDurationMs: 2800 },
  { fid: '0-2-7', spawns: [{ x: 68.8, y: 51.2 }, { x: 68.8, y: 27.2 }], doors: [{ cx: 456, cy: 152 }], minDurationMs: 3600 },
];

export function getVersusLevelSpec(levelIdx: number): VersusLevelSpec {
  const safeIdx = Math.abs(Math.trunc(levelIdx)) % GAME_VERSUS_LEVEL_SPECS.length;
  return GAME_VERSUS_LEVEL_SPECS[safeIdx]!;
}

/**
 * Checks whether player top-left coordinates (x, y) are within valid contact
 * proximity of any goal door in the specified versus race stage.
 */
export function isPointNearVersusGoal(
  levelIdx: number,
  x: number,
  y: number,
  extraPadding = 0
): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const spec = getVersusLevelSpec(levelIdx);
  // Player hitbox is ~10x12 (center at x+5, y+6); door is 16x16.
  const px = x + 5;
  const py = y + 6;
  const baseRadius = 28 + Math.max(0, extraPadding);
  return spec.doors.some(
    (door) =>
      Math.abs(px - door.cx) <= baseRadius + (door.moveX ?? 0) &&
      Math.abs(py - door.cy) <= baseRadius
  );
}

export type GameMatchMode = 'queue' | 'room';

export interface MatchFinishSummary {
  matchId: string;
  mode: GameMatchMode;
  ranked: boolean;
  p1Score: number;
  p2Score: number;
  winnerSlot: 0 | 1;
  winnerUserId: string;
  finishReason: 'score' | 'forfeit' | 'disconnect';
  ratingDelta: { p1: number; p2: number };
  newRating: { p1: number; p2: number };
}

export type GameMatchStatus =
  | { status: 'idle'; matchId: null }
  | { status: 'active' | 'settling'; matchId: string };

export const gameLeaderboardQuerySchema = z.object({
  mode: z.enum(['campaign', 'versus']).default('campaign'),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

export const gameProgressSyncSchema = z.object({
  completed: z
    .array(z.number().int().min(0).max(GAME_LEVEL_COUNT - 1))
    .max(GAME_LEVEL_COUNT)
    .default([]),
  keys: z
    .array(z.enum(GAME_KEY_LEVEL_FIDS))
    .max(GAME_KEY_LEVEL_FIDS.length)
    .default([]),
  totalDeaths: z.number().int().min(0).max(1_000_000).default(0),
  playSeconds: z.number().min(0).max(10_000_000).default(0),
});

export const gameJoinRoomSchema = z.object({
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{4,8}$/, '房间码格式无效'),
});

const peerIds = z.object({
  matchId: z.string().min(1).max(64),
  sessionId: z.string().min(1).max(64),
});

// Older clients only exchange SDP. With mutual support, late candidates for
// the single data channel can follow it in bounded batches.
export const gameMatchSignalSchema = z.discriminatedUnion('type', [
  peerIds.extend({
    type: z.enum(['offer', 'answer']),
    sdp: z.string().min(1).max(16_384),
  }),
  peerIds.extend({
    type: z.literal('ice'),
    candidates: z.array(z.string().max(1024).regex(/^candidate:[^\r\n]+$/)).min(1).max(16),
  }),
]);

export type GameMatchSignal = z.infer<typeof gameMatchSignalSchema>;

export const gameMatchPeerRestartSchema = z.object({
  matchId: z.string().trim().min(1).max(64),
  sessionId: peerIds.shape.sessionId.optional(),
});

export interface GamePeerSession {
  matchId: string;
  sessionId: string;
  stunUrls: string[];
  trickleIce?: boolean;
  /** Optional TURN URLs and credentials supplied by the deployment. */
  turnUrls?: string[];
  turnUsername?: string;
  turnCredential?: string;
}

export const gameMatchStateSyncSchema = z.object({
  matchId: z.string().trim().min(1).max(64),
  round: z.number().int().min(1).max(99),
  x: z.number().finite().min(-2000).max(5000),
  y: z.number().finite().min(-2000).max(5000),
  vx: z.number().finite().min(-5000).max(5000).default(0),
  vy: z.number().finite().min(-5000).max(5000).default(0),
  facing: z.union([z.literal(-1), z.literal(1)]).default(1),
  dead: z.boolean().default(false),
  respawnDelay: z.number().finite().min(0).max(10).default(0),
  inputs: z.object({
    left: z.boolean().default(false),
    right: z.boolean().default(false),
    jump: z.boolean().default(false),
    down: z.boolean().default(false),
  }),
});

export type GameMatchState = z.infer<typeof gameMatchStateSyncSchema>;

export const gameMatchRoundWinSchema = z.object({
  matchId: z.string().trim().min(1).max(64),
  round: z.number().int().min(1).max(99),
  x: z.number().finite().min(-2000).max(5000).optional(),
  y: z.number().finite().min(-2000).max(5000).optional(),
});

export const gameMatchRoundConfirmSchema = z.object({
  matchId: z.string().trim().min(1).max(64),
  round: z.number().int().min(1).max(99),
  winnerSlot: z.union([z.literal(0), z.literal(1)]),
  confirmed: z.boolean(),
});

export const gameMatchLeaveSchema = z.object({
  matchId: z.string().trim().min(1).max(64).optional(),
});
