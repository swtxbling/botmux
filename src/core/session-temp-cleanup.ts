/**
 * Session-scoped `/tmp/botmux-*` (macOS `/private/tmp/botmux-*`) temp directory
 * registration, guarded exit cleanup, and opt-in orphan fallback sweep.
 *
 * Design invariants (all fail-closed):
 *  1. Allowlist + denylist path boundary: only direct children of allowed temp
 *     roots whose basename starts with `botmux-` are ever eligible; symlinks,
 *     traversal paths, source checkouts, `~/.botmux`, `~/.persona`,
 *     `~/Downloads/Persona`, and active session directories are unconditionally
 *     refused.
 *  2. Ownership verification: every removable directory must carry a valid
 *     non-symlink `.botmux-temp-owner.json` marker owned by this uid whose
 *     canonical `registeredPath` matches the directory and whose `sessionId`
 *     (and optional token) matches the caller.
 *  3. Live-process guard: refuse removal when any live process has its cwd
 *     under the directory, references the directory in argv/environ, or when
 *     the owning PID is still alive — or when process inspection itself fails.
 *  4. Git unpushed-commit guard: if the directory (or a depth-1 child) is a
 *     git repository with any local commit not reachable from `--remotes`, or
 *     when git inspection fails, refuse removal.
 *  5. Orphan fallback is controlled by an independent opt-in switch
 *     (`orphanTempSweep.enabled`, default OFF) and defaults to `dryRun: true`.
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ORPHAN_TEMP_SWEEP_DEFAULT_MIN_AGE_HOURS,
  readOrphanTempSweepConfig,
  type ResolvedOrphanTempSweepConfig,
} from '../global-config.js';
import * as sessionStore from '../services/session-store.js';
import {
  findLiveProcessReferences,
  findLiveProcessReferencesSync,
  findProcessesWithCwdUnder,
  findProcessesWithCwdUnderSync,
} from '../utils/dir-process-probe.js';
import {
  isLinuxZombie,
  readDurableProcessIdentity,
  readProcessStartIdentity,
} from '../utils/process-identity.js';
import { isStandaloneBinary } from './self-spawn.js';
import { sessionTempDir, sessionTempDirWithoutAlias } from './session-temp.js';

export const TEMP_DIR_PREFIX = 'botmux-';
export const TEMP_DIR_NAME_PATTERN = /^botmux-[A-Za-z0-9._-]+$/;
export const TEMP_DIR_OWNER_MARKER_FILE = '.botmux-temp-owner.json';
export const DEFAULT_ORPHAN_TEMP_MAX_AGE_MS = ORPHAN_TEMP_SWEEP_DEFAULT_MIN_AGE_HOURS * 60 * 60 * 1000;

const SAFE_SESSION_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MARKER_MAX_BYTES = 64 * 1024;
const GIT_CHECK_TIMEOUT_MS = 5_000;
const GIT_CHECK_MAX_BUFFER = 2 * 1024 * 1024;
const WORKFLOW_TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'canceled', 'completed', 'aborted']);
const WORKFLOW_ACTIVE_STATUSES = new Set(['running', 'cancelling', 'blocked', 'pending', 'waiting', 'paused']);

export type TempDirKind = 'session-temp' | 'pr-ci-clone' | 'runtime-scratch' | 'other';
export type TempDirExitKind = 'normal' | 'SIGINT' | 'SIGTERM' | 'abnormal' | 'manual' | 'orphan-sweep';
export type TaskTerminalState = 'terminal' | 'active' | 'unknown';

export interface BotmuxTempDirOwnershipMarker {
  version: 1;
  owner: 'botmux';
  sessionId: string;
  ownerToken?: string;
  taskId?: string;
  taskState?: 'active' | 'terminal';
  endedAt?: string;
  pid?: number;
  processStartIdentity?: string;
  dataDir?: string;
  registeredPath: string;
  createdAt: string;
  createdAtMs: number;
  kind?: TempDirKind;
}

export interface RegisteredTempDirEntry {
  path: string;
  sessionId: string;
  ownerToken?: string;
  taskId?: string;
  kind?: TempDirKind;
  createdAtMs: number;
}

export type TempDirCleanupSkipReason =
  | 'not_found'
  | 'not_directory'
  | 'symlink_target'
  | 'invalid_name'
  | 'outside_allowed_temp_root'
  | 'protected_path'
  | 'foreign_uid'
  | 'missing_ownership_marker'
  | 'ownership_mismatch'
  | 'process_occupied'
  | 'process_probe_unknown'
  | 'unpushed_commits'
  | 'git_check_failed'
  | 'age_below_threshold'
  | 'task_not_terminal'
  | 'toctou_changed'
  | 'remove_failed';

export interface TempDirCleanupItemResult {
  path: string;
  action: 'removed' | 'would_remove' | 'skipped';
  reason?: TempDirCleanupSkipReason;
  detail?: string;
  exitKind: TempDirExitKind;
  unpushedCommits?: string[];
  occupyingPids?: number[];
}

export type ProcessOccupationResult =
  | { status: 'free' }
  | { status: 'occupied'; pids: number[]; detail?: string }
  | { status: 'unknown'; error: string };

export type GitUnpushedResult =
  | { status: 'clean'; commits: [] }
  | { status: 'unpushed'; commits: string[]; repoDir: string }
  | { status: 'unknown'; error: string; repoDir?: string };

export interface TempDirGuardOptions {
  /** Override allowed temp roots (defaults to tmpdir(), /tmp, /private/tmp). */
  allowedTempRoots?: readonly string[];
  /** Override user home for protected paths (~/.botmux, ~/.persona, ~/Downloads/Persona). */
  homeDir?: string;
  /** Botmux dataDir (protected & used for store/registry lookups). */
  dataDir?: string;
  /** Explicit source repository directories that must never be touched. */
  sourceDirs?: readonly string[];
  /** Active session workingDirs / scratch dirs that must never be touched. */
  activeSessionDirs?: readonly string[];
  /** Any additional paths that must never be touched. */
  extraProtectedPaths?: readonly string[];
  /** Override platform for case-sensitivity & probe behavior in tests. */
  platform?: NodeJS.Platform;
  /** Override current process uid in tests. */
  uid?: number;
  /** Override current process cwd in tests. */
  selfCwd?: string;
  /** Override current process pid in tests. */
  selfPid?: number;
  /** Override current timestamp in tests. */
  now?: number;
  /** Process occupation probe override (async). */
  processChecker?: (dir: string, marker: BotmuxTempDirOwnershipMarker) => Promise<ProcessOccupationResult>;
  /** Process occupation probe override (sync). */
  processCheckerSync?: (dir: string, marker: BotmuxTempDirOwnershipMarker) => ProcessOccupationResult;
  /** Git unpushed commits probe override (async). */
  gitChecker?: (dir: string) => Promise<GitUnpushedResult>;
  /** Git unpushed commits probe override (sync). */
  gitCheckerSync?: (dir: string) => GitUnpushedResult;
}

export interface RegisterTempDirOptions extends Pick<
  TempDirGuardOptions,
  'allowedTempRoots' | 'homeDir' | 'dataDir' | 'sourceDirs' | 'activeSessionDirs' | 'extraProtectedPaths' | 'platform' | 'uid' | 'now'
> {
  sessionId: string;
  ownerToken?: string;
  taskId?: string;
  kind?: TempDirKind;
  pid?: number;
  processStartIdentity?: string;
}

export interface SessionTempCleanupOptions extends TempDirGuardOptions {
  exitKind?: TempDirExitKind;
  expectedSessionId?: string;
  expectedOwnerToken?: string;
  expectedDataDir?: string;
  dryRun?: boolean;
  /** Exclude owner PID (typically the exiting session itself) from marker PID liveness check. */
  ignoreOwnerPid?: number;
  /** Require age >= minAgeMs (used by orphan sweeper). */
  minAgeMs?: number;
  /** Require task/session terminal proof (used by orphan sweeper). */
  resolveTaskState?: (marker: BotmuxTempDirOwnershipMarker) => Promise<TaskTerminalState> | TaskTerminalState;
}

// ─── Path & Protected-Boundary Helpers ───────────────────────────────────

function isCaseInsensitivePlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin' || platform === 'win32';
}

function normalizeForComparison(p: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = resolve(p);
  const trimmed = resolved.length > 1 && resolved.endsWith(sep) ? resolved.slice(0, -1) : resolved;
  return isCaseInsensitivePlatform(platform) ? trimmed.toLowerCase() : trimmed;
}

function canonicalPath(p: string): string {
  const resolved = resolve(p);
  try { return realpathSync(resolved); } catch { return resolved; }
}

function pathVariants(p: string, platform: NodeJS.Platform = process.platform): string[] {
  const resolved = resolve(p);
  const set = new Set<string>([normalizeForComparison(resolved, platform)]);
  try {
    set.add(normalizeForComparison(realpathSync(resolved), platform));
  } catch { /* path may not exist yet */ }
  // macOS `/tmp` ↔ `/private/tmp` lexical equivalence even when probing non-existent paths.
  if (platform === 'darwin' || existsSync('/private/tmp')) {
    const cmp = isCaseInsensitivePlatform(platform) ? resolved.toLowerCase() : resolved;
    if (cmp === '/tmp' || cmp.startsWith('/tmp/')) {
      set.add(normalizeForComparison(`/private${resolved}`, platform));
    } else if (cmp === '/private/tmp' || cmp.startsWith('/private/tmp/')) {
      set.add(normalizeForComparison(resolved.slice('/private'.length), platform));
    }
  }
  return [...set];
}

function isSubpathOrEqual(child: string, parent: string): boolean {
  if (child === parent) return true;
  if (parent === sep || parent === '') return child.startsWith(sep);
  return child.startsWith(`${parent}${sep}`);
}

function pathsOverlap(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const va = pathVariants(a, platform);
  const vb = pathVariants(b, platform);
  for (const x of va) {
    for (const y of vb) {
      if (isSubpathOrEqual(x, y) || isSubpathOrEqual(y, x)) return true;
    }
  }
  return false;
}

/** Auto-detect the botmux source checkout root when running from source/dist. */
export function detectBotmuxSourceRoot(): string | undefined {
  if (isStandaloneBinary()) return undefined;
  try {
    const here = fileURLToPath(import.meta.url);
    if (here.includes('$bunfs')) return undefined;
    const candidate = resolve(dirname(here), '..', '..');
    if (existsSync(join(candidate, 'package.json'))) {
      return canonicalPath(candidate);
    }
  } catch { /* best-effort */ }
  return undefined;
}

export function resolveAllowedTempRoots(opts: Pick<TempDirGuardOptions, 'allowedTempRoots' | 'platform'> = {}): string[] {
  const platform = opts.platform ?? process.platform;
  const rawRoots = opts.allowedTempRoots
    ? [...opts.allowedTempRoots]
    : [tmpdir(), ...(platform === 'win32' ? [] : ['/tmp', '/private/tmp'])];
  const dedup = new Set<string>();
  for (const r of rawRoots) {
    if (!r || !r.trim()) continue;
    dedup.add(resolve(r));
    try { dedup.add(realpathSync(r)); } catch { /* may not exist on this OS */ }
  }
  return [...dedup];
}

export function resolveProtectedPaths(opts: Pick<
  TempDirGuardOptions,
  'homeDir' | 'dataDir' | 'sourceDirs' | 'activeSessionDirs' | 'extraProtectedPaths'
> = {}): Array<{ label: string; path: string }> {
  const home = resolve(opts.homeDir ?? homedir());
  const out: Array<{ label: string; path: string }> = [
    { label: 'filesystem_root', path: parse(home).root || sep },
    { label: 'home_dir', path: home },
    { label: 'botmux_home', path: join(home, '.botmux') },
    { label: 'persona_home', path: join(home, '.persona') },
    { label: 'persona_downloads', path: join(home, 'Downloads', 'Persona') },
  ];
  const envBotmuxHome = process.env.BOTMUX_HOME?.trim();
  if (envBotmuxHome) out.push({ label: 'botmux_home_env', path: resolve(envBotmuxHome) });
  if (opts.dataDir?.trim()) out.push({ label: 'data_dir', path: resolve(opts.dataDir) });
  const detectedSource = detectBotmuxSourceRoot();
  if (detectedSource) out.push({ label: 'botmux_source_root', path: detectedSource });
  for (const envKey of ['BOTMUX_SOURCE_DIR', 'BOTMUX_FORK_DIR'] as const) {
    const val = process.env[envKey]?.trim();
    if (val) out.push({ label: envKey.toLowerCase(), path: resolve(val) });
  }
  for (const dir of opts.sourceDirs ?? []) {
    if (dir?.trim()) out.push({ label: 'source_dir', path: resolve(dir) });
  }
  for (const dir of opts.activeSessionDirs ?? []) {
    if (dir?.trim()) out.push({ label: 'active_session_dir', path: resolve(dir) });
  }
  for (const dir of opts.extraProtectedPaths ?? []) {
    if (dir?.trim()) out.push({ label: 'protected_dir', path: resolve(dir) });
  }
  return out;
}

export function findProtectedPathViolation(
  targetPath: string,
  opts: Pick<TempDirGuardOptions, 'homeDir' | 'dataDir' | 'sourceDirs' | 'activeSessionDirs' | 'extraProtectedPaths' | 'platform'> = {},
): { label: string; path: string } | null {
  const platform = opts.platform ?? process.platform;
  const protectedEntries = resolveProtectedPaths(opts);
  for (const entry of protectedEntries) {
    // Root `/` overlaps everything via isSubpathOrEqual(target, '/'), so only
    // match root equality directly; for every non-root protected path check
    // bidirectional containment (neither inside it nor an ancestor of it).
    const rootNorm = normalizeForComparison(parse(entry.path).root || sep, platform);
    const entryNorm = normalizeForComparison(entry.path, platform);
    if (entryNorm === rootNorm) {
      if (pathVariants(targetPath, platform).includes(rootNorm)) return entry;
      continue;
    }
    if (entry.label === 'home_dir') {
      // Deleting the home directory itself (or an ancestor of home_dir) is
      // forbidden; a temp root inside home_dir (e.g. unit-test fenced HOME)
      // must still allow deleting explicit allowed temp dirs beneath it.
      const targetVars = pathVariants(targetPath, platform);
      const homeVars = pathVariants(entry.path, platform);
      for (const tv of targetVars) {
        for (const hv of homeVars) {
          if (tv === hv || isSubpathOrEqual(hv, tv)) return entry;
        }
      }
      continue;
    }
    if (pathsOverlap(targetPath, entry.path, platform)) return entry;
  }
  return null;
}

interface BoundaryValidationOk {
  ok: true;
  canonicalTarget: string;
  stat: Stats;
}

interface BoundaryValidationFail {
  ok: false;
  reason: TempDirCleanupSkipReason;
  detail: string;
}

function validateTempDirBoundary(
  targetPath: string,
  opts: Pick<
    TempDirGuardOptions,
    'allowedTempRoots' | 'homeDir' | 'dataDir' | 'sourceDirs' | 'activeSessionDirs' | 'extraProtectedPaths' | 'platform' | 'uid'
  > = {},
): BoundaryValidationOk | BoundaryValidationFail {
  const platform = opts.platform ?? process.platform;
  const trimmed = targetPath?.trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    return { ok: false, reason: 'outside_allowed_temp_root', detail: 'path must be absolute' };
  }
  const resolvedTarget = resolve(trimmed);

  // Check explicit protected denylist BEFORE touching or trusting anything else.
  const violation = findProtectedPathViolation(resolvedTarget, opts);
  if (violation) {
    return {
      ok: false,
      reason: 'protected_path',
      detail: `conflicts with protected ${violation.label}: ${violation.path}`,
    };
  }

  let stat: Stats;
  try {
    stat = lstatSync(resolvedTarget);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: false, reason: 'not_found', detail: 'directory does not exist' };
    return { ok: false, reason: 'not_directory', detail: error instanceof Error ? error.message : String(error) };
  }

  if (stat.isSymbolicLink()) {
    return { ok: false, reason: 'symlink_target', detail: 'refusing to operate on symbolic link' };
  }
  if (!stat.isDirectory()) {
    return { ok: false, reason: 'not_directory', detail: 'target is not a directory' };
  }

  const uid = opts.uid ?? process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) {
    return { ok: false, reason: 'foreign_uid', detail: `owned by uid ${stat.uid}, expected ${uid}` };
  }

  let canonicalTarget: string;
  try {
    canonicalTarget = realpathSync(resolvedTarget);
  } catch (error) {
    return { ok: false, reason: 'not_found', detail: error instanceof Error ? error.message : String(error) };
  }

  // Re-check protected paths on canonicalTarget after resolving parent symlinks.
  const canonicalViolation = findProtectedPathViolation(canonicalTarget, opts);
  if (canonicalViolation) {
    return {
      ok: false,
      reason: 'protected_path',
      detail: `canonical path conflicts with protected ${canonicalViolation.label}: ${canonicalViolation.path}`,
    };
  }

  const name = basename(canonicalTarget);
  if (!TEMP_DIR_NAME_PATTERN.test(name)) {
    return { ok: false, reason: 'invalid_name', detail: `directory name "${name}" does not match ${TEMP_DIR_PREFIX}*` };
  }

  const allowedRoots = resolveAllowedTempRoots(opts);
  const canonicalParent = normalizeForComparison(dirname(canonicalTarget), platform);
  const inAllowedRoot = allowedRoots.some(root => normalizeForComparison(root, platform) === canonicalParent);
  if (!inAllowedRoot) {
    return {
      ok: false,
      reason: 'outside_allowed_temp_root',
      detail: `parent "${dirname(canonicalTarget)}" is not an allowed temp root`,
    };
  }

  return { ok: true, canonicalTarget, stat };
}

// ─── Ownership Marker Read/Write ─────────────────────────────────────────

function markerFilePath(dir: string): string {
  return join(dir, TEMP_DIR_OWNER_MARKER_FILE);
}

function writeAtomicJsonFile(filePath: string, payload: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(tmpPath, filePath);
  } catch (error) {
    try { unlinkSync(tmpPath); } catch { /* best-effort */ }
    throw error;
  }
}

export type MarkerReadResult =
  | { status: 'ok'; marker: BotmuxTempDirOwnershipMarker }
  | { status: 'missing' }
  | { status: 'invalid'; detail: string };

export function readTempDirOwnershipMarker(
  dir: string,
  opts: Pick<TempDirGuardOptions, 'platform' | 'uid'> = {},
): MarkerReadResult {
  const platform = opts.platform ?? process.platform;
  const canonicalDir = canonicalPath(dir);
  const path = markerFilePath(canonicalDir);
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
    return { status: 'invalid', detail: error instanceof Error ? error.message : String(error) };
  }
  if (stat.isSymbolicLink()) return { status: 'invalid', detail: 'ownership marker is a symlink' };
  if (!stat.isFile()) return { status: 'invalid', detail: 'ownership marker is not a regular file' };
  const uid = opts.uid ?? process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) {
    return { status: 'invalid', detail: `ownership marker uid ${stat.uid} != ${uid}` };
  }
  if (stat.size <= 0 || stat.size > MARKER_MAX_BYTES) {
    return { status: 'invalid', detail: `ownership marker size ${stat.size} out of bounds` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    return { status: 'invalid', detail: `malformed ownership marker JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'invalid', detail: 'ownership marker must be a JSON object' };
  }
  const m = parsed as Record<string, unknown>;
  if (m.version !== 1 || m.owner !== 'botmux') {
    return { status: 'invalid', detail: `unexpected owner/version (${String(m.owner)}/${String(m.version)})` };
  }
  if (typeof m.sessionId !== 'string' || !m.sessionId.trim()) {
    return { status: 'invalid', detail: 'ownership marker missing sessionId' };
  }
  if (typeof m.registeredPath !== 'string' || !m.registeredPath.trim()) {
    return { status: 'invalid', detail: 'ownership marker missing registeredPath' };
  }
  if (typeof m.createdAtMs !== 'number' || !Number.isFinite(m.createdAtMs) || m.createdAtMs <= 0) {
    return { status: 'invalid', detail: 'ownership marker missing valid createdAtMs' };
  }
  const markerTargetNorm = normalizeForComparison(canonicalPath(m.registeredPath), platform);
  const actualTargetNorm = normalizeForComparison(canonicalDir, platform);
  if (markerTargetNorm !== actualTargetNorm) {
    return {
      status: 'invalid',
      detail: `ownership marker registeredPath mismatch (${m.registeredPath} != ${canonicalDir})`,
    };
  }
  return {
    status: 'ok',
    marker: {
      version: 1,
      owner: 'botmux',
      sessionId: m.sessionId,
      ...(typeof m.ownerToken === 'string' && m.ownerToken ? { ownerToken: m.ownerToken } : {}),
      ...(typeof m.taskId === 'string' && m.taskId ? { taskId: m.taskId } : {}),
      ...(m.taskState === 'active' || m.taskState === 'terminal' ? { taskState: m.taskState } : {}),
      ...(typeof m.endedAt === 'string' && m.endedAt ? { endedAt: m.endedAt } : {}),
      ...(typeof m.pid === 'number' && Number.isSafeInteger(m.pid) && m.pid > 0 ? { pid: m.pid } : {}),
      ...(typeof m.processStartIdentity === 'string' && m.processStartIdentity ? { processStartIdentity: m.processStartIdentity } : {}),
      ...(typeof m.dataDir === 'string' && m.dataDir ? { dataDir: m.dataDir } : {}),
      registeredPath: canonicalDir,
      createdAt: typeof m.createdAt === 'string' ? m.createdAt : new Date(m.createdAtMs).toISOString(),
      createdAtMs: m.createdAtMs,
      ...(m.kind === 'session-temp' || m.kind === 'pr-ci-clone' || m.kind === 'runtime-scratch' || m.kind === 'other'
        ? { kind: m.kind }
        : {}),
    },
  };
}

function readProcessIdentityBest(pid: number): string | undefined {
  return readDurableProcessIdentity(pid) ?? readProcessStartIdentity(pid);
}

export function writeTempDirOwnershipMarker(
  dir: string,
  opts: RegisterTempDirOptions,
): BotmuxTempDirOwnershipMarker {
  const boundary = validateTempDirBoundary(dir, opts);
  if (!boundary.ok) {
    throw new Error(`refusing to register temp dir ${dir}: ${boundary.reason} (${boundary.detail})`);
  }
  const existing = readTempDirOwnershipMarker(boundary.canonicalTarget, opts);
  if (existing.status === 'ok' && existing.marker.sessionId !== opts.sessionId) {
    throw new Error(
      `refusing to overwrite temp dir ownership marker owned by session ${existing.marker.sessionId}`,
    );
  }
  const existingMarkerPath = markerFilePath(boundary.canonicalTarget);
  try {
    if (lstatSync(existingMarkerPath).isSymbolicLink()) {
      throw new Error(`refusing to overwrite symlinked ownership marker: ${existingMarkerPath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const now = opts.now ?? Date.now();
  const pid = opts.pid ?? process.pid;
  const processStartIdentity = opts.processStartIdentity ?? (pid === process.pid ? readProcessIdentityBest(pid) : undefined);
  const marker: BotmuxTempDirOwnershipMarker = {
    version: 1,
    owner: 'botmux',
    sessionId: opts.sessionId,
    ...(opts.ownerToken ? { ownerToken: opts.ownerToken } : {}),
    ...(opts.taskId ? { taskId: opts.taskId } : {}),
    taskState: 'active',
    pid,
    ...(processStartIdentity ? { processStartIdentity } : {}),
    ...(opts.dataDir ? { dataDir: canonicalPath(opts.dataDir) } : {}),
    registeredPath: boundary.canonicalTarget,
    createdAt: new Date(now).toISOString(),
    createdAtMs: now,
    kind: opts.kind ?? 'session-temp',
  };
  writeAtomicJsonFile(existingMarkerPath, marker);
  return marker;
}

const OWNED_TRANSIENT_SKIP_REASONS = new Set<TempDirCleanupSkipReason>([
  'process_occupied',
  'process_probe_unknown',
  'unpushed_commits',
  'git_check_failed',
  'toctou_changed',
  'remove_failed',
]);

function shouldMarkTerminalOnSkip(exitKind: TempDirExitKind, reason?: TempDirCleanupSkipReason): boolean {
  if (exitKind === 'manual' || exitKind === 'orphan-sweep') return false;
  return reason !== undefined && OWNED_TRANSIENT_SKIP_REASONS.has(reason);
}

export function markRegisteredTempDirTerminal(
  dir: string,
  expectedSessionId: string,
  opts: Pick<
    TempDirGuardOptions,
    'allowedTempRoots' | 'homeDir' | 'dataDir' | 'sourceDirs' | 'activeSessionDirs' | 'extraProtectedPaths' | 'platform' | 'uid' | 'now'
  > & { expectedOwnerToken?: string } = {},
): boolean {
  const boundary = validateTempDirBoundary(dir, opts);
  if (!boundary.ok) return false;
  const existing = readTempDirOwnershipMarker(boundary.canonicalTarget, opts);
  if (existing.status !== 'ok' || existing.marker.sessionId !== expectedSessionId) return false;
  if (opts.expectedOwnerToken && existing.marker.ownerToken !== opts.expectedOwnerToken) return false;
  if (existing.marker.taskState === 'terminal') return true;
  const now = opts.now ?? Date.now();
  const updated: BotmuxTempDirOwnershipMarker = {
    ...existing.marker,
    taskState: 'terminal',
    endedAt: new Date(now).toISOString(),
  };
  try {
    writeAtomicJsonFile(markerFilePath(boundary.canonicalTarget), updated);
    return true;
  } catch {
    return false;
  }
}

// ─── Process Occupation Guard ────────────────────────────────────────────

function isPidAlive(pid: number, expectedStartIdentity?: string): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  if (isLinuxZombie(pid)) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EPERM') return false;
  }
  if (expectedStartIdentity) {
    // Support both durable (`<boot_id>:<start>`) and legacy (`<start>`) identities.
    const current = expectedStartIdentity.includes(':')
      ? readDurableProcessIdentity(pid)
      : readProcessStartIdentity(pid);
    if (current && current !== expectedStartIdentity) return false;
  }
  return true;
}

function buildReferenceNeedles(targetDir: string, platform: NodeJS.Platform): string[] {
  const resolved = resolve(targetDir);
  const canonical = canonicalPath(resolved);
  const needles = new Set<string>([resolved, canonical]);
  if (platform === 'darwin' || existsSync('/private/tmp')) {
    const cmp = isCaseInsensitivePlatform(platform) ? canonical.toLowerCase() : canonical;
    if (cmp.startsWith('/private/tmp/')) needles.add(canonical.slice('/private'.length));
    else if (cmp.startsWith('/tmp/')) needles.add(`/private${canonical}`);
  }
  return [...needles];
}

export async function checkTempDirProcessOccupation(
  dir: string,
  marker: BotmuxTempDirOwnershipMarker,
  opts: Pick<TempDirGuardOptions, 'platform' | 'selfCwd' | 'selfPid'> & { ignoreOwnerPid?: number } = {},
): Promise<ProcessOccupationResult> {
  const platform = opts.platform ?? process.platform;
  const selfPid = opts.selfPid ?? process.pid;
  const selfCwd = opts.selfCwd ?? (() => { try { return process.cwd(); } catch { return ''; } })();

  if (selfCwd && pathsOverlap(selfCwd, dir, platform)) {
    return { status: 'occupied', pids: [selfPid], detail: 'current process cwd is inside target directory' };
  }

  if (marker.pid && marker.pid !== selfPid && marker.pid !== opts.ignoreOwnerPid) {
    if (isPidAlive(marker.pid, marker.processStartIdentity)) {
      return { status: 'occupied', pids: [marker.pid], detail: `owner pid ${marker.pid} is still alive` };
    }
  }

  const cwdProbe = await findProcessesWithCwdUnder(dir, { platform });
  if (cwdProbe.status === 'unknown') {
    return { status: 'unknown', error: cwdProbe.error };
  }
  if (cwdProbe.pids.length > 0) {
    return { status: 'occupied', pids: cwdProbe.pids, detail: `live process cwd under dir: ${cwdProbe.pids.join(',')}` };
  }

  const excludeSelf = new Set<number>([selfPid]);
  if (opts.ignoreOwnerPid) excludeSelf.add(opts.ignoreOwnerPid);
  const needles = buildReferenceNeedles(dir, platform);
  const refs = await findLiveProcessReferences(needles, { platform, selfPid, excludePids: excludeSelf });
  if (refs === null) {
    return { status: 'unknown', error: 'live process reference probe unavailable' };
  }
  if (refs.size > 0) {
    return { status: 'occupied', pids: [], detail: `live process references path: ${[...refs].join(', ')}` };
  }

  return { status: 'free' };
}

export function checkTempDirProcessOccupationSync(
  dir: string,
  marker: BotmuxTempDirOwnershipMarker,
  opts: Pick<TempDirGuardOptions, 'platform' | 'selfCwd' | 'selfPid'> & { ignoreOwnerPid?: number } = {},
): ProcessOccupationResult {
  const platform = opts.platform ?? process.platform;
  const selfPid = opts.selfPid ?? process.pid;
  const selfCwd = opts.selfCwd ?? (() => { try { return process.cwd(); } catch { return ''; } })();

  if (selfCwd && pathsOverlap(selfCwd, dir, platform)) {
    return { status: 'occupied', pids: [selfPid], detail: 'current process cwd is inside target directory' };
  }

  if (marker.pid && marker.pid !== selfPid && marker.pid !== opts.ignoreOwnerPid) {
    if (isPidAlive(marker.pid, marker.processStartIdentity)) {
      return { status: 'occupied', pids: [marker.pid], detail: `owner pid ${marker.pid} is still alive` };
    }
  }

  const cwdProbe = findProcessesWithCwdUnderSync(dir, { platform });
  if (cwdProbe.status === 'unknown') {
    return { status: 'unknown', error: cwdProbe.error };
  }
  if (cwdProbe.pids.length > 0) {
    return { status: 'occupied', pids: cwdProbe.pids, detail: `live process cwd under dir: ${cwdProbe.pids.join(',')}` };
  }

  const excludeSelf = new Set<number>([selfPid]);
  if (opts.ignoreOwnerPid) excludeSelf.add(opts.ignoreOwnerPid);
  const needles = buildReferenceNeedles(dir, platform);
  const refs = findLiveProcessReferencesSync(needles, { platform, selfPid, excludePids: excludeSelf });
  if (refs === null) {
    return { status: 'unknown', error: 'live process reference probe unavailable' };
  }
  if (refs.size > 0) {
    return { status: 'occupied', pids: [], detail: `live process references path: ${[...refs].join(', ')}` };
  }

  return { status: 'free' };
}

// ─── Git Unpushed Commits Guard ──────────────────────────────────────────

interface DiscoveredGitRepo {
  dir: string;
  bare: boolean;
}

interface DiscoveredGitRepos {
  ok: true;
  repos: DiscoveredGitRepo[];
}

interface DiscoveredGitReposError {
  ok: false;
  error: string;
}

const GIT_DISCOVERY_MAX_DEPTH = 4;
const GIT_DISCOVERY_MAX_DIRS = 500;
const GIT_DISCOVERY_SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.cache', 'target', '.next', '.venv', 'venv']);

function isBareGitRepoDir(candidateDir: string): boolean {
  try {
    const head = lstatSync(join(candidateDir, 'HEAD'));
    const objects = lstatSync(join(candidateDir, 'objects'));
    const refs = lstatSync(join(candidateDir, 'refs'));
    return head.isFile() && !head.isSymbolicLink()
      && objects.isDirectory() && !objects.isSymbolicLink()
      && refs.isDirectory() && !refs.isSymbolicLink();
  } catch {
    return false;
  }
}

function readSubmoduleDirs(repoDir: string): string[] {
  const gmPath = join(repoDir, '.gitmodules');
  try {
    const stat = lstatSync(gmPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MARKER_MAX_BYTES) return [];
    const text = readFileSync(gmPath, 'utf8');
    const paths: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*path\s*=\s*(.+?)\s*$/.exec(line);
      if (!m) continue;
      const rel = m[1]!.trim();
      if (!rel || isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) continue;
      const candidate = resolve(repoDir, rel);
      if (isSubpathOrEqual(candidate, resolve(repoDir))) paths.push(candidate);
    }
    return paths;
  } catch {
    return [];
  }
}

function discoverGitReposInTempDir(dir: string): DiscoveredGitRepos | DiscoveredGitReposError {
  const repos: DiscoveredGitRepo[] = [];
  const seen = new Set<string>();
  let visitedDirs = 0;

  const walk = (candidateDir: string, depth: number): string | null => {
    const canon = canonicalPath(candidateDir);
    if (seen.has(canon)) return null;
    seen.add(canon);
    visitedDirs++;
    if (visitedDirs > GIT_DISCOVERY_MAX_DIRS) {
      return `git repo scan exceeded max directory limit (${GIT_DISCOVERY_MAX_DIRS})`;
    }

    let hasDotGit = false;
    const gitEntry = join(candidateDir, '.git');
    try {
      const stat = lstatSync(gitEntry);
      if (stat.isSymbolicLink()) return `symlinked .git in ${candidateDir}`;
      if (stat.isDirectory() || stat.isFile()) {
        repos.push({ dir: candidateDir, bare: false });
        hasDotGit = true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return error instanceof Error ? error.message : String(error);
      }
    }

    if (hasDotGit) {
      // Once inside a git repository, only check declared submodules instead of
      // walking hundreds of ordinary source directories (prevents false
      // max-dir errors on large monorepo clones).
      for (const subDir of readSubmoduleDirs(candidateDir)) {
        try {
          const stat = lstatSync(subDir);
          if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
        } catch { continue; }
        const subErr = walk(subDir, depth + 1);
        if (subErr) return subErr;
      }
      return null;
    }

    if (isBareGitRepoDir(candidateDir)) {
      repos.push({ dir: candidateDir, bare: true });
      return null;
    }

    if (depth >= GIT_DISCOVERY_MAX_DEPTH) return null;

    let entries: string[];
    try {
      entries = readdirSync(candidateDir);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    for (const name of entries) {
      if (GIT_DISCOVERY_SKIP_DIRS.has(name) || name === TEMP_DIR_OWNER_MARKER_FILE) continue;
      const child = join(candidateDir, name);
      let stat: Stats;
      try {
        stat = lstatSync(child);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        return error instanceof Error ? error.message : String(error);
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      const childErr = walk(child, depth + 1);
      if (childErr) return childErr;
    }
    return null;
  };

  const err = walk(dir, 0);
  if (err) return { ok: false, error: err };
  return { ok: true, repos };
}

function gitGuardEnv(ceilingDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
  };
  if (ceilingDir) env.GIT_CEILING_DIRECTORIES = ceilingDir;
  // Strip ambient git path overrides so an inherited GIT_DIR/GIT_WORK_TREE
  // can never redirect the unpushed-commit check away from the target repo.
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete env.GIT_SUPER_PREFIX;
  return env;
}

function runGitAsync(
  args: readonly string[],
  cwd: string,
  ceilingDir?: string,
): Promise<{ ok: true; stdout: string } | { ok: false; code: number | string; stderr: string }> {
  return new Promise((resolvePromise) => {
    execFile('git', [...args], {
      cwd,
      env: gitGuardEnv(ceilingDir),
      encoding: 'utf8',
      timeout: GIT_CHECK_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: GIT_CHECK_MAX_BUFFER,
    }, (error, stdout, stderr) => {
      if (error) {
        const code = (error as { code?: number | string }).code ?? 1;
        resolvePromise({ ok: false, code, stderr: (stderr || error.message || '').trim() });
        return;
      }
      resolvePromise({ ok: true, stdout: stdout.trim() });
    });
  });
}

function runGitSync(
  args: readonly string[],
  cwd: string,
  ceilingDir?: string,
): { ok: true; stdout: string } | { ok: false; code: number | string; stderr: string } {
  try {
    const stdout = execFileSync('git', [...args], {
      cwd,
      env: gitGuardEnv(ceilingDir),
      encoding: 'utf8',
      timeout: GIT_CHECK_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: GIT_CHECK_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: stdout.trim() };
  } catch (error: any) {
    const stderr = typeof error?.stderr === 'string'
      ? error.stderr
      : Buffer.isBuffer(error?.stderr) ? error.stderr.toString('utf8') : error?.message ?? '';
    return { ok: false, code: error?.status ?? error?.code ?? 1, stderr: String(stderr).trim() };
  }
}

export async function checkGitUnpushedCommits(dir: string): Promise<GitUnpushedResult> {
  const discovered = discoverGitReposInTempDir(dir);
  if (!discovered.ok) return { status: 'unknown', error: discovered.error };
  for (const repo of discovered.repos) {
    const repoDir = repo.dir;
    const ceilingDir = dirname(canonicalPath(repoDir));
    const prefix = repo.bare ? ['--git-dir', repoDir] : [];
    if (repo.bare) {
      const bare = await runGitAsync([...prefix, 'rev-parse', '--is-bare-repository'], repoDir, ceilingDir);
      if (!bare.ok || bare.stdout !== 'true') {
        return { status: 'unknown', repoDir, error: bare.ok ? 'not a bare repository' : bare.stderr || 'git rev-parse failed' };
      }
    } else {
      const top = await runGitAsync(['rev-parse', '--show-toplevel'], repoDir, ceilingDir);
      if (!top.ok || !top.stdout
        || normalizeForComparison(canonicalPath(top.stdout)) !== normalizeForComparison(canonicalPath(repoDir))) {
        return { status: 'unknown', repoDir, error: top.ok ? `git toplevel mismatch (${top.stdout})` : top.stderr || 'git rev-parse failed' };
      }
    }
    const headCheck = await runGitAsync([...prefix, 'rev-parse', '--verify', '-q', 'HEAD'], repoDir, ceilingDir);
    let includeHead = false;
    if (headCheck.ok && headCheck.stdout) {
      includeHead = true;
    } else {
      // Distinguish a legitimate unborn branch from a corrupt HEAD / git timeout.
      const symHead = await runGitAsync([...prefix, 'symbolic-ref', '-q', 'HEAD'], repoDir, ceilingDir);
      if (!symHead.ok || !symHead.stdout) {
        return { status: 'unknown', repoDir, error: headCheck.ok ? 'invalid HEAD' : headCheck.stderr || 'HEAD verification failed' };
      }
    }
    const revListArgs = includeHead
      ? [...prefix, 'rev-list', 'HEAD', '--branches', '--tags', '--glob=refs/stash*', '--not', '--remotes', '--max-count=20']
      : [...prefix, 'rev-list', '--branches', '--tags', '--glob=refs/stash*', '--not', '--remotes', '--max-count=20'];
    const revList = await runGitAsync(revListArgs, repoDir, ceilingDir);
    if (!revList.ok) {
      return { status: 'unknown', repoDir, error: revList.stderr || 'git rev-list failed' };
    }
    const commits = revList.stdout ? revList.stdout.split('\n').map(l => l.trim()).filter(Boolean) : [];
    if (commits.length > 0) {
      return { status: 'unpushed', repoDir, commits };
    }
  }
  return { status: 'clean', commits: [] };
}

export function checkGitUnpushedCommitsSync(dir: string): GitUnpushedResult {
  const discovered = discoverGitReposInTempDir(dir);
  if (!discovered.ok) return { status: 'unknown', error: discovered.error };
  for (const repo of discovered.repos) {
    const repoDir = repo.dir;
    const ceilingDir = dirname(canonicalPath(repoDir));
    const prefix = repo.bare ? ['--git-dir', repoDir] : [];
    if (repo.bare) {
      const bare = runGitSync([...prefix, 'rev-parse', '--is-bare-repository'], repoDir, ceilingDir);
      if (!bare.ok || bare.stdout !== 'true') {
        return { status: 'unknown', repoDir, error: bare.ok ? 'not a bare repository' : bare.stderr || 'git rev-parse failed' };
      }
    } else {
      const top = runGitSync(['rev-parse', '--show-toplevel'], repoDir, ceilingDir);
      if (!top.ok || !top.stdout
        || normalizeForComparison(canonicalPath(top.stdout)) !== normalizeForComparison(canonicalPath(repoDir))) {
        return { status: 'unknown', repoDir, error: top.ok ? `git toplevel mismatch (${top.stdout})` : top.stderr || 'git rev-parse failed' };
      }
    }
    const headCheck = runGitSync([...prefix, 'rev-parse', '--verify', '-q', 'HEAD'], repoDir, ceilingDir);
    let includeHead = false;
    if (headCheck.ok && headCheck.stdout) {
      includeHead = true;
    } else {
      const symHead = runGitSync([...prefix, 'symbolic-ref', '-q', 'HEAD'], repoDir, ceilingDir);
      if (!symHead.ok || !symHead.stdout) {
        return { status: 'unknown', repoDir, error: headCheck.ok ? 'invalid HEAD' : headCheck.stderr || 'HEAD verification failed' };
      }
    }
    const revListArgs = includeHead
      ? [...prefix, 'rev-list', 'HEAD', '--branches', '--tags', '--glob=refs/stash*', '--not', '--remotes', '--max-count=20']
      : [...prefix, 'rev-list', '--branches', '--tags', '--glob=refs/stash*', '--not', '--remotes', '--max-count=20'];
    const revList = runGitSync(revListArgs, repoDir, ceilingDir);
    if (!revList.ok) {
      return { status: 'unknown', repoDir, error: revList.stderr || 'git rev-list failed' };
    }
    const commits = revList.stdout ? revList.stdout.split('\n').map(l => l.trim()).filter(Boolean) : [];
    if (commits.length > 0) {
      return { status: 'unpushed', repoDir, commits };
    }
  }
  return { status: 'clean', commits: [] };
}

// ─── Core Guarded Evaluation & Removal ───────────────────────────────────

interface PreRemovalCheckResult {
  proceed: true;
  canonicalTarget: string;
  inode: number;
  dev: number;
  uid: number;
  marker: BotmuxTempDirOwnershipMarker;
}

function evaluateOwnershipAndAge(
  targetPath: string,
  opts: SessionTempCleanupOptions,
): PreRemovalCheckResult | { proceed: false; result: TempDirCleanupItemResult } {
  const exitKind: TempDirExitKind = opts.exitKind ?? 'normal';
  const boundary = validateTempDirBoundary(targetPath, opts);
  if (!boundary.ok) {
    return {
      proceed: false,
      result: { path: targetPath, action: 'skipped', reason: boundary.reason, detail: boundary.detail, exitKind },
    };
  }

  const markerRes = readTempDirOwnershipMarker(boundary.canonicalTarget, opts);
  if (markerRes.status === 'missing') {
    return {
      proceed: false,
      result: {
        path: boundary.canonicalTarget,
        action: 'skipped',
        reason: 'missing_ownership_marker',
        detail: `missing ${TEMP_DIR_OWNER_MARKER_FILE}`,
        exitKind,
      },
    };
  }
  if (markerRes.status === 'invalid') {
    return {
      proceed: false,
      result: {
        path: boundary.canonicalTarget,
        action: 'skipped',
        reason: 'ownership_mismatch',
        detail: markerRes.detail,
        exitKind,
      },
    };
  }

  const { marker } = markerRes;
  if (opts.expectedSessionId && marker.sessionId !== opts.expectedSessionId) {
    return {
      proceed: false,
      result: {
        path: boundary.canonicalTarget,
        action: 'skipped',
        reason: 'ownership_mismatch',
        detail: `session mismatch (${marker.sessionId} != ${opts.expectedSessionId})`,
        exitKind,
      },
    };
  }
  if (opts.expectedOwnerToken && marker.ownerToken !== opts.expectedOwnerToken) {
    return {
      proceed: false,
      result: {
        path: boundary.canonicalTarget,
        action: 'skipped',
        reason: 'ownership_mismatch',
        detail: 'ownerToken mismatch',
        exitKind,
      },
    };
  }
  if (opts.expectedDataDir && marker.dataDir) {
    const platform = opts.platform ?? process.platform;
    if (normalizeForComparison(canonicalPath(marker.dataDir), platform)
      !== normalizeForComparison(canonicalPath(opts.expectedDataDir), platform)) {
      return {
        proceed: false,
        result: {
          path: boundary.canonicalTarget,
          action: 'skipped',
          reason: 'ownership_mismatch',
          detail: `dataDir mismatch (${marker.dataDir} != ${opts.expectedDataDir})`,
          exitKind,
        },
      };
    }
  }

  if (opts.minAgeMs !== undefined) {
    const now = opts.now ?? Date.now();
    const ageByMarker = now - marker.createdAtMs;
    const ageByMtime = now - boundary.stat.mtimeMs;
    if (ageByMarker < opts.minAgeMs || ageByMtime < opts.minAgeMs) {
      return {
        proceed: false,
        result: {
          path: boundary.canonicalTarget,
          action: 'skipped',
          reason: 'age_below_threshold',
          detail: `age ${Math.floor(Math.min(ageByMarker, ageByMtime) / 1000)}s < ${Math.floor(opts.minAgeMs / 1000)}s`,
          exitKind,
        },
      };
    }
  }

  return {
    proceed: true,
    canonicalTarget: boundary.canonicalTarget,
    inode: boundary.stat.ino,
    dev: boundary.stat.dev,
    uid: boundary.stat.uid,
    marker,
  };
}

function verifyToctouBeforeDelete(
  pre: PreRemovalCheckResult,
  opts: SessionTempCleanupOptions,
): boolean {
  let current: Stats;
  try {
    current = lstatSync(pre.canonicalTarget);
  } catch {
    return false;
  }
  if (!current.isDirectory() || current.isSymbolicLink()) return false;
  if (current.ino !== pre.inode || current.dev !== pre.dev || current.uid !== pre.uid) return false;
  if (findProtectedPathViolation(pre.canonicalTarget, opts)) return false;
  const recheckMarker = readTempDirOwnershipMarker(pre.canonicalTarget, opts);
  if (
    recheckMarker.status !== 'ok'
    || recheckMarker.marker.sessionId !== pre.marker.sessionId
    || recheckMarker.marker.ownerToken !== pre.marker.ownerToken
    || recheckMarker.marker.createdAtMs !== pre.marker.createdAtMs
  ) {
    return false;
  }
  if (opts.minAgeMs !== undefined) {
    const now = opts.now ?? Date.now();
    if (now - current.mtimeMs < opts.minAgeMs) return false;
  }
  return true;
}

/**
 * Remove directory contents before removing `.botmux-temp-owner.json` and the
 * directory itself. If SIGKILL strikes halfway through a large `node_modules`
 * deletion, the ownership marker remains intact so later recovery / orphan
 * sweeps can still prove ownership and finish reclaiming the residue.
 */
async function removeTempDirMarkerLast(canonicalTarget: string): Promise<void> {
  const entries = readdirSync(canonicalTarget);
  for (const name of entries) {
    if (name === TEMP_DIR_OWNER_MARKER_FILE) continue;
    await rm(join(canonicalTarget, name), { recursive: true, force: true });
  }
  try { unlinkSync(markerFilePath(canonicalTarget)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    rmdirSync(canonicalTarget);
  } catch {
    await rm(canonicalTarget, { recursive: true, force: true });
  }
}

function removeTempDirMarkerLastSync(canonicalTarget: string): void {
  const entries = readdirSync(canonicalTarget);
  for (const name of entries) {
    if (name === TEMP_DIR_OWNER_MARKER_FILE) continue;
    rmSync(join(canonicalTarget, name), { recursive: true, force: true });
  }
  try { unlinkSync(markerFilePath(canonicalTarget)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    rmdirSync(canonicalTarget);
  } catch {
    rmSync(canonicalTarget, { recursive: true, force: true });
  }
}

export async function cleanupTempDirIfSafe(
  targetPath: string,
  opts: SessionTempCleanupOptions = {},
): Promise<TempDirCleanupItemResult> {
  const exitKind: TempDirExitKind = opts.exitKind ?? 'normal';
  const pre = evaluateOwnershipAndAge(targetPath, opts);
  if (!pre.proceed) return pre.result;

  if (opts.resolveTaskState) {
    const taskState = await opts.resolveTaskState(pre.marker);
    if (taskState !== 'terminal') {
      return {
        path: pre.canonicalTarget,
        action: 'skipped',
        reason: 'task_not_terminal',
        detail: `task state is ${taskState}`,
        exitKind,
      };
    }
  }

  const procStatus = opts.processChecker
    ? await opts.processChecker(pre.canonicalTarget, pre.marker)
    : await checkTempDirProcessOccupation(pre.canonicalTarget, pre.marker, opts);
  if (procStatus.status === 'unknown') {
    return {
      path: pre.canonicalTarget,
      action: 'skipped',
      reason: 'process_probe_unknown',
      detail: procStatus.error,
      exitKind,
    };
  }
  if (procStatus.status === 'occupied') {
    return {
      path: pre.canonicalTarget,
      action: 'skipped',
      reason: 'process_occupied',
      detail: procStatus.detail,
      occupyingPids: procStatus.pids,
      exitKind,
    };
  }

  const gitStatus = opts.gitChecker
    ? await opts.gitChecker(pre.canonicalTarget)
    : await checkGitUnpushedCommits(pre.canonicalTarget);
  if (gitStatus.status === 'unknown') {
    return {
      path: pre.canonicalTarget,
      action: 'skipped',
      reason: 'git_check_failed',
      detail: gitStatus.error,
      exitKind,
    };
  }
  if (gitStatus.status === 'unpushed') {
    return {
      path: pre.canonicalTarget,
      action: 'skipped',
      reason: 'unpushed_commits',
      detail: `${gitStatus.commits.length} unpushed commit(s) in ${gitStatus.repoDir}`,
      unpushedCommits: gitStatus.commits,
      exitKind,
    };
  }

  if (opts.dryRun) {
    return { path: pre.canonicalTarget, action: 'would_remove', exitKind };
  }

  if (!verifyToctouBeforeDelete(pre, opts)) {
    return {
      path: pre.canonicalTarget,
      action: 'skipped',
      reason: 'toctou_changed',
      detail: 'directory inode, marker, or mtime changed before removal',
      exitKind,
    };
  }

  try {
    await removeTempDirMarkerLast(pre.canonicalTarget);
    return { path: pre.canonicalTarget, action: 'removed', exitKind };
  } catch (error) {
    return {
      path: pre.canonicalTarget,
      action: 'skipped',
      reason: 'remove_failed',
      detail: error instanceof Error ? error.message : String(error),
      exitKind,
    };
  }
}

export function cleanupTempDirIfSafeSync(
  targetPath: string,
  opts: SessionTempCleanupOptions = {},
): TempDirCleanupItemResult {
  const exitKind: TempDirExitKind = opts.exitKind ?? 'normal';
  const pre = evaluateOwnershipAndAge(targetPath, opts);
  if (!pre.proceed) return pre.result;

  const procStatus = opts.processCheckerSync
    ? opts.processCheckerSync(pre.canonicalTarget, pre.marker)
    : checkTempDirProcessOccupationSync(pre.canonicalTarget, pre.marker, opts);
  if (procStatus.status === 'unknown') {
    return {
      path: pre.canonicalTarget,
      action: 'skipped',
      reason: 'process_probe_unknown',
      detail: procStatus.error,
      exitKind,
    };
  }
  if (procStatus.status === 'occupied') {
    return {
      path: pre.canonicalTarget,
      action: 'skipped',
      reason: 'process_occupied',
      detail: procStatus.detail,
      occupyingPids: procStatus.pids,
      exitKind,
    };
  }

  const gitStatus = opts.gitCheckerSync
    ? opts.gitCheckerSync(pre.canonicalTarget)
    : checkGitUnpushedCommitsSync(pre.canonicalTarget);
  if (gitStatus.status === 'unknown') {
    return {
      path: pre.canonicalTarget,
      action: 'skipped',
      reason: 'git_check_failed',
      detail: gitStatus.error,
      exitKind,
    };
  }
  if (gitStatus.status === 'unpushed') {
    return {
      path: pre.canonicalTarget,
      action: 'skipped',
      reason: 'unpushed_commits',
      detail: `${gitStatus.commits.length} unpushed commit(s) in ${gitStatus.repoDir}`,
      unpushedCommits: gitStatus.commits,
      exitKind,
    };
  }

  if (opts.dryRun) {
    return { path: pre.canonicalTarget, action: 'would_remove', exitKind };
  }

  if (!verifyToctouBeforeDelete(pre, opts)) {
    return {
      path: pre.canonicalTarget,
      action: 'skipped',
      reason: 'toctou_changed',
      detail: 'directory inode, marker, or mtime changed before removal',
      exitKind,
    };
  }

  try {
    removeTempDirMarkerLastSync(pre.canonicalTarget);
    return { path: pre.canonicalTarget, action: 'removed', exitKind };
  } catch (error) {
    return {
      path: pre.canonicalTarget,
      action: 'skipped',
      reason: 'remove_failed',
      detail: error instanceof Error ? error.message : String(error),
      exitKind,
    };
  }
}

// ─── Per-Session Durable Temp Dir Registry ───────────────────────────────

function safeSessionFileSegment(sessionId: string): string {
  if (SAFE_SESSION_SEGMENT.test(sessionId) && sessionId !== '.' && sessionId !== '..') {
    return sessionId;
  }
  return `sha256-${createHash('sha256').update(sessionId).digest('hex')}`;
}

export function sessionTempRegistryFilePath(dataDir: string, sessionId: string): string {
  return join(resolve(dataDir), 'session-temp-registry', `${safeSessionFileSegment(sessionId)}.json`);
}

interface SessionTempRegistryFile {
  version: 1;
  sessionId: string;
  entries: RegisteredTempDirEntry[];
}

export function readSessionTempRegistry(dataDir: string, sessionId: string): RegisteredTempDirEntry[] {
  const filePath = sessionTempRegistryFilePath(dataDir, sessionId);
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<SessionTempRegistryFile>;
    if (parsed?.version !== 1 || parsed.sessionId !== sessionId || !Array.isArray(parsed.entries)) return [];
    return parsed.entries.filter(
      (e): e is RegisteredTempDirEntry =>
        !!e && typeof e === 'object'
        && typeof e.path === 'string' && e.path.trim().length > 0
        && e.sessionId === sessionId
        && typeof e.createdAtMs === 'number' && Number.isFinite(e.createdAtMs),
    );
  } catch {
    return [];
  }
}

function writeSessionTempRegistry(dataDir: string, sessionId: string, entries: readonly RegisteredTempDirEntry[]): void {
  const filePath = sessionTempRegistryFilePath(dataDir, sessionId);
  if (entries.length === 0) {
    try { unlinkSync(filePath); } catch { /* absent */ }
    return;
  }
  const payload: SessionTempRegistryFile = {
    version: 1,
    sessionId,
    entries: [...entries],
  };
  writeAtomicJsonFile(filePath, payload);
}

export function registerSessionTempDir(
  dirPath: string,
  opts: RegisterTempDirOptions,
): { entry: RegisteredTempDirEntry; marker: BotmuxTempDirOwnershipMarker } {
  const marker = writeTempDirOwnershipMarker(dirPath, opts);
  const entry: RegisteredTempDirEntry = {
    path: marker.registeredPath,
    sessionId: opts.sessionId,
    ...(marker.ownerToken ? { ownerToken: marker.ownerToken } : {}),
    ...(marker.taskId ? { taskId: marker.taskId } : {}),
    ...(marker.kind ? { kind: marker.kind } : {}),
    createdAtMs: marker.createdAtMs,
  };
  if (opts.dataDir) {
    const existing = readSessionTempRegistry(opts.dataDir, opts.sessionId);
    const platform = opts.platform ?? process.platform;
    const norm = normalizeForComparison(entry.path, platform);
    const merged = existing.filter(e => normalizeForComparison(e.path, platform) !== norm);
    merged.push(entry);
    writeSessionTempRegistry(opts.dataDir, opts.sessionId, merged);
  }
  return { entry, marker };
}

export function unregisterSessionTempDir(
  dirPath: string,
  dataDir: string,
  sessionId: string,
  platform: NodeJS.Platform = process.platform,
  guardOpts: Pick<
    TempDirGuardOptions,
    'allowedTempRoots' | 'homeDir' | 'sourceDirs' | 'activeSessionDirs' | 'extraProtectedPaths' | 'uid'
  > = {},
): boolean {
  const existing = readSessionTempRegistry(dataDir, sessionId);
  const norm = normalizeForComparison(canonicalPath(dirPath), platform);
  const next = existing.filter(e => normalizeForComparison(canonicalPath(e.path), platform) !== norm);
  const removedFromRegistry = next.length !== existing.length;
  if (removedFromRegistry) {
    writeSessionTempRegistry(dataDir, sessionId, next);
  }
  // Also strip the ownership marker (strictly within validated temp boundary
  // and only when owned by `sessionId`) so an explicitly unregistered directory
  // cannot later be reaped by an orphan sweep.
  let removedMarker = false;
  const boundary = validateTempDirBoundary(dirPath, { ...guardOpts, dataDir, platform });
  if (boundary.ok) {
    const markerRes = readTempDirOwnershipMarker(boundary.canonicalTarget, { platform, uid: guardOpts.uid });
    if (markerRes.status === 'ok' && markerRes.marker.sessionId === sessionId) {
      const mPath = markerFilePath(boundary.canonicalTarget);
      try {
        const mStat = lstatSync(mPath);
        if (mStat.isFile() && !mStat.isSymbolicLink()) {
          unlinkSync(mPath);
          removedMarker = true;
        }
      } catch { /* best-effort */ }
    }
  }
  return removedFromRegistry || removedMarker;
}

/**
 * Fail-closed lookup of all active session working directories across every bot
 * store under `dataDir`. Returns `{ ok: true, dirs: [] }` only when `dataDir`
 * itself does not exist yet (e.g., isolated standalone invocation).
 */
export function resolveActiveSessionDirsFailClosed(
  dataDir: string | undefined,
): { ok: true; dirs: string[] } | { ok: false; error: string } {
  if (!dataDir || !existsSync(dataDir)) {
    return { ok: true, dirs: [] };
  }
  try {
    return { ok: true, dirs: [...sessionStore.listActiveSessionWorkingDirsAcrossStores(dataDir)] };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function reconcileRegistryAfterCleanup(
  dataDir: string,
  sessionId: string,
  reclaimedNormKeys: ReadonlySet<string>,
  platform: NodeJS.Platform = process.platform,
): void {
  if (!dataDir || reclaimedNormKeys.size === 0) return;
  // Re-read the registry immediately before saving so any temp dir registered
  // concurrently while async cleanup was running is preserved (no lost update).
  const latest = readSessionTempRegistry(dataDir, sessionId);
  if (latest.length === 0) return;
  const kept = latest.filter(e => !reclaimedNormKeys.has(normalizeForComparison(canonicalPath(e.path), platform)));
  if (kept.length !== latest.length) {
    writeSessionTempRegistry(dataDir, sessionId, kept);
  }
}

export async function cleanupRegisteredTempDirsForSession(
  dataDir: string,
  sessionId: string,
  opts: Omit<SessionTempCleanupOptions, 'expectedSessionId' | 'expectedDataDir'> & {
    extraEntries?: readonly RegisteredTempDirEntry[];
  } = {},
): Promise<TempDirCleanupItemResult[]> {
  const exitKind: TempDirExitKind = opts.exitKind ?? 'normal';
  const platform = opts.platform ?? process.platform;
  const diskEntries = dataDir ? readSessionTempRegistry(dataDir, sessionId) : [];
  const allEntries = deduplicateEntries([...diskEntries, ...(opts.extraEntries ?? [])], platform);
  if (allEntries.length === 0) return [];

  const results: TempDirCleanupItemResult[] = [];
  const reclaimedKeys = new Set<string>();
  for (const entry of allEntries) {
    const res = await cleanupTempDirIfSafe(entry.path, {
      ...opts,
      dataDir: opts.dataDir ?? dataDir,
      expectedSessionId: sessionId,
      expectedOwnerToken: opts.expectedOwnerToken ?? entry.ownerToken,
      expectedDataDir: dataDir || undefined,
    });
    results.push(res);
    if (res.action === 'removed' || res.reason === 'not_found') {
      reclaimedKeys.add(normalizeForComparison(canonicalPath(entry.path), platform));
      reclaimedKeys.add(normalizeForComparison(canonicalPath(res.path), platform));
    } else if (!opts.dryRun && shouldMarkTerminalOnSkip(exitKind, res.reason)) {
      markRegisteredTempDirTerminal(entry.path, sessionId, {
        ...opts,
        dataDir: opts.dataDir ?? dataDir,
        expectedOwnerToken: opts.expectedOwnerToken ?? entry.ownerToken,
      });
    }
  }
  if (dataDir && !opts.dryRun) {
    reconcileRegistryAfterCleanup(dataDir, sessionId, reclaimedKeys, platform);
  }
  return results;
}

export function cleanupRegisteredTempDirsForSessionSync(
  dataDir: string,
  sessionId: string,
  opts: Omit<SessionTempCleanupOptions, 'expectedSessionId' | 'expectedDataDir'> & {
    extraEntries?: readonly RegisteredTempDirEntry[];
  } = {},
): TempDirCleanupItemResult[] {
  const exitKind: TempDirExitKind = opts.exitKind ?? 'normal';
  const platform = opts.platform ?? process.platform;
  const diskEntries = dataDir ? readSessionTempRegistry(dataDir, sessionId) : [];
  const allEntries = deduplicateEntries([...diskEntries, ...(opts.extraEntries ?? [])], platform);
  if (allEntries.length === 0) return [];

  const results: TempDirCleanupItemResult[] = [];
  const reclaimedKeys = new Set<string>();
  for (const entry of allEntries) {
    const res = cleanupTempDirIfSafeSync(entry.path, {
      ...opts,
      dataDir: opts.dataDir ?? dataDir,
      expectedSessionId: sessionId,
      expectedOwnerToken: opts.expectedOwnerToken ?? entry.ownerToken,
      expectedDataDir: dataDir || undefined,
    });
    results.push(res);
    if (res.action === 'removed' || res.reason === 'not_found') {
      reclaimedKeys.add(normalizeForComparison(canonicalPath(entry.path), platform));
      reclaimedKeys.add(normalizeForComparison(canonicalPath(res.path), platform));
    } else if (!opts.dryRun && shouldMarkTerminalOnSkip(exitKind, res.reason)) {
      markRegisteredTempDirTerminal(entry.path, sessionId, {
        ...opts,
        dataDir: opts.dataDir ?? dataDir,
        expectedOwnerToken: opts.expectedOwnerToken ?? entry.ownerToken,
      });
    }
  }
  if (dataDir && !opts.dryRun) {
    reconcileRegistryAfterCleanup(dataDir, sessionId, reclaimedKeys, platform);
  }
  return results;
}

function deduplicateEntries(
  entries: readonly RegisteredTempDirEntry[],
  platform: NodeJS.Platform = process.platform,
): RegisteredTempDirEntry[] {
  const map = new Map<string, RegisteredTempDirEntry>();
  for (const entry of entries) {
    map.set(normalizeForComparison(canonicalPath(entry.path), platform), entry);
  }
  return [...map.values()];
}

// ─── Session Temp Lifecycle Tracker & Exit Hooks ─────────────────────────

export interface SessionTempDirTrackerOptions extends TempDirGuardOptions {
  sessionId: string;
  dataDir?: string;
  taskId?: string;
  ownerToken?: string;
  pid?: number;
  processStartIdentity?: string;
}

export class SessionTempDirTracker {
  readonly sessionId: string;
  readonly dataDir?: string;
  readonly ownerToken: string;
  private readonly opts: SessionTempDirTrackerOptions;
  private readonly entries = new Map<string, RegisteredTempDirEntry>();
  private disarmed = false;
  private cleanupPromise: Promise<TempDirCleanupItemResult[]> | null = null;
  private lastResults: TempDirCleanupItemResult[] | null = null;

  constructor(opts: SessionTempDirTrackerOptions) {
    this.sessionId = opts.sessionId;
    this.dataDir = opts.dataDir;
    this.ownerToken = opts.ownerToken ?? randomBytes(12).toString('hex');
    this.opts = opts;
  }

  register(
    dirPath: string,
    extra: { taskId?: string; kind?: TempDirKind } = {},
  ): { entry: RegisteredTempDirEntry; marker: BotmuxTempDirOwnershipMarker } {
    const result = registerSessionTempDir(dirPath, {
      ...this.opts,
      sessionId: this.sessionId,
      dataDir: this.dataDir,
      ownerToken: this.ownerToken,
      taskId: extra.taskId ?? this.opts.taskId,
      kind: extra.kind,
      pid: this.opts.pid,
      processStartIdentity: this.opts.processStartIdentity,
    });
    const key = normalizeForComparison(result.entry.path, this.opts.platform);
    this.entries.set(key, result.entry);
    return result;
  }

  createAndRegister(
    suffix: string,
    extra: { tempRoot?: string; taskId?: string; kind?: TempDirKind } = {},
  ): { path: string; entry: RegisteredTempDirEntry; marker: BotmuxTempDirOwnershipMarker } {
    const safeSuffix = suffix.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'session';
    const root = extra.tempRoot ?? this.opts.allowedTempRoots?.[0] ?? tmpdir();
    const created = mkdtempSync(join(root, `${TEMP_DIR_PREFIX}${safeSuffix}-`));
    try {
      const reg = this.register(created, extra);
      return { path: reg.entry.path, ...reg };
    } catch (error) {
      try { rmSync(created, { recursive: true, force: true }); } catch { /* best-effort */ }
      throw error;
    }
  }

  unregister(dirPath: string): boolean {
    const key = normalizeForComparison(canonicalPath(dirPath), this.opts.platform);
    const inMem = this.entries.delete(key);
    const onDisk = this.dataDir
      ? unregisterSessionTempDir(dirPath, this.dataDir, this.sessionId, this.opts.platform, this.opts)
      : false;
    return inMem || onDisk;
  }

  list(): RegisteredTempDirEntry[] {
    const disk = this.dataDir ? readSessionTempRegistry(this.dataDir, this.sessionId) : [];
    return deduplicateEntries([...disk, ...this.entries.values()], this.opts.platform);
  }

  /** Disarm automatic exit cleanup (used on suspend / transfer / surviving-pane detach). */
  disarm(): void {
    this.disarmed = true;
  }

  isDisarmed(): boolean {
    return this.disarmed;
  }

  async cleanup(
    exitKind: TempDirExitKind = 'normal',
    overrides: Partial<SessionTempCleanupOptions> = {},
  ): Promise<TempDirCleanupItemResult[]> {
    if (this.disarmed && exitKind !== 'manual') return [];
    if (this.lastResults && exitKind !== 'manual') return this.lastResults;
    if (this.cleanupPromise && exitKind !== 'manual') return this.cleanupPromise;

    const run = async (): Promise<TempDirCleanupItemResult[]> => {
      const results = await cleanupRegisteredTempDirsForSession(this.dataDir ?? '', this.sessionId, {
        ...this.opts,
        ...overrides,
        exitKind,
        ignoreOwnerPid: overrides.ignoreOwnerPid ?? this.opts.pid ?? process.pid,
        extraEntries: [...this.entries.values()],
      });
      if (!overrides.dryRun) {
        for (const r of results) {
          if (r.action === 'removed' || r.reason === 'not_found') {
            this.entries.delete(normalizeForComparison(canonicalPath(r.path), this.opts.platform));
          }
        }
        if (exitKind !== 'manual') {
          this.lastResults = results;
        }
      }
      return results;
    };

    if (exitKind === 'manual') return run();
    this.cleanupPromise = run().finally(() => { this.cleanupPromise = null; });
    return this.cleanupPromise;
  }

  cleanupSync(
    exitKind: TempDirExitKind = 'normal',
    overrides: Partial<SessionTempCleanupOptions> = {},
  ): TempDirCleanupItemResult[] {
    if (this.disarmed && exitKind !== 'manual') return [];
    if (this.lastResults && exitKind !== 'manual') return this.lastResults;
    const results = cleanupRegisteredTempDirsForSessionSync(this.dataDir ?? '', this.sessionId, {
      ...this.opts,
      ...overrides,
      exitKind,
      ignoreOwnerPid: overrides.ignoreOwnerPid ?? this.opts.pid ?? process.pid,
      extraEntries: [...this.entries.values()],
    });
    if (!overrides.dryRun) {
      for (const r of results) {
        if (r.action === 'removed' || r.reason === 'not_found') {
          this.entries.delete(normalizeForComparison(canonicalPath(r.path), this.opts.platform));
        }
      }
      if (exitKind !== 'manual') {
        this.lastResults = results;
      }
    }
    return results;
  }
}

export interface ProcessEventTarget {
  on(event: string, listener: (...args: any[]) => void): unknown;
  removeListener(event: string, listener: (...args: any[]) => void): unknown;
}

export interface SessionTempExitHookOptions {
  target?: ProcessEventTarget;
  /** Called after cleanup on SIGINT/SIGTERM (e.g. `code => process.exit(code)`). */
  onSignalExit?: (signal: 'SIGINT' | 'SIGTERM', exitCode: number, results: TempDirCleanupItemResult[]) => void;
  /** Called after cleanup on uncaughtException/unhandledRejection. */
  onFatalExit?: (kind: 'uncaughtException' | 'unhandledRejection', error: unknown, results: TempDirCleanupItemResult[]) => void;
  /** Called on normal process `exit` backstop. */
  onProcessExit?: (code: number, results: TempDirCleanupItemResult[]) => void;
}

/**
 * Bind normal exit, SIGINT/SIGTERM, and abnormal exit (`uncaughtException` /
 * `unhandledRejection`) hooks to a {@link SessionTempDirTracker}.
 */
export function installSessionTempExitHooks(
  tracker: SessionTempDirTracker,
  opts: SessionTempExitHookOptions = {},
): { dispose: () => void } {
  const target: ProcessEventTarget = opts.target ?? process;
  let disposed = false;

  const onSigInt = () => {
    const results = tracker.cleanupSync('SIGINT');
    opts.onSignalExit?.('SIGINT', 130, results);
  };
  const onSigTerm = () => {
    const results = tracker.cleanupSync('SIGTERM');
    opts.onSignalExit?.('SIGTERM', 143, results);
  };
  const onUncaughtException = (err: unknown) => {
    const results = tracker.cleanupSync('abnormal');
    opts.onFatalExit?.('uncaughtException', err, results);
  };
  const onUnhandledRejection = (reason: unknown) => {
    const results = tracker.cleanupSync('abnormal');
    opts.onFatalExit?.('unhandledRejection', reason, results);
  };
  const onExit = (code: number) => {
    const results = tracker.cleanupSync(code === 0 ? 'normal' : 'abnormal');
    opts.onProcessExit?.(code, results);
  };

  target.on('SIGINT', onSigInt);
  target.on('SIGTERM', onSigTerm);
  target.on('uncaughtException', onUncaughtException);
  target.on('unhandledRejection', onUnhandledRejection);
  target.on('exit', onExit);

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      target.removeListener('SIGINT', onSigInt);
      target.removeListener('SIGTERM', onSigTerm);
      target.removeListener('uncaughtException', onUncaughtException);
      target.removeListener('unhandledRejection', onUnhandledRejection);
      target.removeListener('exit', onExit);
    },
  };
}

// ─── Orphan Fallback Sweep (>24h, Free, Terminal Task, Default Dry-Run) ──

function readWorkflowRunStatus(
  dataDir: string,
  taskId: string,
  homeDir?: string,
): TaskTerminalState | null {
  if (!/^[A-Za-z0-9._-]+$/.test(taskId) || taskId === '.' || taskId === '..' || taskId.includes('..')) {
    return null;
  }
  const home = resolve(homeDir ?? homedir());
  const candidateRoots: string[] = [
    join(home, '.botmux', 'v3-runs'),
  ];
  const envBotmuxHome = process.env.BOTMUX_HOME?.trim();
  if (envBotmuxHome) candidateRoots.push(join(resolve(envBotmuxHome), 'v3-runs'));
  if (dataDir) {
    candidateRoots.push(join(resolve(dataDir), 'v3-runs'));
    candidateRoots.push(join(resolve(dataDir), 'workflows', 'v3', 'runs'));
  }

  let runDir: string | undefined;
  for (const root of candidateRoots) {
    const candidate = join(root, taskId);
    if (existsSync(candidate)) {
      runDir = candidate;
      break;
    }
  }
  if (!runDir) return null;
  const statePath = join(runDir, 'STATE');
  if (!existsSync(statePath)) return 'unknown';
  try {
    const text = readFileSync(statePath, 'utf8');
    // STATE can be JSON or line-oriented `runStatus: <status>` / `status: <status>`.
    try {
      const parsed = JSON.parse(text) as { runStatus?: unknown; status?: unknown };
      const raw = typeof parsed.runStatus === 'string' ? parsed.runStatus : typeof parsed.status === 'string' ? parsed.status : '';
      if (WORKFLOW_TERMINAL_STATUSES.has(raw.toLowerCase())) return 'terminal';
      if (WORKFLOW_ACTIVE_STATUSES.has(raw.toLowerCase())) return 'active';
    } catch {
      const m = /(?:^|\n)\s*(?:runStatus|status)\s*[:=]\s*([A-Za-z_-]+)/i.exec(text);
      if (m) {
        const raw = m[1].toLowerCase();
        if (WORKFLOW_TERMINAL_STATUSES.has(raw)) return 'terminal';
        if (WORKFLOW_ACTIVE_STATUSES.has(raw)) return 'active';
      }
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export function defaultResolveOrphanTaskState(
  marker: BotmuxTempDirOwnershipMarker,
  ctx: {
    dataDir: string;
    homeDir?: string;
    activeSessionIds: ReadonlySet<string>;
    readSessionRowCopies?: typeof sessionStore.readSessionRowCopiesAcrossStores;
  },
): TaskTerminalState {
  if (ctx.activeSessionIds.has(marker.sessionId)) return 'active';

  // Always prefer the authoritative daemon/caller `ctx.dataDir` first so an
  // untrusted `marker.dataDir` pointing to an empty directory can never bypass
  // cross-bot active-session checks.
  const dataDirsToCheck: string[] = [];
  if (ctx.dataDir) dataDirsToCheck.push(ctx.dataDir);
  if (marker.dataDir && (!ctx.dataDir || canonicalPath(marker.dataDir) !== canonicalPath(ctx.dataDir))) {
    dataDirsToCheck.push(marker.dataDir);
  }
  const primaryDataDir = dataDirsToCheck[0] ?? '';

  let workflowAlreadyTerminal = false;
  if (marker.taskId) {
    const workflowState = readWorkflowRunStatus(primaryDataDir, marker.taskId, ctx.homeDir);
    if (workflowState === 'active' || workflowState === 'unknown') return workflowState;
    if (workflowState === 'terminal') workflowAlreadyTerminal = true;
  }

  return checkSessionRowsTerminal(marker, dataDirsToCheck, ctx.readSessionRowCopies, workflowAlreadyTerminal);
}

function checkSessionRowsTerminal(
  marker: BotmuxTempDirOwnershipMarker,
  dataDirs: readonly string[],
  readSessionRowCopies: typeof sessionStore.readSessionRowCopiesAcrossStores = sessionStore.readSessionRowCopiesAcrossStores,
  workflowAlreadyTerminal: boolean,
): TaskTerminalState {
  let sawClosedMatch = false;
  for (const dataDir of dataDirs) {
    if (!dataDir || !existsSync(dataDir)) continue;
    try {
      const { matches, unreadableStores } = readSessionRowCopies(marker.sessionId, dataDir);
      if (unreadableStores > 0) return 'unknown';
      if (matches.length > 0) {
        if (matches.some(row => row.status !== 'closed')) return 'active';
        sawClosedMatch = true;
      }
    } catch {
      return 'unknown';
    }
  }
  if (sawClosedMatch) return 'terminal';
  if (workflowAlreadyTerminal) return 'terminal';
  if (marker.taskState === 'terminal') {
    if (marker.pid && isPidAlive(marker.pid, marker.processStartIdentity)) return 'active';
    return 'terminal';
  }
  return 'unknown';
}

export interface OrphanBotmuxTempSweepOptions extends TempDirGuardOptions {
  /** Minimum directory age in milliseconds. Defaults to 24 hours. */
  minAgeMs?: number;
  /** Default `true`: report `would_remove` without deleting anything. */
  dryRun?: boolean;
  /** Active session IDs across all bots (never treated as terminal). */
  activeSessionIds?: ReadonlySet<string>;
  /** Custom task-state resolver (defaults to session-store + workflow-run + marker check). */
  resolveTaskState?: (marker: BotmuxTempDirOwnershipMarker) => Promise<TaskTerminalState> | TaskTerminalState;
  /** Override session row lookup for tests. */
  readSessionRowCopies?: typeof sessionStore.readSessionRowCopiesAcrossStores;
  /**
   * Optional per-candidate hook checked immediately before evaluating each
   * directory so mid-sweep config toggles (`enabled: false` / `dryRun: true`)
   * and newly spawned active sessions take effect without waiting for the next
   * round.
   */
  beforeCandidate?: () => {
    stop?: boolean;
    dryRun?: boolean;
    extraActiveSessionIds?: Iterable<string>;
    extraActiveSessionDirs?: Iterable<string>;
  };
}

export interface OrphanBotmuxTempSweepReport {
  dryRun: boolean;
  minAgeMs: number;
  scanned: number;
  removed: string[];
  wouldRemove: string[];
  skipped: TempDirCleanupItemResult[];
  results: TempDirCleanupItemResult[];
}

export async function sweepOrphanBotmuxTempDirs(
  opts: OrphanBotmuxTempSweepOptions = {},
): Promise<OrphanBotmuxTempSweepReport> {
  const dryRun = opts.dryRun ?? true;
  const minAgeMs = opts.minAgeMs ?? DEFAULT_ORPHAN_TEMP_MAX_AGE_MS;
  const platform = opts.platform ?? process.platform;
  const roots = resolveAllowedTempRoots(opts);
  const activeSessionIds = opts.activeSessionIds ?? new Set<string>();
  const dataDir = opts.dataDir ?? '';

  // Include active sessions' scratch trees in protected paths automatically.
  const activeScratchDirs: string[] = [];
  if (dataDir && activeSessionIds.size > 0) {
    for (const sid of activeSessionIds) {
      activeScratchDirs.push(sessionTempDir(dataDir, sid));
      activeScratchDirs.push(sessionTempDirWithoutAlias(dataDir, sid));
    }
  }
  const combinedActiveSessionDirs = [
    ...(opts.activeSessionDirs ?? []),
    ...activeScratchDirs,
  ];

  // Deduplicate scanned roots by canonical path so `/tmp` and `/private/tmp`
  // on macOS are never scanned twice.
  const canonicalRoots = new Map<string, string>();
  for (const root of roots) {
    if (!existsSync(root)) continue;
    try {
      const real = realpathSync(root);
      canonicalRoots.set(normalizeForComparison(real, platform), real);
    } catch { /* unreadable root */ }
  }

  const candidatePaths = new Map<string, string>();
  for (const root of canonicalRoots.values()) {
    let names: string[];
    try { names = readdirSync(root); } catch { continue; }
    for (const name of names) {
      if (!name.startsWith(TEMP_DIR_PREFIX)) continue;
      const fullPath = join(root, name);
      candidatePaths.set(normalizeForComparison(canonicalPath(fullPath), platform), fullPath);
    }
  }

  const results: TempDirCleanupItemResult[] = [];
  const removed: string[] = [];
  const wouldRemove: string[] = [];
  const skipped: TempDirCleanupItemResult[] = [];

  for (const candidatePath of candidatePaths.values()) {
    let candidateDryRun = dryRun;
    let candidateActiveIds = activeSessionIds;
    let candidateActiveDirs = combinedActiveSessionDirs;
    if (opts.beforeCandidate) {
      const gate = opts.beforeCandidate();
      if (gate.stop) break;
      if (gate.dryRun !== undefined) candidateDryRun = gate.dryRun;
      if (gate.extraActiveSessionIds) {
        candidateActiveIds = new Set([...activeSessionIds, ...gate.extraActiveSessionIds]);
      }
      if (gate.extraActiveSessionDirs) {
        candidateActiveDirs = [...combinedActiveSessionDirs, ...gate.extraActiveSessionDirs];
      }
    }
    const resolveTaskState = opts.resolveTaskState
      ?? ((marker: BotmuxTempDirOwnershipMarker) => defaultResolveOrphanTaskState(marker, {
        dataDir,
        homeDir: opts.homeDir,
        activeSessionIds: candidateActiveIds,
        readSessionRowCopies: opts.readSessionRowCopies,
      }));
    const res = await cleanupTempDirIfSafe(candidatePath, {
      ...opts,
      allowedTempRoots: roots,
      activeSessionDirs: candidateActiveDirs,
      exitKind: 'orphan-sweep',
      minAgeMs,
      dryRun: candidateDryRun,
      resolveTaskState,
    });
    results.push(res);
    if (res.action === 'removed') removed.push(res.path);
    else if (res.action === 'would_remove') wouldRemove.push(res.path);
    else skipped.push(res);
  }

  return {
    dryRun,
    minAgeMs,
    scanned: candidatePaths.size,
    removed,
    wouldRemove,
    skipped,
    results,
  };
}

// ─── Daemon Periodic Orphan Sweeper (Independent Opt-In Switch) ──────────

export interface OrphanTempSweeperDeps {
  dataDir: string;
  ownActiveSessionIds(): Iterable<string>;
  ownActiveWorkingDirs(): Iterable<string>;
  extraProtectedPaths?: () => Iterable<string>;
  readAllActiveSessionIds?: (dataDir: string) => ReadonlySet<string>;
  readAllActiveWorkingDirs?: (dataDir: string) => ReadonlySet<string>;
  readConfig?: () => ResolvedOrphanTempSweepConfig;
  sweep?: typeof sweepOrphanBotmuxTempDirs;
  log: { info(message: string): void; warn(message: string): void };
}

export interface OrphanTempSweeperRunResult {
  enabled: boolean;
  ran: boolean;
  dryRun: boolean;
  report?: OrphanBotmuxTempSweepReport;
}

/**
 * Single-flight periodic orphan temp-dir sweeper gated by the independent
 * opt-in switch (`orphanTempSweep.enabled`, default OFF; `dryRun`, default ON).
 */
export function createOrphanTempSweeper(
  deps: OrphanTempSweeperDeps,
): () => Promise<OrphanTempSweeperRunResult> {
  const readConfig = deps.readConfig ?? (() => readOrphanTempSweepConfig());
  const readAllIds = deps.readAllActiveSessionIds
    ?? ((dataDir: string) => sessionStore.listActiveSessionIdsAcrossStores(dataDir));
  const readAllDirs = deps.readAllActiveWorkingDirs
    ?? ((dataDir: string) => sessionStore.listActiveSessionWorkingDirsAcrossStores(dataDir));
  const sweep = deps.sweep ?? sweepOrphanBotmuxTempDirs;
  let running = false;

  return async () => {
    const cfg = readConfig();
    if (!cfg.enabled) {
      return { enabled: false, ran: false, dryRun: cfg.dryRun };
    }
    if (running) {
      return { enabled: true, ran: false, dryRun: cfg.dryRun };
    }
    running = true;
    try {
      let activeSessionIds: Set<string>;
      let activeSessionDirs: Set<string>;
      try {
        activeSessionIds = new Set([...deps.ownActiveSessionIds(), ...readAllIds(deps.dataDir)]);
        activeSessionDirs = new Set([...deps.ownActiveWorkingDirs(), ...readAllDirs(deps.dataDir)]);
      } catch (error) {
        deps.log.warn(
          `[orphan-temp-sweep] skipped: active sessions across bots unavailable: `
          + `${error instanceof Error ? error.message : String(error)}`,
        );
        return { enabled: true, ran: false, dryRun: cfg.dryRun };
      }

      const report = await sweep({
        dataDir: deps.dataDir,
        dryRun: cfg.dryRun,
        minAgeMs: cfg.minAgeHours * 60 * 60 * 1000,
        activeSessionIds,
        activeSessionDirs: [...activeSessionDirs],
        extraProtectedPaths: deps.extraProtectedPaths ? [...deps.extraProtectedPaths()] : undefined,
        beforeCandidate: () => {
          const liveCfg = readConfig();
          if (!liveCfg.enabled) return { stop: true };
          return {
            dryRun: liveCfg.dryRun,
            extraActiveSessionIds: deps.ownActiveSessionIds(),
            extraActiveSessionDirs: deps.ownActiveWorkingDirs(),
          };
        },
      });

      if (report.dryRun) {
        if (report.wouldRemove.length > 0 || report.scanned > 0) {
          deps.log.info(
            `[orphan-temp-sweep] dry-run: scanned=${report.scanned} wouldRemove=${report.wouldRemove.length} skipped=${report.skipped.length}`,
          );
        }
      } else if (report.removed.length > 0) {
        deps.log.info(
          `[orphan-temp-sweep] removed ${report.removed.length} orphan botmux-* temp dir(s) (scanned=${report.scanned}, skipped=${report.skipped.length})`,
        );
      }
      return { enabled: true, ran: true, dryRun: cfg.dryRun, report };
    } catch (error) {
      deps.log.warn(
        `[orphan-temp-sweep] failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { enabled: true, ran: false, dryRun: cfg.dryRun };
    } finally {
      running = false;
    }
  };
}
