import { createHash } from 'node:crypto';

type Appender = { appendEntry?: (customType: string, data?: unknown) => void };

/**
 * An extension that persists a cumulative snapshot on every change would otherwise append the whole
 * state again for a save that changed nothing (a repeated event, or only a clock reading). The
 * session file is append-only and restore reads the last snapshot, so an equal one is dead weight.
 * `ticking` names the fields (at any depth) that only advance with time: they never make a save
 * count as changed, and `flush` writes their latest values when the session ends or switches.
 */
export function createSnapshotWriter(entry: string, ticking: readonly string[] = []) {
  const clock = new Set(ticking);
  const digest = (data: unknown, ignore: ReadonlySet<string>) => createHash('sha256').update(JSON.stringify(data, (key, value) =>
    ignore.has(key) ? undefined : value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : value) ?? '').digest('hex');
  const none: ReadonlySet<string> = new Set();
  let stable: string | undefined, exact: string | undefined;
  const append = (pi: Appender, data: unknown) => {
    // A host that cannot append yet has written nothing: remembering the snapshot would skip its first real save.
    if (typeof pi.appendEntry !== 'function') return;
    pi.appendEntry(entry, data);
    stable = digest(data, clock); exact = digest(data, none);
  };
  return {
    /** Appends `data` unless it equals the last appended snapshot apart from clock fields. A failed append is rethrown and remembers nothing, so a retry appends. */
    write(pi: Appender, data: unknown): boolean {
      if (stable !== undefined && digest(data, clock) === stable) return false;
      append(pi, data);
      return true;
    },
    /** Appends `data` when any field, clock fields included, differs from the last appended snapshot. */
    flush(pi: Appender, data: unknown): boolean {
      if (exact !== undefined && digest(data, none) === exact) return false;
      append(pi, data);
      return true;
    },
    /** The next snapshot belongs to another session file or branch: nothing written so far counts. */
    reset(): void { stable = exact = undefined; },
  };
}
