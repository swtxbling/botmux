/**
 * Which processes have their current directory inside a given directory.
 * Detection only — nothing here signals or kills a process.
 *
 * Linux reads every `/proc/<pid>/cwd`; a pid that vanished or belongs to
 * another user (EACCES) is skipped, since it cannot be told apart from "not in
 * the directory" and other users' processes cannot sit in this user's worktree
 * without it being shared anyway. macOS / other Unix run one bounded
 * `lsof -n -P -d cwd -Fpn` over all processes. When enumeration itself is
 * unavailable (no procfs, lsof missing, failed or timed out) the probe answers
 * `unknown` and callers must not treat the directory as unused.
 */
import { execFile, execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { PROCESS_TABLE_MAX_BUFFER } from './exec-limits.js';

export type DirProcessProbe =
  | { status: 'ok'; pids: number[] }
  | { status: 'unknown'; error: string };

export interface DirProcessProbeOptions {
  platform?: NodeJS.Platform;
  procRoot?: string;
  /** Override for tests: resolves to lsof's stdout, rejects when unavailable. */
  runLsof?: () => Promise<string>;
  /** Override for sync probe tests: returns lsof's stdout, throws when unavailable. */
  runLsofSync?: () => string;
  /** Optional PIDs to ignore (for example the caller itself when checking references). */
  excludePids?: ReadonlySet<number>;
}

const LSOF_TIMEOUT_MS = 5_000;

function insideAny(path: string, roots: readonly string[], caseInsensitive = false): boolean {
  const raw = path.endsWith(' (deleted)') ? path.slice(0, -' (deleted)'.length) : path;
  const target = caseInsensitive ? raw.toLowerCase() : raw;
  return roots.some(root => {
    const cmpRoot = caseInsensitive ? root.toLowerCase() : root;
    return target === cmpRoot || target.startsWith(cmpRoot + sep);
  });
}

function dirRoots(dir: string, platform: NodeJS.Platform = process.platform): string[] {
  const resolved = resolve(dir);
  const roots = new Set([resolved]);
  try { roots.add(realpathSync(resolved)); } catch { /* gone — the resolved form is all we have */ }
  if (platform === 'darwin') {
    for (const r of [...roots]) {
      const lower = r.toLowerCase();
      if (lower === '/tmp' || lower.startsWith('/tmp/')) roots.add(`/private${r}`);
      else if (lower === '/private/tmp' || lower.startsWith('/private/tmp/')) roots.add(r.slice('/private'.length));
    }
  }
  return [...roots];
}

/** Parse `lsof -Fpn` output: `p<pid>` opens a process set, `n<path>` names its cwd. */
export function parseLsofCwdOutput(
  out: string,
  dir: string,
  excludePids?: ReadonlySet<number>,
  platform: NodeJS.Platform = process.platform,
): number[] {
  const roots = dirRoots(dir, platform);
  const caseInsensitive = platform === 'darwin' || platform === 'win32';
  const pids = new Set<number>();
  let pid: number | undefined;
  for (const line of out.split('\n')) {
    if (line.startsWith('p')) {
      const parsed = Number.parseInt(line.slice(1), 10);
      pid = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
    } else if (line.startsWith('n') && pid !== undefined && !excludePids?.has(pid) && insideAny(line.slice(1), roots, caseInsensitive)) {
      pids.add(pid);
    }
  }
  return [...pids];
}

function defaultRunLsofSync(): string {
  try {
    return execFileSync('lsof', ['-n', '-P', '-w', '-d', 'cwd', '-Fpn'], {
      encoding: 'utf-8',
      timeout: LSOF_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (error: any) {
    const stdout = typeof error?.stdout === 'string'
      ? error.stdout
      : Buffer.isBuffer(error?.stdout) ? error.stdout.toString('utf8') : '';
    if (error?.status === 1 && stdout) return stdout;
    throw error;
  }
}

function defaultRunLsof(): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile('lsof', ['-n', '-P', '-w', '-d', 'cwd', '-Fpn'], {
      encoding: 'utf-8',
      timeout: LSOF_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout) => {
      // lsof exits 1 when some processes could not be inspected; the readable
      // ones are still listed. Anything else (missing binary, timeout) is unknown.
      const code = (error as { code?: unknown } | null)?.code;
      if (error && !(code === 1 && stdout)) {
        rejectPromise(error);
        return;
      }
      resolvePromise(stdout);
    });
  });
}

/** Pid entries of a procfs root. Throws when the root cannot be listed. */
function listProcPids(procRoot: string): string[] {
  return readdirSync(procRoot).filter(entry => /^\d+$/.test(entry));
}

function scanLinuxProcCwd(
  dir: string,
  procRoot: string,
  excludePids?: ReadonlySet<number>,
): DirProcessProbe {
  let entries: string[];
  try {
    entries = listProcPids(procRoot);
  } catch (error) {
    return { status: 'unknown', error: error instanceof Error ? error.message : String(error) };
  }
  const roots = dirRoots(dir);
  const pids: number[] = [];
  for (const entry of entries) {
    const pid = Number(entry);
    if (excludePids?.has(pid)) continue;
    let cwd: string;
    try { cwd = readlinkSync(`${procRoot}/${entry}/cwd`); } catch { continue; }
    if (insideAny(cwd, roots)) pids.push(pid);
  }
  return { status: 'ok', pids };
}

export async function findProcessesWithCwdUnder(
  dir: string,
  opts: DirProcessProbeOptions = {},
): Promise<DirProcessProbe> {
  const platform = opts.platform ?? process.platform;
  if (platform === 'linux') {
    return scanLinuxProcCwd(dir, opts.procRoot ?? '/proc', opts.excludePids);
  }
  try {
    return { status: 'ok', pids: parseLsofCwdOutput(await (opts.runLsof ?? defaultRunLsof)(), dir, opts.excludePids, platform) };
  } catch (error) {
    return { status: 'unknown', error: error instanceof Error ? error.message : String(error) };
  }
}

export function findProcessesWithCwdUnderSync(
  dir: string,
  opts: DirProcessProbeOptions = {},
): DirProcessProbe {
  const platform = opts.platform ?? process.platform;
  if (platform === 'linux') {
    return scanLinuxProcCwd(dir, opts.procRoot ?? '/proc', opts.excludePids);
  }
  try {
    return { status: 'ok', pids: parseLsofCwdOutput((opts.runLsofSync ?? defaultRunLsofSync)(), dir, opts.excludePids, platform) };
  } catch (error) {
    return { status: 'unknown', error: error instanceof Error ? error.message : String(error) };
  }
}

/** Which of `needles` a live process references; null = cannot tell. */
export type LiveReferenceProbe = (needles: readonly string[]) => Promise<ReadonlySet<string> | null>;

export interface LiveReferenceProbeOptions {
  platform?: NodeJS.Platform;
  procRoot?: string;
  /** Override for tests: resolves to `ps`'s stdout, rejects when unavailable. */
  runPs?: () => Promise<string>;
  /** Override for sync probe tests: returns `ps`'s stdout, throws when unavailable. */
  runPsSync?: () => string;
  /** Override for tests: the pid whose own line proves environments are shown. */
  selfPid?: number;
  /** Optional PIDs to exclude from matching (e.g. caller's own argv during CLI cleanup). */
  excludePids?: ReadonlySet<number>;
}

function defaultRunPsSync(): string {
  return execFileSync('ps', ['-E', '-ww', '-A', '-o', 'pid=,command='], {
    encoding: 'utf-8',
    timeout: LSOF_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: PROCESS_TABLE_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function parsePsLiveReferences(
  listing: string,
  needles: readonly string[],
  opts: Pick<LiveReferenceProbeOptions, 'selfPid' | 'excludePids' | 'platform'>,
): Set<string> | null {
  // A ps that ran but printed no environments would make every directory look
  // unused. Our own line must show ours (PATH=…) before an empty answer counts.
  const selfPid = String(opts.selfPid ?? process.pid);
  const platform = opts.platform ?? process.platform;
  const caseInsensitive = platform === 'darwin' || platform === 'win32';
  const lines = listing.split('\n');
  const selfLine = lines.find(line => {
    const m = /^\s*(\d+)\s/.exec(line);
    return m?.[1] === selfPid;
  });
  if (!selfLine?.includes('PATH=')) return null;
  let searchable = listing;
  if (opts.excludePids && opts.excludePids.size > 0) {
    // Track the current PID across continuation lines (multi-line env vars).
    let currentPid: number | undefined;
    const kept: string[] = [];
    for (const line of lines) {
      const m = /^\s*(\d+)\s/.exec(line);
      if (m) currentPid = Number.parseInt(m[1]!, 10);
      if (currentPid !== undefined && opts.excludePids.has(currentPid)) continue;
      kept.push(line);
    }
    searchable = kept.join('\n');
  }
  if (caseInsensitive) {
    const lowerSearchable = searchable.toLowerCase();
    return new Set(needles.filter(needle => lowerSearchable.includes(needle.toLowerCase())));
  }
  return new Set(needles.filter(needle => searchable.includes(needle)));
}

function scanLinuxProcLiveReferences(
  needles: readonly string[],
  procRoot: string,
  excludePids?: ReadonlySet<number>,
): Set<string> | null {
  let pids: string[];
  try { pids = listProcPids(procRoot); } catch { return null; }
  const found = new Set<string>();
  if (needles.length === 0) return found;
  for (const pid of pids) {
    if (excludePids?.has(Number(pid))) continue;
    let blob = '';
    // Each read is independent: a process may exit, or deny one file, midway.
    try { blob += readFileSync(`${procRoot}/${pid}/cmdline`, 'utf8'); } catch { /* gone */ }
    try { blob += `\0${readFileSync(`${procRoot}/${pid}/environ`, 'utf8')}`; } catch { /* gone / not ours */ }
    let cwd = '';
    try { cwd = readlinkSync(`${procRoot}/${pid}/cwd`); } catch { /* gone / not ours */ }
    for (const needle of needles) {
      if (found.has(needle)) continue;
      if (blob.includes(needle) || cwd === needle || cwd.startsWith(`${needle}/`)) found.add(needle);
    }
    if (found.size === needles.length) break;
  }
  return found;
}

function defaultRunPs(): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    // macOS `-E` appends each process's start environment to its command line.
    execFile('ps', ['-E', '-ww', '-A', '-o', 'pid=,command='], {
      encoding: 'utf-8',
      timeout: LSOF_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: PROCESS_TABLE_MAX_BUFFER,
    }, (error, stdout) => (error ? rejectPromise(error) : resolvePromise(stdout)));
  });
}

/**
 * Which of `needles` some live process still references: as a substring of
 * its argv or of the environment it was started with (TMPDIR=…, a bwrap bind
 * source, a Gateway socket path), or — on Linux — as its cwd (equal or
 * below). The per-session directory sweeps (#1748) use it; like the cwd probe
 * above it never signals a process. Linux reads procfs; macOS reads one
 * `ps -E` listing. Null when neither can be read: the caller must not treat a
 * directory as unused on that answer.
 */
export async function findLiveProcessReferences(
  needles: readonly string[],
  opts: LiveReferenceProbeOptions = {},
): Promise<Set<string> | null> {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux') {
    let listing: string;
    try { listing = await (opts.runPs ?? defaultRunPs)(); } catch { return null; }
    return parsePsLiveReferences(listing, needles, opts);
  }
  return scanLinuxProcLiveReferences(needles, opts.procRoot ?? '/proc', opts.excludePids);
}

export function findLiveProcessReferencesSync(
  needles: readonly string[],
  opts: LiveReferenceProbeOptions = {},
): Set<string> | null {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux') {
    let listing: string;
    try { listing = (opts.runPsSync ?? defaultRunPsSync)(); } catch { return null; }
    return parsePsLiveReferences(listing, needles, opts);
  }
  return scanLinuxProcLiveReferences(needles, opts.procRoot ?? '/proc', opts.excludePids);
}
