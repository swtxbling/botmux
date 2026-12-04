/**
 * CLI handler for `botmux temp-dir <register|unregister|list|cleanup|sweep>`.
 *
 * Allows sessions, PR/CI workflows, and operators to register temporary
 * `/tmp/botmux-*` directories with an explicit ownership marker so session
 * exit cleanup and the opt-in orphan fallback sweeper can safely reclaim them.
 */
import { resolveBotmuxDataDir } from '../core/data-dir.js';
import {
  cleanupRegisteredTempDirsForSession,
  readSessionTempRegistry,
  registerSessionTempDir,
  resolveActiveSessionDirsFailClosed,
  sweepOrphanBotmuxTempDirs,
  unregisterSessionTempDir,
  type TempDirKind,
} from '../core/session-temp-cleanup.js';
import { ORPHAN_TEMP_SWEEP_DEFAULT_MIN_AGE_HOURS, ORPHAN_TEMP_SWEEP_MIN_AGE_HOURS } from '../global-config.js';
import * as sessionStore from '../services/session-store.js';

const VALID_KINDS = new Set<TempDirKind>(['session-temp', 'pr-ci-clone', 'runtime-scratch', 'other']);
const VALUE_FLAGS = new Set(['--session', '--task', '--kind', '--min-age-hours', '--data-dir']);

function parseFlagValue(args: readonly string[], flag: string): { present: boolean; value?: string; error?: string } {
  const eqPrefix = `${flag}=`;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--') break;
    if (token.startsWith(eqPrefix)) {
      const value = token.slice(eqPrefix.length);
      if (!value) return { present: true, error: `${flag} 缺少参数值` };
      return { present: true, value };
    }
    if (token === flag) {
      if (i + 1 >= args.length) return { present: true, error: `${flag} 缺少参数值` };
      const next = args[i + 1]!;
      if (next.startsWith('-')) return { present: true, error: `${flag} 缺少参数值（紧跟了选项 ${next}）` };
      return { present: true, value: next };
    }
  }
  return { present: false };
}

function hasFlag(args: readonly string[], flag: string): boolean {
  for (const token of args) {
    if (token === '--') break;
    if (token === flag) return true;
  }
  return false;
}

function positionalArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') {
      out.push(...args.slice(i + 1));
      break;
    }
    if (VALUE_FLAGS.has(a)) {
      if (i + 1 < args.length && !args[i + 1]!.startsWith('-')) i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    out.push(a);
  }
  return out;
}

function usage(): string {
  return [
    '用法:',
    '  botmux temp-dir register <path> [--session <id>] [--task <id>] [--kind <session-temp|pr-ci-clone|runtime-scratch|other>] [--json]',
    '  botmux temp-dir unregister <path> [--session <id>] [--json]',
    '  botmux temp-dir list [--session <id>] [--json]',
    '  botmux temp-dir cleanup [--session <id>] [--dry-run] [--json]',
    '  botmux temp-dir sweep [--dry-run | --apply] [--min-age-hours <N>] [--json]',
  ].join('\n');
}

export interface TempDirCliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  env?: NodeJS.ProcessEnv;
}

export async function runTempDirCommand(
  args: readonly string[],
  io: TempDirCliIo = {
    stdout: line => console.log(line),
    stderr: line => console.error(line),
    env: process.env,
  },
): Promise<number> {
  const env = io.env ?? process.env;
  const sub = args[0];
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    io.stdout(usage());
    return 0;
  }
  const rest = args.slice(1);
  if (hasFlag(rest, '--help') || hasFlag(rest, '-h')) {
    io.stdout(usage());
    return 0;
  }
  const json = hasFlag(rest, '--json');
  const emit = (payload: unknown, text: string) => {
    io.stdout(json ? JSON.stringify(payload, null, 2) : text);
  };
  const fail = (message: string, code = 2): number => {
    if (json) io.stderr(JSON.stringify({ ok: false, error: message }));
    else io.stderr(message);
    return code;
  };

  const dataDirFlag = parseFlagValue(rest, '--data-dir');
  if (dataDirFlag.error) return fail(dataDirFlag.error);
  const dataDir = dataDirFlag.value?.trim() || env.SESSION_DATA_DIR?.trim() || resolveBotmuxDataDir();

  const resolveSessionId = (): { value?: string; error?: string } => {
    const flag = parseFlagValue(rest, '--session');
    if (flag.error) return { error: flag.error };
    const value = flag.value?.trim() || env.BOTMUX_SESSION_ID?.trim();
    return { value: value || undefined };
  };

  switch (sub) {
    case 'register': {
      const target = positionalArgs(rest)[0];
      const session = resolveSessionId();
      if (session.error) return fail(session.error);
      const sessionId = session.value;
      if (!target) return fail('register 需要指定临时目录路径 <path>');
      if (!sessionId) return fail('register 需要 --session <id> 或环境变量 BOTMUX_SESSION_ID');
      const kindFlag = parseFlagValue(rest, '--kind');
      if (kindFlag.error) return fail(kindFlag.error);
      const rawKind = kindFlag.value?.trim() as TempDirKind | undefined;
      if (rawKind && !VALID_KINDS.has(rawKind)) {
        return fail(`无效 --kind: ${rawKind}（可选: session-temp, pr-ci-clone, runtime-scratch, other）`);
      }
      const taskFlag = parseFlagValue(rest, '--task');
      if (taskFlag.error) return fail(taskFlag.error);
      const taskId = taskFlag.value?.trim() || undefined;
      const activeDirsRes = resolveActiveSessionDirsFailClosed(dataDir);
      if (!activeDirsRes.ok) {
        return fail(`无法读取全量活跃会话（fail-closed 拒绝登记）: ${activeDirsRes.error}`, 1);
      }
      try {
        const result = registerSessionTempDir(target, {
          sessionId,
          dataDir,
          taskId,
          kind: rawKind ?? 'session-temp',
          activeSessionDirs: activeDirsRes.dirs,
        });
        emit(
          { ok: true, entry: result.entry, marker: result.marker },
          `已登记临时目录: ${result.entry.path} (session=${sessionId})`,
        );
        return 0;
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error), 1);
      }
    }

    case 'unregister': {
      const target = positionalArgs(rest)[0];
      const session = resolveSessionId();
      if (session.error) return fail(session.error);
      const sessionId = session.value;
      if (!target) return fail('unregister 需要指定临时目录路径 <path>');
      if (!sessionId) return fail('unregister 需要 --session <id> 或环境变量 BOTMUX_SESSION_ID');
      const removed = unregisterSessionTempDir(target, dataDir, sessionId);
      emit(
        { ok: true, removed, path: target, sessionId },
        removed ? `已取消登记: ${target}` : `未找到登记记录: ${target}`,
      );
      return 0;
    }

    case 'list': {
      const session = resolveSessionId();
      if (session.error) return fail(session.error);
      const sessionId = session.value;
      if (!sessionId) return fail('list 需要 --session <id> 或环境变量 BOTMUX_SESSION_ID');
      const entries = readSessionTempRegistry(dataDir, sessionId);
      emit(
        { ok: true, sessionId, entries },
        entries.length === 0
          ? `会话 ${sessionId} 当前无已登记的临时目录。`
          : entries.map(e => `${e.path}\tkind=${e.kind ?? 'session-temp'}\ttask=${e.taskId ?? '-'}`).join('\n'),
      );
      return 0;
    }

    case 'cleanup': {
      const session = resolveSessionId();
      if (session.error) return fail(session.error);
      const sessionId = session.value;
      if (!sessionId) return fail('cleanup 需要 --session <id> 或环境变量 BOTMUX_SESSION_ID');
      const dryRun = hasFlag(rest, '--dry-run');
      const activeDirsRes = resolveActiveSessionDirsFailClosed(dataDir);
      if (!activeDirsRes.ok) {
        return fail(`无法读取全量活跃会话（fail-closed 跳过清理）: ${activeDirsRes.error}`, 1);
      }
      const results = await cleanupRegisteredTempDirsForSession(dataDir, sessionId, {
        exitKind: 'manual',
        dryRun,
        activeSessionDirs: activeDirsRes.dirs,
      });
      emit(
        { ok: true, sessionId, dryRun, results },
        results.length === 0
          ? `会话 ${sessionId} 无待清理的临时目录。`
          : results.map(r => `[${r.action}] ${r.path}${r.reason ? ` (${r.reason}${r.detail ? `: ${r.detail}` : ''})` : ''}`).join('\n'),
      );
      return 0;
    }

    case 'sweep': {
      const apply = hasFlag(rest, '--apply');
      const dryRun = hasFlag(rest, '--dry-run') || !apply;
      const hoursFlag = parseFlagValue(rest, '--min-age-hours');
      if (hoursFlag.error) return fail(hoursFlag.error);
      const rawHours = hoursFlag.value;
      let minAgeHours = ORPHAN_TEMP_SWEEP_DEFAULT_MIN_AGE_HOURS;
      if (rawHours !== undefined) {
        const parsed = Number(rawHours);
        if (!Number.isFinite(parsed) || parsed < ORPHAN_TEMP_SWEEP_MIN_AGE_HOURS) {
          return fail(`--min-age-hours 必须为 >= ${ORPHAN_TEMP_SWEEP_MIN_AGE_HOURS} 的数字`);
        }
        minAgeHours = Math.floor(parsed);
      }
      let activeSessionIds: Set<string>;
      let activeSessionDirs: Set<string>;
      try {
        activeSessionIds = sessionStore.listActiveSessionIdsAcrossStores(dataDir);
        activeSessionDirs = sessionStore.listActiveSessionWorkingDirsAcrossStores(dataDir);
      } catch (error) {
        return fail(
          `无法读取全量活跃会话（fail-closed 跳过巡检）: ${error instanceof Error ? error.message : String(error)}`,
          1,
        );
      }
      const report = await sweepOrphanBotmuxTempDirs({
        dataDir,
        dryRun,
        minAgeMs: minAgeHours * 60 * 60 * 1000,
        activeSessionIds,
        activeSessionDirs: [...activeSessionDirs],
      });
      emit(
        { ok: true, report },
        `[temp-dir sweep] mode=${report.dryRun ? 'dry-run' : 'apply'} scanned=${report.scanned} removed=${report.removed.length} wouldRemove=${report.wouldRemove.length} skipped=${report.skipped.length}`,
      );
      return 0;
    }

    default:
      return fail(`未知子命令: ${sub}\n${usage()}`);
  }
}
