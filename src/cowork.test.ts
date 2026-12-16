import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { analyzeRange } from './cli.ts';

/** A tiny hand-written Cowork audit log: one request streamed over 3 lines, one more request. */
function line(o: Record<string, unknown>): string {
  return JSON.stringify({ session_id: 'sdk-fake', uuid: 'u', _audit_hmac: 'x', ...o });
}
function assistant(requestId: string, ts: string, out: number, cacheRead: number): string {
  return line({
    type: 'assistant',
    timestamp: ts,
    request_id: requestId,
    parent_tool_use_id: null,
    message: {
      model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text: 'hi' }],
      usage: {
        input_tokens: 10,
        output_tokens: out,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: cacheRead,
      },
    },
  });
}

const DAY = '2026-03-10';
const range = { from: DAY, to: DAY };

describe('Cowork sessions in the report', () => {
  let root: string;
  let claudeDir: string;
  let desktopDir: string;

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'ccalyze-cowork-'));
    claudeDir = join(root, 'home', '.claude');
    mkdirSync(claudeDir, { recursive: true });
    desktopDir = join(root, 'Claude');
    const dir = join(desktopDir, 'local-agent-mode-sessions', 'org-1', 'user-1', 'local_fake-1');
    mkdirSync(dir, { recursive: true });
    const ts = (s: number) => `${DAY}T10:00:0${s}.000Z`;
    const audit = join(dir, 'audit.jsonl');
    writeFileSync(
      audit,
      [
        line({ type: 'user', timestamp: ts(0), message: { content: 'please write a summary' } }),
        // request r1 streams over three lines: the last one is the full count
        assistant('r1', ts(1), 5, 1000),
        assistant('r1', ts(2), 20, 1000),
        assistant('r1', ts(3), 50, 1000),
        assistant('r2', ts(4), 30, 2000),
        'not json at all',
        line({ type: 'brand_new_unknown_type', timestamp: ts(5) }),
      ].join('\n') + '\n',
    );
    // Discovery selects files by mtime, so date the log to the day it describes.
    utimesSync(audit, new Date(`${DAY}T12:00:00Z`), new Date(`${DAY}T12:00:00Z`));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it('counts a Cowork session once, streaming duplicates included', async () => {
    const out = await analyzeRange(claudeDir, range, false, desktopDir);
    assert.equal(out.summary.totalSessions, 1);
    assert.equal(out.summary.totalOutputTokens, 80); // r1 = 50 (max), r2 = 30
    assert.equal(out.summary.totalCacheReadTokens, 3000);
    assert.equal(out.byProject[0].project, 'cowork');
  });

  it('leaves it out when no desktop folder is given (the default)', async () => {
    const out = await analyzeRange(claudeDir, range, false);
    assert.equal(out.summary.totalSessions, 0);
  });

  it('a missing Cowork folder changes nothing and raises nothing', async () => {
    const out = await analyzeRange(claudeDir, range, false, join(root, 'does-not-exist'));
    assert.equal(out.summary.totalSessions, 0);
  });

  it('the CLI leaves Cowork out by default, and --cowork reads it and says its output tokens read low', () => {
    const run = (extra: string[]) => {
      const r = spawnSync(
        process.execPath,
        ['--experimental-strip-types', join(import.meta.dirname, 'cli.ts'), DAY, DAY, ...extra],
        {
          env: { ...process.env, HOME: join(root, 'home'), CCALYZE_DESKTOP_DIR: desktopDir },
          encoding: 'utf8',
        },
      );
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    };
    const off = run([]);
    assert.equal(off.summary.totalSessions, 0);
    assert.ok(!off.tips.some((t: string) => /read low/.test(t)));
    const on = run(['--cowork']);
    assert.equal(on.summary.totalSessions, 1);
    assert.ok(on.tips.some((t: string) => /output tokens and cost read low/.test(t)));
  });
});
