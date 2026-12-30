// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';

const key = 'campaign';
const delta = { completed: [], keys: [], unlockAll: false, deaths: 0, seconds: 0 };

async function openPage(id: number) {
  vi.resetModules();
  vi.stubGlobal('crypto', { getRandomValues: (values: Uint32Array) => values.fill(id) });
  return import('../web/views/game/progressStore');
}

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('keeps cloud floors and mute changes in write order when pages alternate without locks', async () => {
  vi.stubGlobal('navigator', {});
  const a = await openPage(90);
  const b = await openPage(89);
  a.appendProgress(key, { ...delta, cloudDeaths: 7, cloudSeconds: 50, muted: true });
  b.appendProgress(key, { ...delta, deaths: 1, seconds: 1, muted: false });
  expect(a.readProgress(key)).toMatchObject({ totalDeaths: 8, playSeconds: 51, muted: false });
  b.appendProgress(key, { ...delta, deaths: 2, seconds: 3 });
  expect(localStorage.length).toBe(2);
  a.appendProgress(key, { ...delta, cloudDeaths: 11, cloudSeconds: 60, muted: true });
  expect(b.readProgress(key)).toMatchObject({ totalDeaths: 11, playSeconds: 60, muted: true });
});

it('replays legacy journals once and compacts them when locks become available', async () => {
  vi.stubGlobal('navigator', {});
  const page = await openPage(20);
  const applied = `${key}:pending:10-10`;
  localStorage.setItem(key, JSON.stringify({ totalDeaths: 2, applied: [applied] }));
  localStorage.setItem(applied, JSON.stringify({ ...delta, deaths: 2 }));
  localStorage.setItem(`${key}:pending:90-90`, JSON.stringify({ ...delta, deaths: 1, muted: true }));
  localStorage.setItem(`${key}:pending:1700000000000-00000000-81-81`, JSON.stringify({ ...delta, seconds: 3 }));
  page.appendProgress(key, { ...delta, deaths: 2, muted: false });
  expect(page.readProgress(key)).toMatchObject({ totalDeaths: 5, playSeconds: 3, muted: false });

  vi.stubGlobal('navigator', { locks: { request: async (_key: string, run: () => void) => run() } });
  page.appendProgress(key, { ...delta, deaths: 1 });
  expect(localStorage.length).toBe(1);
  expect(page.readProgress(key)).toMatchObject({ totalDeaths: 6, playSeconds: 3, muted: false });
});
