import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/** "Already delivered" marks: a message pdi sends again, or a Slack event repeated, is not sent twice. */
export interface Marks {
  has(key: string): boolean;
  add(key: string): void;
}

/** How long a mark is kept: pdi stops retrying a delivery long before that. */
export const KEEP_DAYS = 14;
/** The in-memory marks keep at most this many, the oldest dropped first. */
export const MEMORY_LIMIT = 50_000;

/** Marks in this process only: forgotten at restart and unknown to another replica (without DI_CHANNELS_STATE_DIR). */
export function memoryMarks(limit = MEMORY_LIMIT): Marks {
  const keys = new Set<string>();
  return {
    has: (key) => keys.has(key),
    add: (key) => {
      keys.delete(key);
      keys.add(key);
      for (const oldest of keys) {
        if (keys.size <= limit) break;
        keys.delete(oldest);
      }
    },
  };
}

export interface FileMarks extends Marks {
  /** Removes marks older than KEEP_DAYS; returns how many. */
  sweep(): number;
}

/**
 * Marks as empty files in a directory every replica mounts (DI_CHANNELS_STATE_DIR): they survive a restart and are
 * shared. A file is named by the SHA-256 of its key, so no id is written in the clear. A failing disk never stops a
 * delivery: `has` answers false (a duplicate rather than a lost message) and the error is logged.
 */
export function fileMarks(dir: string, deps: { now: () => Date; log: (msg: string) => void }, keepDays = KEEP_DAYS): FileMarks {
  const path = (key: string) => join(dir, createHash('sha256').update(key).digest('hex'));
  return {
    has: (key) => {
      try {
        return existsSync(path(key));
      } catch (e) {
        deps.log(`marks: cannot read: ${e instanceof Error ? e.message : 'unknown error'}`);
        return false;
      }
    },
    add: (key) => {
      try {
        writeFileSync(path(key), '');
      } catch (e) {
        deps.log(`marks: cannot write: ${e instanceof Error ? e.message : 'unknown error'}`);
      }
    },
    sweep: () => {
      const before = deps.now().getTime() - keepDays * 86_400_000;
      let removed = 0;
      for (const name of readdirSync(dir)) {
        if (!/^[0-9a-f]{64}$/.test(name)) continue;
        try {
          if (statSync(join(dir, name)).mtimeMs < before) {
            unlinkSync(join(dir, name));
            removed++;
          }
        } catch {
          // removed meanwhile by another replica
        }
      }
      return removed;
    },
  };
}

/** The state directory, created when missing; stops the start with its name when it cannot be written. */
export function stateDir(raw: string): string {
  const dir = raw.trim();
  try {
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, `.probe-${process.pid}`);
    writeFileSync(probe, '');
    unlinkSync(probe);
  } catch {
    throw new Error(`DI_CHANNELS_STATE_DIR (${dir}) cannot be written`);
  }
  return dir;
}
