import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, utimesSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileMarks, memoryMarks, stateDir, KEEP_DAYS } from '../src/marks.ts';

const dirs: string[] = [];
const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), 'di-channels-marks-'));
  dirs.push(d);
  return d;
};
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const NOW = new Date('2026-12-07T10:00:00Z');

describe('delivery marks', () => {
  it('in memory: keeps at most the limit, the oldest dropped first', () => {
    const m = memoryMarks(2);
    m.add('a');
    m.add('b');
    m.add('c');
    assert.deepEqual(['a', 'b', 'c'].map((k) => m.has(k)), [false, true, true]);
  });

  it('in a directory: a second replica (or a restart) sees what the first marked, and no id is written in the clear', () => {
    const dir = fresh();
    const one = fileMarks(dir, { now: () => NOW, log: () => undefined });
    const two = fileMarks(dir, { now: () => NOW, log: () => undefined });
    one.add('evt-1:U123');
    assert.equal(two.has('evt-1:U123'), true);
    assert.equal(two.has('evt-1:U999'), false);
    const names = readdirSync(dir);
    assert.equal(names.length, 1);
    assert.match(names[0] ?? '', /^[0-9a-f]{64}$/);
  });

  it('sweep removes marks older than the kept days and nothing else', () => {
    const dir = fresh();
    const m = fileMarks(dir, { now: () => NOW, log: () => undefined });
    m.add('old');
    const [oldFile = ''] = readdirSync(dir);
    m.add('new');
    const old = new Date(NOW.getTime() - (KEEP_DAYS + 1) * 86_400_000);
    utimesSync(join(dir, oldFile), old, old);
    assert.equal(m.sweep(), 1);
    assert.deepEqual([m.has('old'), m.has('new')], [false, true]);
    assert.equal(m.sweep(), 0);
  });

  it('a directory that cannot be written stops the start with its name; a failing write is logged, never thrown', { skip: process.getuid?.() === 0 }, () => {
    const dir = fresh();
    chmodSync(dir, 0o500);
    assert.throws(() => stateDir(join(dir, 'state')), /DI_CHANNELS_STATE_DIR/);
    const logs: string[] = [];
    const m = fileMarks(dir, { now: () => NOW, log: (s) => void logs.push(s) });
    m.add('x');
    assert.equal(m.has('x'), false);
    assert.match(logs[0] ?? '', /^marks: cannot write/);
    chmodSync(dir, 0o700);
  });

  it('creates a missing state directory', () => {
    const dir = join(fresh(), 'a', 'b');
    assert.equal(stateDir(` ${dir} `), dir);
  });
});
