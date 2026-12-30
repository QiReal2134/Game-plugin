import type { LevelDevilSave } from './levelDevilController';

// Each page appends its own changes synchronously, including during pagehide.
// A Web Lock serializes compaction. A reload can read pending changes before it runs.
type Change = {
  completed: number[];
  keys: string[];
  unlockAll: boolean;
  deaths: number;
  seconds: number;
  cloudDeaths?: number;
  cloudSeconds?: number;
  muted?: boolean;
};

type Snapshot = LevelDevilSave & { applied?: string[] };
const pendingPrefix = (key: string) => `${key}:pending:`;

function collect(key: string) {
  const storage = window.localStorage;
  const prefix = pendingPrefix(key);
  const raw = storage.getItem(key);
  const base: Partial<Snapshot> = raw ? JSON.parse(raw) : {};
  if (!base || typeof base !== 'object' || Array.isArray(base)) throw new Error('Invalid save');
  const names = Object.keys(storage).filter(name => name.startsWith(prefix)).sort();
  const applied = new Set(base.applied ?? []);
  for (const name of names) {
    if (applied.has(name)) continue;
    const value = storage.getItem(name);
    if (!value) continue;
    const change: Change = JSON.parse(value);
    base.completed = [...new Set([...(base.completed ?? []), ...change.completed])].sort((a, b) => a - b);
    base.keys = [...new Set([...(base.keys ?? []), ...change.keys])];
    base.unlockAll ||= change.unlockAll;
    base.totalDeaths = Math.max((base.totalDeaths || 0) + change.deaths, change.cloudDeaths ?? 0);
    base.playSeconds = Math.max((base.playSeconds || 0) + change.seconds, change.cloudSeconds ?? 0);
    if (typeof change.muted === 'boolean') base.muted = change.muted;
    base.version = 4;
  }
  // A different tab may have just compacted the entries while we were reading.
  if (storage.getItem(key) !== raw) return null;
  return { base, names };
}

function compact(key: string) {
  const result = collect(key);
  if (!result?.names.length) return;
  const { base, names } = result;
  // Publish the applied IDs alongside the counters before deleting any journal entries.
  window.localStorage.setItem(key, JSON.stringify({ ...base, applied: names }));
  for (const name of names) window.localStorage.removeItem(name);
  delete base.applied;
  window.localStorage.setItem(key, JSON.stringify(base));
}

function scheduleCompaction(key: string) {
  if (navigator.locks) {
    void navigator.locks.request(key, () => compact(key)).catch(() => { /* retry on next load */ });
  }
}

export function readProgress(key: string): Partial<LevelDevilSave> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const result = collect(key);
    if (!result) continue;
    if (result.names.length) scheduleCompaction(key);
    return result.base;
  }
  throw new Error('Save changed during read');
}

const pageId = crypto.getRandomValues(new Uint32Array(2)).join('-');
let sequence = 0;
export function appendProgress(key: string, change: Change) {
  // Old keys begin with a timestamp or a random page ID. Replay those first,
  // then order new writes after the latest visible record, even within one ms.
  const prefix = `${pendingPrefix(key)}v2:`;
  const last = Object.keys(window.localStorage).filter(name => name.startsWith(prefix)).sort().at(-1);
  const latest = last ? Number(last.slice(prefix.length, last.lastIndexOf(':'))) : 0;
  // Compaction may have just removed this page's previous ID from storage.
  sequence = Math.max(sequence, latest) + 1;
  let name = `${prefix}${String(sequence).padStart(16, '0')}:${pageId}`;

  // Only combine consecutive writes from this page. A new record after a
  // different page preserves the order of cloud counter floors and mute changes.
  if (!navigator.locks && last?.endsWith(`:${pageId}`)) {
    const raw = window.localStorage.getItem(last);
    if (raw) {
      name = last;
      const previous: Change = JSON.parse(raw);
      change.completed = [...new Set([...previous.completed, ...change.completed])];
      change.keys = [...new Set([...previous.keys, ...change.keys])];
      change.unlockAll ||= previous.unlockAll;
      change.cloudDeaths = Math.max((previous.cloudDeaths ?? 0) + change.deaths, change.cloudDeaths ?? 0);
      change.cloudSeconds = Math.max((previous.cloudSeconds ?? 0) + change.seconds, change.cloudSeconds ?? 0);
      change.deaths += previous.deaths;
      change.seconds += previous.seconds;
      change.muted ??= previous.muted;
    }
  }
  window.localStorage.setItem(name, JSON.stringify(change));
  try { scheduleCompaction(key); } catch { /* already durable, retry on next load */ }
}
