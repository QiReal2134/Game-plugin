// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { LevelDevilController, gameSaveKey, loadLevelDevilRuntime } from '../web/views/game/levelDevilController';
import { readProgress } from '../web/views/game/progressStore';

const asset = (name: string) => readFileSync(resolve(__dirname, '../public/game/', name), 'utf8');
const levels = ['ch1', 'ch2', 'ch3', 'versus'].flatMap(name => JSON.parse(asset(`data/${name}.json`)));
const level = (fid: string) => levels.find(l => l.fid === fid);
const sound = vi.fn();
const sfx = new Proxy({ playTrapSfx: sound }, { get: (target, name) => Reflect.get(target, name) ?? (() => {}) });
const win = { LevelDevil: { sfx } };
vm.runInNewContext(asset('js/engine.js'), { window: win, Math });
// The public runtime is a classic browser script. Exercise the real engine and data here.
const runtime = { ...win.LevelDevil, LEVEL_COUNT: 254, LEVELS: levels.slice(0, 254), KEY_LEVEL_FIDS: ['1-1-4'],
  WORLDS: [], Renderer: class {} } as unknown as ConstructorParameters<typeof LevelDevilController>[0];
const Engine = runtime.GameEngine;
function tab() {
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('requestIdleCallback', () => 0);
  const onProgressMilestone = vi.fn();
  const controller = new LevelDevilController(runtime, document.createElement('canvas'), { onProgressMilestone }, 'local');
  const state = controller as unknown as {
    engine: { callbacks: { onDeath(): void; onKey(key: string): void }; winLevel(door: object, player: unknown): void } & InstanceType<typeof Engine>;
    uiState: { screen: string; twoPlayer: boolean; quickPlay: boolean };
    pendingSeconds: number;
    save: { playSeconds: number };
  };
  state.uiState.screen = 'playing';
  state.engine.loadLevel(level('1-1-1'), 0, false);
  return { controller, state, onProgressMilestone };
}
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sound.mockClear();
  document.documentElement.removeAttribute('data-motion');
  document.body.replaceChildren();
});

it('freezes 120 paused frames after death, respects live motion changes and hides local HUD controls online', async () => {
  const preference = { matches: false };
  vi.stubGlobal('matchMedia', () => preference);
  vi.stubGlobal('requestIdleCallback', () => 0);
  let frame: FrameRequestCallback;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frame = cb; return 0; });
  const canvas = document.createElement('canvas');
  canvas.tabIndex = 0;
  document.body.append(canvas);
  const ctx = new Proxy({}, { get: (target, name) => Reflect.get(target, name) ?? (() => {}) });
  Object.defineProperty(canvas, 'getContext', { value: () => ctx });
  const ld = { ...runtime, WIDTH: 528, HEIGHT: 336, VERSUS_LEVELS: levels.slice(254) };
  const random = vi.fn(() => 0.95);
  vm.runInNewContext(asset('js/renderer.js'), {
    window: { LevelDevil: ld }, Math: Object.assign(Object.create(Math), { random }), Image: class {},
  });
  const localHud = vi.spyOn(ld.Renderer.prototype as { drawLocalControls(): void }, 'drawLocalControls');
  const tick = vi.spyOn(ld.Renderer.prototype, 'tick');
  const controller = new LevelDevilController(ld, canvas);
  const { engine, uiState } = controller as unknown as {
    engine: InstanceType<typeof Engine> & { killPlayer(p: unknown): void };
    uiState: { screen: string };
  };
  uiState.screen = 'playing';
  engine.loadLevel(level('1-1-1'), 0, false);
  const update = vi.spyOn(engine, 'update');
  canvas.focus();
  const key = (code: string) => canvas.dispatchEvent(new KeyboardEvent('keydown', { code }));
  let now = performance.now();
  try {
    engine.killPlayer(engine.players[0]);
    expect(engine.shakeTime).toBeGreaterThan(0);
    key('KeyP');
    expect(engine.paused).toBe(true);
    for (let i = 0; i < 120; i++) frame!(now += 17);
    expect(tick).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(localHud).toHaveBeenCalledTimes(120);
    expect(random).not.toHaveBeenCalled();
    key('KeyM');
    expect(controller.getSaveSnapshot().muted).toBe(true);
    key('Escape');
    frame!(now += 17);
    expect(engine.shakeTime).toBe(0);
    expect(random).not.toHaveBeenCalled();
    await controller.startOnlineMatch({ matchId: 'race', mySlot: 0, round: 1, levelIdx: 0, scores: { p1: 0, p2: 0 } });
    localHud.mockClear();
    key('KeyP');
    expect(engine.paused).toBe(false);
    engine.shakeTime = 0.35;
    frame!(now += 17);
    expect(random).toHaveBeenCalledTimes(2);
    preference.matches = true;
    frame!(now += 17);
    expect(engine.shakeTime).toBe(0);
    preference.matches = false;
    document.documentElement.dataset.motion = 'reduced';
    engine.shakeTime = 0.35;
    frame!(now += 17);
    expect(engine.shakeTime).toBe(0);
    expect(random).toHaveBeenCalledTimes(2);
    expect(localHud).not.toHaveBeenCalled();
  } finally {
    controller.destroy();
  }
});

it('saves on goal before animation, preserves independent tab deltas and ignores idle exits', () => {
  const a = tab(), b = tab(), idle = tab();
  a.state.engine.winLevel({ x: 2, y: 2, h: 16, w: 16 }, a.state.engine.players[0]);
  const snapshot = () => readProgress(gameSaveKey('local'));
  expect(snapshot().completed).toEqual([0]);
  expect(a.onProgressMilestone).toHaveBeenCalledOnce();
  a.state.engine.callbacks.onKey('1-1-4');
  a.controller.toggleMute();
  for (const [i, t] of [a, b].entries()) {
    t.state.pendingSeconds += i + 1;
    t.state.save.playSeconds += i + 1;
    t.state.engine.callbacks.onDeath();
  }
  b.controller.mergeCloudSave({ completed: [1], keys: [], playSeconds: 0, totalDeaths: 0 });
  window.dispatchEvent(new Event('pagehide'));
  for (const t of [a, b, idle]) t.controller.destroy();
  expect(snapshot()).toMatchObject({ completed: [0, 1], keys: ['1-1-4'], totalDeaths: 2, playSeconds: 3, muted: true });
});

it.each(['quickPlay', 'twoPlayer'] as const)('keeps %s results out of campaign progress', mode => {
  const { controller, state, onProgressMilestone } = tab();
  state.uiState[mode] = true;
  state.engine.winLevel({ x: 2, y: 2, h: 16, w: 16 }, state.engine.players[0]);
  state.engine.callbacks.onKey('1-1-4');
  expect(controller.getSaveSnapshot().completed).toEqual([]);
  expect(onProgressMilestone).not.toHaveBeenCalled();
  controller.destroy();
});

it('restores both spawn opacities after dying inside a fade', () => {
  const engine = new Engine({} as ConstructorParameters<typeof Engine>[0]);
  engine.setTwoPlayer(true);
  engine.loadLevel(level('0-2-2'), 0, false);
  engine.countdownActive = false;
  for (const p of engine.players) Object.assign(p, { dead: true, respawnDelay: 0.01, alpha: 0, fade: { target: 0 } });
  engine.update(1 / 60);
  expect(engine.players).toHaveLength(2);
  for (const p of engine.players) expect(p).toMatchObject({ dead: false, alpha: 1, fade: null });
});

it('resolves hero 7 before trap 7, bounds both scroll directions and stops on a follow-only effect', () => {
  for (const fid of ['3-100-3', '3-100-4']) {
    const engine = new Engine({} as ConstructorParameters<typeof Engine>[0]) as InstanceType<typeof Engine> & {
      camY: number; camAutoScrollY: number; activateTrap(id: number, effect: number): void;
    };
    engine.loadLevel(level(fid), 0, false);
    const player = engine.players[0];
    for (const [index, y] of [[1, 660], [2, 440]]) {
      engine.activateTrap(0, index);
      player.y = y;
      engine.update(1 / 60);
      expect(player.y - engine.camY).toBeGreaterThanOrEqual(0);
      expect(player.y - engine.camY).toBeLessThan(324);
    }
    if (fid === '3-100-4') expect(engine.camAutoScrollY).toBe(0);
    else expect(engine.camAutoScrollY).toBeLessThan(0);
  }
});

it('plays the configured sound once on the first ball landing', () => {
  const engine = new Engine({} as ConstructorParameters<typeof Engine>[0]);
  engine.loadLevel(level('2-1-1'), 0, false);
  for (let i = 0; i < 85; i++) engine.update(1 / 60);
  expect(sound.mock.calls.filter(([id]) => id === 'thud')).toHaveLength(1);
});

it('checks all object, special and level trigger targets and rejects unsupported gravity axes', () => {
  expect(levels).toHaveLength(270);
  for (const def of levels) {
    const ids = new Set(def.triggers.map((t: { prop: { _TRIGGER_INDEX: number } }) => t.prop._TRIGGER_INDEX));
    JSON.stringify(def, (key, value) => {
      if (key.includes('triggers_to_activate') && value !== '' && value != null) {
        for (const id of String(value).split(',')) expect(ids.has(Number(id)), `${def.fid} ${key} ${id}`).toBe(true);
      }
      if (key === 'gravity_to_flip_to') expect(['north', 'south', 'none']).toContain(value);
      return value;
    });
  }
});

it('waits for runtime dependencies, then retries just the failed script before rendering', async () => {
  const scripts = () => Array.from(document.querySelectorAll<HTMLScriptElement>('script[data-ld-src]'));
  const first = loadLevelDevilRuntime();
  expect(scripts()).toHaveLength(4);
  const initial = Reflect.get(window, 'LevelDevil');
  for (const script of scripts()) script.dispatchEvent(new Event(script.src.endsWith('/engine.js') ? 'error' : 'load'));
  await expect(first).rejects.toThrow('engine.js');
  expect(scripts()).toHaveLength(3);
  const retry = loadLevelDevilRuntime();
  expect(scripts()).toHaveLength(4);
  expect(scripts().at(-1)?.src).toMatch(/engine\.js$/);
  scripts().at(-1)!.dispatchEvent(new Event('load'));
  await vi.waitFor(() => expect(scripts().at(-1)?.src).toMatch(/renderer\.js$/));
  scripts().at(-1)!.dispatchEvent(new Event('load'));
  expect(await retry).toBe(initial);
  scripts().forEach(script => script.remove());
});
