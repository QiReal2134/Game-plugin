// @vitest-environment jsdom
import { createApp, nextTick, type App } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import GameView from '../web/views/game/GameView.vue';

const game = vi.hoisted(() => ({
  leave: vi.fn(), status: vi.fn(), queue: vi.fn(), confirm: vi.fn(), local: vi.fn(), cancel: vi.fn(),
  start: vi.fn(), finish: vi.fn(), map: vi.fn(), observedGoal: vi.fn(() => false),
}));
vi.mock('@web/stores/auth', () => ({ useAuthStore: () => ({ currentUid: 'local', isLoggedIn: true }) }));
vi.mock('@web/stores/site', () => ({ useSiteStore: () => ({ config: { plugins: { game: true } }, notify() {} }) }));
vi.mock('@web/components/AvatarBadge.vue', () => ({ default: {} }));
vi.mock('@web/components/IconSvg.vue', () => ({ default: { render: () => null } }));
vi.mock('../web/game-api', () => ({
  gameApi: {
    getGameLeaderboard: async () => ({ items: [], myStats: null, lobby: { queuedCount: 0, activeMatches: 0 } }),
    getGameProgress: async () => ({ completed: [], keys: [], totalDeaths: 0, playSeconds: 0 }),
    getGameMatchStatus: game.status, leaveGameMatch: game.leave, joinGameQueue: game.queue,
    cancelGameQueue: async () => game.cancel(),
    confirmGameRoundWin: game.confirm,
  },
}));
vi.mock('../web/views/game/levelDevilController', () => ({
  loadLevelDevilRuntime: async () => ({}),
  LevelDevilController: class {
    startOnlineMatch = game.start;
    startLocalVersus = game.local;
    finishOnlineMatch = game.finish;
    returnToMap = game.map;
    hasObservedRemoteGoal = game.observedGoal;
    hasLegacySave() { return false; }
    mergeCloudSave(save: unknown) { return save; }
    setOnlineRelayMode() {}
    destroy() {}
  },
}));

const match = {
  matchId: 'first', mySlot: 0, round: 1, levelIdx: 2, scores: { p1: 0, p2: 0 },
  p1: { name: 'A' }, p2: { name: 'B' }, winScore: 5,
};
const summary = {
  matchId: match.matchId, winnerSlot: 1, p1Score: 0, p2Score: 1,
  ratingDelta: { p1: -1, p2: 1 }, finishReason: 'forfeit',
};
let app: App;
async function mount() {
  let stream: EventTarget;
  vi.stubGlobal('EventSource', class extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() { super(); stream = this; }
    close() {}
  });
  app = createApp(GameView);
  app.mount(document.body.appendChild(document.createElement('main')));
  await nextTick();
  return async (name: string, data: unknown) => {
    stream.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(data) }));
    await nextTick();
  };
}
function button(text: string) {
  const node = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === text);
  if (!node) throw new Error(`Missing button ${text}`);
  return node;
}
afterEach(() => {
  app.unmount();
  vi.useRealTimers();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('restores queue and room snapshots and clears expired room codes on reconnect', async () => {
  const emit = await mount();
  await emit('queue_status', { state: 'queued', queuedCount: 2 });
  expect(button('匹配中… 取消')).toBeTruthy();
  expect(document.body.textContent).toContain('排队 2');
  await emit('room_waiting', { code: 'ABCDEF' });
  expect(document.body.textContent).toContain('ABCDEF');
  expect(button('取消房间')).toBeTruthy();
  await emit('connected', { ok: true });
  expect(document.body.textContent).not.toContain('ABCDEF');
  expect(button('在线匹配')).toBeTruthy();
  await emit('room_waiting', { code: 'NEW123' });
  await emit('room_expired', { code: 'ABCDEF' });
  expect(document.body.textContent).toContain('NEW123');
  await emit('room_expired', { code: 'NEW123' });
  expect(button('创建房间')).toBeTruthy();
});

it('does not start local play while online cancellation is unconfirmed or a match has arrived', async () => {
  const emit = await mount();
  await emit('queue_status', { state: 'queued', queuedCount: 1 });
  game.cancel.mockRejectedValueOnce(new Error('offline'));
  button('本地双人').click();
  await nextTick();
  await vi.waitFor(() => expect(button('匹配中… 取消').disabled).toBe(false));
  expect(game.local).not.toHaveBeenCalled();
  let resolve!: (value: unknown) => void;
  game.cancel.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  button('本地双人').click();
  await nextTick();
  expect(button('本地双人').disabled).toBe(true);
  await emit('match_found', match);
  resolve({ cancelled: true });
  await nextTick();
  await nextTick();
  expect(game.start).toHaveBeenCalledOnce();
  expect(game.local).not.toHaveBeenCalled();
});

it('reconnects a terminally closed stream during an active match and resumes the next round', async () => {
  vi.useFakeTimers();
  const streams: Array<EventTarget & { readyState: number }> = [];
  vi.stubGlobal('EventSource', class extends EventTarget {
    static CLOSED = 2;
    readyState = 1;
    constructor() { super(); streams.push(this); }
    close() { this.readyState = 2; }
  });
  app = createApp(GameView);
  app.mount(document.body.appendChild(document.createElement('main')));
  await nextTick();
  const found = (round: number) => new MessageEvent('match_found', { data: JSON.stringify({ ...match, round }) });
  streams[0]!.dispatchEvent(found(1));
  streams[0]!.readyState = 2;
  streams[0]!.dispatchEvent(new Event('error'));
  await vi.advanceTimersByTimeAsync(3000);
  expect(streams).toHaveLength(2);
  streams[0]!.dispatchEvent(found(42));
  streams[1]!.dispatchEvent(found(2));
  expect(game.start).toHaveBeenCalledTimes(2);
  expect(game.start).toHaveBeenLastCalledWith(expect.objectContaining({ round: 2 }));
});

it.each([
  [null, '退出状态未确认'],
  [{ status: 'active', matchId: 'first' }, '退出失败，对局仍在进行'],
  [{ status: 'settling', matchId: 'first' }, '对局正在结算'],
] as const)('keeps the game and retry action after an unconfirmed leave (%o)', async (status, message) => {
  const emit = await mount();
  expect(document.body.textContent).toContain('重开：R');
  await emit('match_found', match);
  expect(document.body.textContent).not.toMatch(/重开：|暂停：|返回地图|本地双人/);
  const leave = button('认输退出');
  expect(leave.closest('.game-stage-wrap')).toBe(button('退出全屏').closest('.game-stage-wrap'));
  if (status) {
    game.leave.mockResolvedValueOnce({ forfeited: false });
    game.status.mockResolvedValueOnce(status);
  } else {
    game.leave.mockRejectedValueOnce(new Error('offline'));
    game.status.mockRejectedValueOnce(new Error('offline'));
  }
  leave.click();
  leave.click();
  await nextTick();
  expect(button('退出中…').disabled).toBe(true);
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toBe(message));
  expect(game.leave).toHaveBeenCalledExactlyOnceWith('first');
  expect(game.finish).not.toHaveBeenCalled();
  expect(game.map).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(document.querySelector('canvas'));
  game.leave.mockRejectedValueOnce(new Error('response lost'));
  game.status.mockResolvedValueOnce({ status: 'idle', matchId: null });
  button('重试认输').click();
  await vi.waitFor(() => expect(game.map).toHaveBeenCalledOnce());
  expect(document.body.textContent).toContain('返回地图');
});

it('settles once when the event arrives before HTTP and ignores late responses during the next match', async () => {
  const emit = await mount();
  await emit('match_found', match);
  let resolve!: (value: unknown) => void;
  game.leave.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  button('认输退出').click();
  await emit('match_end', summary);
  await emit('match_found', { ...match, matchId: 'second' });
  resolve({ forfeited: true, summary });
  await emit('match_end', summary);
  expect(game.finish).toHaveBeenCalledExactlyOnceWith(1, { p1: 0, p2: 1 });
  expect(game.map).not.toHaveBeenCalled();
  expect(button('认输退出').disabled).toBe(false);
});

it('does not reopen a finished match when the matchmaking response was delayed', async () => {
  const emit = await mount();
  let resolve!: (value: unknown) => void;
  game.queue.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  button('在线匹配').click();
  await vi.waitFor(() => expect(game.queue).toHaveBeenCalledOnce());
  await emit('match_found', match);
  game.leave.mockResolvedValueOnce({ forfeited: true, summary });
  button('认输退出').click();
  await vi.waitFor(() => expect(game.finish).toHaveBeenCalledOnce());
  resolve({ status: 'matched', match, queuedCount: 0 });
  await nextTick();
  await nextTick();
  expect(game.start).toHaveBeenCalledOnce();
  expect(document.body.textContent).toContain('对局结束');
});

it('recovers from a CLOSED EventSource error without hanging 8s on subsequent matchmaking (PLG-FE-1)', async () => {
  const streams: Array<EventTarget & { readyState: number; close: ReturnType<typeof vi.fn> }> = [];
  vi.stubGlobal('EventSource', class extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    readyState = 1;
    close = vi.fn(() => { this.readyState = 2; });
    constructor() {
      super();
      streams.push(this);
    }
  });
  app = createApp(GameView);
  app.mount(document.body.appendChild(document.createElement('main')));
  await nextTick();
  await nextTick();
  expect(streams).toHaveLength(1);

  // Simulate terminal HTTP error transitioning initial EventSource to CLOSED
  streams[0]!.readyState = 2;
  streams[0]!.dispatchEvent(new Event('error'));
  await nextTick();

  // Clicking 在线匹配 should create a brand new EventSource and join immediately
  game.queue.mockResolvedValueOnce({ status: 'queued', queuedCount: 1 });
  button('在线匹配').click();
  await vi.waitFor(() => expect(game.queue).toHaveBeenCalledOnce());
  expect(streams).toHaveLength(2);
  expect(button('匹配中… 取消')).toBeTruthy();
});

it('rejects waitForStream immediately when a newly opened EventSource is already CLOSED (PLG-FE-1)', async () => {
  vi.useFakeTimers();
  try {
    let created = 0;
    vi.stubGlobal('EventSource', class extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSED = 2;
      readyState = 2;
      close() { this.readyState = 2; }
      constructor() {
        super();
        created++;
      }
    });
    app = createApp(GameView);
    app.mount(document.body.appendChild(document.createElement('main')));
    for (let i = 0; i < 4; i++) {
      await Promise.resolve();
      await nextTick();
    }
    expect(created).toBe(1);

    button('在线匹配').click();
    for (let i = 0; i < 4; i++) {
      await Promise.resolve();
      await nextTick();
    }
    // Should replace the dead stream and fail fast without needing 8000ms timer advance
    expect(created).toBe(2);
    expect(game.queue).not.toHaveBeenCalled();
    expect(button('在线匹配').disabled).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('responds to round_verify SSE events using observed remote goal state (PLG-BE-1)', async () => {
  const emit = await mount();
  game.confirm.mockResolvedValue({ accepted: true });
  await emit('match_found', match);

  game.observedGoal.mockReturnValueOnce(false);
  await emit('round_verify', { matchId: match.matchId, round: 1, winnerSlot: 1 });
  expect(game.confirm).toHaveBeenLastCalledWith({
    matchId: match.matchId,
    round: 1,
    winnerSlot: 1,
    confirmed: false,
  });

  game.observedGoal.mockReturnValueOnce(true);
  await emit('round_verify', { matchId: match.matchId, round: 1, winnerSlot: 1 });
  expect(game.confirm).toHaveBeenLastCalledWith({
    matchId: match.matchId,
    round: 1,
    winnerSlot: 1,
    confirmed: true,
  });
});
