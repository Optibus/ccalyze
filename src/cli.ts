#!/usr/bin/env node

import { resolve, dirname } from 'node:path';
import { homedir } from 'node:os';
import { statSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { parseSessionFile, parseHistoryFile } from './parser.ts';
import { discoverSessionFiles, mergeSessions, coworkSessionId, defaultDesktopDir } from './discovery.ts';
import { aggregate, type EnrichedSession } from './aggregator.ts';
import { detectAnomalies } from './anomalies.ts';
import { generateTips } from './tips.ts';
import {
  buildHabitsReport,
  HabitsRefusal,
  parseWeekendDays,
  resolveHabitWindows,
} from './habits.ts';
import { renderHabitsHtml } from './report.ts';
import { useLocalPricing } from './cost.ts';
import {
  checkPrices,
  fetchPricingPage,
  loadLocalPricing,
  localPricingPath,
  updatePrices,
} from './local-pricing.ts';
import type { CcalyzeOutput, DateRange } from './types.ts';
import { VERSION } from './version.ts';

/** Default window length for --habits, in days. */
export const HABITS_DEFAULT_LENGTH = 7;

/** Directory the habits page lands in when no path is given. */
export const HABITS_HTML_DIR = ['.claude', 'ccalyze'];

/**
 * Where the habits page goes unless `--html PATH` says otherwise.
 *
 * Under `~/.claude/`, never the working directory: `--habits` writes a page on
 * every run now, and a run started inside a repo would drop an untracked
 * `ccalyze-habits.html` next to the source — eventually into somebody's commit.
 * The window is in the filename so consecutive runs do not overwrite each other.
 */
export function defaultHabitsHtmlPath(range: DateRange, home: string = homedir()): string {
  return resolve(home, ...HABITS_HTML_DIR, `habits-${range.from}_${range.to}.html`);
}

export interface ParsedArgs {
  rangeArg: string;
  customFrom?: string;
  customTo?: string;
  /**
   * Accepted and intentionally not read: every mode already prints JSON, so the
   * flag's promise is kept whether or not anything branches on it. It stays
   * because it is the documented invocation throughout SKILL.md and the README.
   * (`--viz` was the other kind of unread flag — it promised a visualisation that
   * never existed — and is refused now rather than silently accepted.)
   */
  json: boolean;
  deep: boolean;
  version: boolean;
  /** Print usage and exit 0. */
  help: boolean;
  /** Fetch the published prices and save them for this machine. Explicit, never automatic. */
  updatePrices: boolean;
  /** Compare the built-in table with the published page; exit 1 on drift (a dev/CI check). */
  checkPrices: boolean;
  /** Compare the last N complete days against the N before them. */
  habits: boolean;
  /** Window LENGTH in days for --habits. The dates are never settable. */
  habitsLength: number;
  /** --habits without a prior window: describes habits, cannot track them. */
  singleWindow: boolean;
  /** What to call the cost figure in the habits report. */
  unit?: string;
  /** Projects in the habits project table. */
  topProjects?: number;
  /** `OLD=NEW` project-label renames for the habits report. */
  aliases: Record<string, string>;
  redactProjects: boolean;
  /** Also read Claude Desktop Cowork sessions; off by default. */
  cowork: boolean;
  /** Days counting as the weekend for the off-hours row, `0` = Sunday. */
  weekendDays?: number[];
  /**
   * Explicit `--html PATH`; unset means {@link defaultHabitsHtmlPath}. There is
   * no switch for the page itself: every `--habits` run writes it.
   */
  htmlPath?: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Read `--flag value` or `--flag=value`.
 *
 * @returns the value and how many argv entries it consumed
 */
function readValue(argv: string[], index: number, name: string): { value: string; used: number } {
  const arg = argv[index];
  const eq = arg.indexOf('=');
  if (eq !== -1) return { value: arg.slice(eq + 1), used: 0 };
  const next = argv[index + 1];
  if (next === undefined) throw new Error(`${name} needs a value`);
  return { value: next, used: 1 };
}

/**
 * Read the optional path after `--html`.
 *
 * The value is optional, which is exactly the shape that swallows a positional:
 * `--habits --html 7d` would otherwise write the report to a file called `7d`
 * and silently analyse the default 7-day pair instead of a 7-day one — the same
 * class of mistake the dash guard exists to refuse, and invisible in the output.
 * So a value is only accepted when it looks like a path: `.html`, or a `/` in it.
 * Anything else is refused by name rather than guessed at.
 *
 * @returns the path, or `undefined` for the default location
 */
export function readHtmlPath(
  argv: string[],
  index: number,
): { value: string | undefined; used: number } {
  const arg = argv[index];
  const eq = arg.indexOf('=');
  if (eq !== -1) {
    const value = arg.slice(eq + 1);
    if (!value) throw new Error('--html= needs a path, or pass --html on its own');
    return { value, used: 0 };
  }

  const next = argv[index + 1];
  if (next === undefined || next.startsWith('-')) {
    return { value: undefined, used: 0 };
  }
  if (!next.endsWith('.html') && !next.includes('/')) {
    throw new Error(
      `--html does not understand "${next}" as a path (it needs a / or a .html suffix).\n` +
        'Pass the window length before the flag: ccalyze --habits 7d --html report.html',
    );
  }
  return { value: next, used: 1 };
}

export function parseArgs(argv: string[]): ParsedArgs {
  const flags = {
    json: false,
    deep: false,
    version: false,
    help: false,
    updatePrices: false,
    checkPrices: false,
    habits: false,
    singleWindow: false,
    redactProjects: false,
    cowork: false,
  };
  const aliases: Record<string, string> = {};
  const positional: string[] = [];
  let unit: string | undefined;
  let topProjects: number | undefined;
  let weekendDays: number[] | undefined;
  let htmlPath: string | undefined;
  let htmlAsked = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const name = arg.split('=')[0];
    if (name === '--json') flags.json = true;
    else if (name === '--deep') flags.deep = true;
    else if (name === '--version' || name === '-v') flags.version = true;
    else if (name === '--help' || name === '-h') flags.help = true;
    else if (name === '--update-prices') flags.updatePrices = true;
    else if (name === '--check-prices') flags.checkPrices = true;
    else if (name === '--habits') flags.habits = true;
    else if (name === '--single-window') flags.singleWindow = true;
    else if (name === '--redact-projects') flags.redactProjects = true;
    else if (name === '--cowork') flags.cowork = true;
    else if (name === '--no-html') {
      // Refused by name rather than as an unknown option: it used to exist, and
      // someone reaching for it deserves to hear why it went away.
      throw new Error(
        '--no-html was removed: every --habits run writes the report page, because the page ' +
          'is the report. stdout is still the JSON — redirect it if that is all you need.',
      );
    }
    else if (name === '--unit') {
      const read = readValue(argv, i, '--unit');
      i += read.used;
      unit = read.value;
    } else if (name === '--top') {
      const read = readValue(argv, i, '--top');
      i += read.used;
      const parsed = Number(read.value);
      if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`--top needs a positive whole number, got ${read.value}`);
      topProjects = parsed;
    } else if (name === '--weekend') {
      const read = readValue(argv, i, '--weekend');
      i += read.used;
      weekendDays = parseWeekendDays(read.value);
    } else if (name === '--html') {
      const read = readHtmlPath(argv, i);
      i += read.used;
      htmlPath = read.value;
      htmlAsked = true;
    } else if (name === '--alias') {
      const read = readValue(argv, i, '--alias');
      i += read.used;
      const eq = read.value.indexOf('=');
      if (eq < 1) throw new Error(`--alias needs OLD=NEW, got ${read.value}`);
      aliases[read.value.slice(0, eq)] = read.value.slice(eq + 1);
    } else if (arg.startsWith('-')) {
      // Refused, never ignored. A dropped flag is silent in both directions: the
      // person believes `--redact-project` (singular typo) redacted their project
      // labels and shares directory names, and the flag's *value* survives as a
      // positional, so `--topp 2` reads as a 2-day window instead of the default 7.
      //
      // Single-dash too, not just `--`: no positional this CLI accepts begins with
      // a dash (ranges are `7d`/`today`, custom ranges are two ISO dates), so a
      // dashed argument reaching the positional list is always a mistake. It did
      // not fail loudly there — `resolveDateRange` falls back to the default 7-day
      // window for anything it does not recognise, so `ccalyze -x` returned a
      // perfectly plausible report for a window the person never asked for.
      //
      // That fallback is the wider bug and it is still there: `7dd`, `tody` and
      // `banana` all still resolve to a silent default 7d. This guard only closes
      // the dash-shaped subset of it.
      throw new Error(`unknown option ${name}`);
    } else positional.push(arg);
  }

  const habitsLength = resolveHabitsLength(positional, flags.habits);

  // Refused rather than ignored: a normal run has no second window, no scorecard
  // and no levers, so there is no page to render — and a flag that appears to
  // have worked while writing nothing is worse than one that says no.
  if (!flags.habits && htmlAsked) {
    throw new Error(
      '--html applies to the --habits report; add --habits ' +
        '(a normal run prints JSON and writes nothing)',
    );
  }

  if (positional.length === 2 && DATE_RE.test(positional[0]) && DATE_RE.test(positional[1])) {
    return {
      rangeArg: 'custom',
      customFrom: positional[0],
      customTo: positional[1],
      ...flags,
      habitsLength,
      unit,
      topProjects,
      aliases,
      weekendDays,
      htmlPath,
    };
  }

  const rangeArg = positional[0] ?? '7d';
  return { rangeArg, ...flags, habitsLength, unit, topProjects, aliases, weekendDays, htmlPath };
}

/**
 * The one knob --habits exposes: the window LENGTH.
 *
 * Endpoints are refused, not defaulted. Picking a date range after seeing the
 * numbers is the way a habit comparison turns into an argument, and it is exactly
 * what a length cannot do — both windows move together whatever N is.
 */
export function resolveHabitsLength(positional: string[], habits: boolean): number {
  if (!habits) return HABITS_DEFAULT_LENGTH;

  if (positional.length === 2 && DATE_RE.test(positional[0]) && DATE_RE.test(positional[1])) {
    throw new Error(
      '--habits takes a window LENGTH, not a date range.\n' +
        'It picks the dates itself: the last N complete days against the N before them. ' +
        'Pass 7d, 15d or 30d.',
    );
  }

  const arg = positional[0];
  if (arg === undefined) return HABITS_DEFAULT_LENGTH;

  const match = arg.match(/^(\d+)d?$/);
  if (!match) {
    throw new Error(
      `--habits does not understand the range "${arg}". Pass a length: 7d, 15d or 30d.`,
    );
  }
  const length = parseInt(match[1], 10);
  if (length < 2) {
    throw new Error(`--habits needs a window of 2 days or more, got ${arg}.`);
  }
  return length;
}

export function resolveDateRange(rangeArg: string, customFrom?: string, customTo?: string): DateRange {
  const today = new Date();
  const todayStr = today.toISOString().slice(0, 10);

  if (rangeArg === 'today') {
    return { from: todayStr, to: todayStr };
  }

  if (rangeArg === 'custom') {
    if (!customFrom || !customTo) {
      throw new Error('a custom range needs both a start and an end date');
    }
    return { from: customFrom, to: customTo };
  }

  const match = rangeArg.match(/^(\d+)d$/);
  if (match) {
    const days = parseInt(match[1], 10);
    if (days < 1) throw new Error(`range must cover at least one day, got "${rangeArg}"`);
    const from = new Date(today);
    from.setDate(from.getDate() - (days - 1));
    return { from: from.toISOString().slice(0, 10), to: todayStr };
  }

  // Refused, never defaulted. This used to fall through to a 7-day window, so
  // `ccalyze tody` exited 0 with a report indistinguishable from a deliberate
  // `ccalyze 7d` — the mistake is invisible in the output, which is the one place
  // someone might have caught it. Same principle the flag parser already applies.
  throw new Error(
    `unknown range "${rangeArg}". Use today, Nd (e.g. 7d, 30d), ` +
      'or two YYYY-MM-DD dates.',
  );
}

/**
 * Parse, aggregate and analyze one date range — the whole single-window run.
 *
 * Extracted so --habits can produce two windows through exactly the same path the
 * normal run takes: a habit comparison is only as trustworthy as the two figures
 * being identical in derivation, so there must be no second aggregation code path.
 */
export async function analyzeRange(
  claudeDir: string,
  range: DateRange,
  deep: boolean,
  /** Claude Desktop data dir, to include Cowork sessions. Unset means Claude Code only. */
  desktopDir?: string,
): Promise<CcalyzeOutput> {
  const from = new Date(range.from);
  const to = new Date(range.to);
  // A UTC step, because `new Date('2026-08-10')` parses as UTC midnight. Stepping
  // the *local* day across a DST transition makes the last day 23h or 25h long —
  // harmless in a single-window run, but it would make one --habits window
  // physically shorter than the other while both still span N dates, which is
  // exactly the error validateWindowPair exists to refuse and cannot see.
  const toEnd = new Date(to);
  toEnd.setUTCDate(toEnd.getUTCDate() + 1);

  // Parse history
  const historyPath = resolve(claudeDir, 'history.jsonl');
  const history = existsSync(historyPath)
    ? await parseHistoryFile(historyPath, from, toEnd)
    : [];

  // Discover and parse session files
  const sessionFiles = discoverSessionFiles(claudeDir, from, toEnd, desktopDir);
  const sessions: EnrichedSession[] = [];

  for (const { filePath, project, cowork } of sessionFiles) {
    let parsed;
    try {
      parsed = await parseSessionFile(
        filePath,
        cowork ? { coworkSessionId: coworkSessionId(filePath) } : {},
      );
    } catch (e) {
      // Cowork's format is undocumented: an unreadable log is skipped, never fatal.
      if (cowork) continue;
      throw e;
    }
    if (parsed.messages.length === 0) continue;

    // Filter messages to only those within the date range
    const fromStr = from.toISOString();
    const toEndStr = toEnd.toISOString();
    const filteredMessages = parsed.messages.filter(m =>
      m.timestamp >= fromStr && m.timestamp < toEndStr
    );
    if (filteredMessages.length === 0) continue;

    // Recalculate start/end from filtered messages
    const timestamps = filteredMessages.map(m => m.timestamp).sort();
    const startTime = timestamps[0];
    const endTime = timestamps[timestamps.length - 1];

    let fstat;
    try { fstat = statSync(filePath); } catch { continue; }
    const transcriptSizeMB = Math.round(fstat.size / 1024 / 1024 * 10) / 10;

    sessions.push({
      ...parsed,
      messages: filteredMessages,
      // Same window as the messages, so a session straddling the boundary
      // between two --habits windows splits its instructions the way it splits
      // its cost, instead of counting every one of them in both.
      interactions: (parsed.interactions ?? []).filter(i =>
        i.timestamp >= fromStr && i.timestamp < toEndStr
      ),
      startTime,
      endTime,
      project,
      transcriptSizeMB,
      filePaths: [filePath],
    });
  }

  // Merge each session's transcripts (main + subagent files) into one session.
  const mergedSessions = mergeSessions(sessions);

  // Aggregate
  const output = aggregate(mergedSessions, history, range, deep);

  // Detect anomalies
  output.anomalies = detectAnomalies(output);

  // Generate tips
  output.tips = generateTips(output);

  return output;
}

/** Cowork sessions are read only when `--cowork` was passed. */
function desktopDirFor(args: ParsedArgs): string | undefined {
  return args.cowork ? defaultDesktopDir() : undefined;
}

/**
 * Cowork logs hold a streaming placeholder for output tokens, so output tokens and
 * cost read low, and anything divided by them (cache re-read per output token, cost
 * per prompt) is skewed. Compactions are not mapped, so the no-compaction share is too.
 */
const COWORK_READS_LOW =
  'Cowork sessions are included (--cowork). Their logs hold only a streaming placeholder for ' +
  'output tokens, so output tokens and cost read low for them. That also skews the habit scores ' +
  'built on those figures: old context re-read per output token reads high and cost per prompt ' +
  'reads low. Cowork compactions are not mapped, so Cowork sessions also count as no-compaction. ' +
  'Run without --cowork to see Claude Code habits undistorted.';

/**
 * Run the two-window habit comparison.
 *
 * Both windows are parsed independently rather than sliced out of one wider run:
 * message-level date filtering is what keeps a session that straddles midnight
 * from being counted in both, and it happens inside `analyzeRange`.
 */
async function runHabits(claudeDir: string, args: ParsedArgs): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);
  const windows = resolveHabitWindows(args.habitsLength, today);

  const current = await analyzeRange(claudeDir, windows.current, args.deep, desktopDirFor(args));
  const prior = args.singleWindow ? null : await analyzeRange(claudeDir, windows.prior, args.deep, desktopDirFor(args));

  const { report, warnings } = buildHabitsReport(current, prior, {
    unit: args.unit,
    topProjects: args.topProjects,
    aliases: args.aliases,
    redactProjects: args.redactProjects,
    weekendDays: args.weekendDays,
  });

  if (args.cowork) report.caveats.coworkReadsLow = COWORK_READS_LOW;
  for (const warning of warnings) console.error(warning);

  // stdout stays JSON whether or not a page was written: it is the documented
  // contract every caller already pipes, and the page is an addition to it, not a
  // replacement. The path goes to stderr so `--habits > findings.json` still works.
  // Unconditional: the page is the report a person reads, so there is no run of
  // --habits that should end without one.
  const path = args.htmlPath
    ? resolve(process.cwd(), args.htmlPath)
    : defaultHabitsHtmlPath(report.current.range);
  writeHabitsPage(path, renderHabitsHtml(report));

  console.log(JSON.stringify(report, null, 2));
}

/**
 * Write the habits page and say where it went and what to do with it.
 *
 * The page is a side artifact: an unwritable path (read-only $HOME, a container, a
 * typo'd --html) must not throw away an analysis that already completed, so a
 * failure is a warning, never an exception. Messages go through `log` so a test
 * can read them.
 */
export function writeHabitsPage(path: string, html: string, log: (line: string) => void = console.error): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, html, 'utf8');
    log(`report: ${path}`);
    log(PUBLISH_INSTRUCTION);
  } catch (err) {
    log(`warning: could not write the report page to ${path}: ${(err as Error).message}`);
  }
}

/**
 * What to do with the page a `--habits` run writes, printed with its path.
 *
 * The same rule lives in the skill's instructions, but an agent that runs the tool
 * without opening them — or that is following another skill's artifact format —
 * never sees it. The tool's own output is the one thing every run puts in front
 * of whoever is driving, so the rule travels there too.
 */
export const PUBLISH_INSTRUCTION =
  'NEXT, required: publish this file, unchanged, as the Artifact. ' +
  'Do not rewrite it or rebuild it from the JSON, and do not swap in another skill\'s artifact layout. ' +
  'Reply with the link and one line of context. ' +
  'Skip only if the person asked for the raw data or asked not to publish.';

/**
 * Usage text.
 *
 * Added with the widened dash guard: `-h` is the most common way someone asks a
 * CLI what it does, and refusing it with a bare `unknown option -h` and nothing
 * else makes the stricter parsing feel broken rather than careful.
 */
const USAGE = `ccalyze ${VERSION} — Claude Code usage analyzer

Usage:
  ccalyze [RANGE] [options]
  ccalyze --habits [LENGTH] [options]

Range (default 7d):
  today                     today only
  Nd                        last N days, e.g. 7d, 30d
  YYYY-MM-DD YYYY-MM-DD     explicit start and end

Options:
  --deep                    include the per-prompt index
  --json                    emit JSON (the default, and the only, output)
  --cowork                  also read Claude Desktop Cowork sessions (off by default; output tokens
                            and cost read low for them; folder override: CCALYZE_DESKTOP_DIR)
  --update-prices           fetch the published prices and save them for this machine
  --check-prices            compare built-in prices with the published page (exit 1 on drift)
  --version, -v             print version
  --help, -h                this text

Habits — compares the last N complete days against the N before them:
  --habits [Nd]             window LENGTH, not a date range (default 7d)
  --html PATH               where to write the report page, which every
                            run writes (default
                            ~/${HABITS_HTML_DIR.join('/')}/habits-FROM_TO.html)
  --single-window           describe one window; no comparison
  --unit NAME               what to call the cost figure (default "units")
  --top N                   projects in the table (default 8)
  --alias OLD=NEW           rename a project label (repeatable)
  --redact-projects         replace every label with project-1, project-2, …
  --weekend DAYS            weekend for the off-hours row, e.g. fri,sat
                            (default sat,sun; "none" for a weekend-free week)

Cost is priced at published per-token API list rates, which is not what a
subscription charges. Treat it as a quota proxy, never as spend.`;

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    console.log(USAGE);
    return;
  }

  if (args.version) {
    console.log(VERSION);
    return;
  }

  const claudeDir = resolve(homedir(), '.claude');

  if (args.updatePrices) {
    process.exitCode = await updatePrices({
      fetchPage: fetchPricingPage,
      path: localPricingPath(claudeDir),
      today: new Date().toISOString().slice(0, 10),
      out: console.log,
      err: console.error,
    });
    return;
  }

  if (args.checkPrices) {
    process.exitCode = await checkPrices({ fetchPage: fetchPricingPage, out: console.log, err: console.error });
    return;
  }

  // A bad price file degrades to the built-in table with a warning: a report
  // must never be lost to a file this tool wrote for convenience.
  const pricePath = localPricingPath(claudeDir);
  try {
    useLocalPricing(loadLocalPricing(pricePath));
  } catch (e) {
    console.error(`ccalyze: ignoring ${pricePath}: ${(e as Error).message}. Using built-in prices.`);
  }

  if (args.habits) {
    await runHabits(claudeDir, args);
    return;
  }

  const range = resolveDateRange(args.rangeArg, args.customFrom, args.customTo);
  const output = await analyzeRange(claudeDir, range, args.deep, desktopDirFor(args));
  if (args.cowork) output.tips.unshift(COWORK_READS_LOW);

  // Output
  console.log(JSON.stringify(output, null, 2));
}

main().catch(err => {
  if (err instanceof HabitsRefusal) {
    console.error(`ccalyze --habits refused this pair of windows:\n${err.message}`);
    process.exit(1);
  }
  console.error('ccalyze error:', err.message);
  process.exit(1);
});
