import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupRegisteredTempDirsForSession,
  cleanupTempDirIfSafe,
  cleanupTempDirIfSafeSync,
  createOrphanTempSweeper,
  DEFAULT_ORPHAN_TEMP_MAX_AGE_MS,
  detectBotmuxSourceRoot,
  installSessionTempExitHooks,
  markRegisteredTempDirTerminal,
  readSessionTempRegistry,
  readTempDirOwnershipMarker,
  registerSessionTempDir,
  SessionTempDirTracker,
  sweepOrphanBotmuxTempDirs,
  TEMP_DIR_OWNER_MARKER_FILE,
  unregisterSessionTempDir,
  writeTempDirOwnershipMarker,
} from '../src/core/session-temp-cleanup.js';
import { runTempDirCommand } from '../src/cli/temp-dir.js';
import {
  mergeGlobalConfig,
  readOrphanTempSweepConfig,
  writeOrphanTempSweepConfig,
} from '../src/global-config.js';
import { findLiveProcessReferencesSync, findProcessesWithCwdUnderSync } from '../src/utils/dir-process-probe.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

const cleanupDirs: string[] = [];
const spawnedChildren: ChildProcess[] = [];

function makeSandboxRoot(): { root: string; tempRoot: string; homeDir: string; dataDir: string; sourceDir: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-temp-cleanup-test-')));
  cleanupDirs.push(root);
  const tempRoot = join(root, 'tmp');
  const homeDir = join(root, 'home');
  const dataDir = join(homeDir, '.botmux', 'data');
  const sourceDir = join(root, 'botmux-source');
  mkdirSync(tempRoot, { recursive: true });
  mkdirSync(join(homeDir, '.botmux'), { recursive: true });
  mkdirSync(join(homeDir, '.persona'), { recursive: true });
  mkdirSync(join(homeDir, 'Downloads', 'Persona'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(sourceDir, { recursive: true });
  return { root, tempRoot, homeDir, dataDir, sourceDir };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeRemoteAndClone(root: string, clonePath: string): { remoteDir: string; clonePath: string } {
  const remoteDir = join(root, `remote-${Math.random().toString(16).slice(2, 10)}.git`);
  const seedDir = join(root, `seed-${Math.random().toString(16).slice(2, 10)}`);
  mkdirSync(remoteDir, { recursive: true });
  mkdirSync(seedDir, { recursive: true });
  git(remoteDir, 'init', '--bare');
  git(seedDir, 'init');
  writeFileSync(join(seedDir, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(seedDir, 'README.md'), 'hello\n');
  git(seedDir, 'add', '.');
  git(seedDir, 'commit', '-m', 'init');
  git(seedDir, 'remote', 'add', 'origin', remoteDir);
  git(seedDir, 'push', '-u', 'origin', 'HEAD:master');
  git(root, 'clone', remoteDir, clonePath);
  return { remoteDir, clonePath };
}

async function waitForExit(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  return new Promise((resolvePromise) => {
    child.once('exit', (code, signal) => resolvePromise({ code, signal }));
  });
}

async function spawnSleeperInDir(cwd: string): Promise<ChildProcess> {
  const child = spawn('sleep', ['30'], { cwd, stdio: 'ignore' });
  spawnedChildren.push(child);
  await new Promise<void>((resolvePromise, reject) => {
    child.once('spawn', resolvePromise);
    child.once('error', reject);
  });
  return child;
}

function spawnTrackedChild(opts: {
  tempRoot: string;
  homeDir: string;
  dataDir: string;
  sourceDir: string;
  targetDir: string;
  sessionId: string;
  mode: 'normal' | 'wait-signal' | 'uncaught-exception' | 'unhandled-rejection';
}): ChildProcess {
  const modPath = resolve('src/core/session-temp-cleanup.ts');
  const script = `
    import { SessionTempDirTracker, installSessionTempExitHooks } from ${JSON.stringify(modPath)};
    const tracker = new SessionTempDirTracker({
      sessionId: ${JSON.stringify(opts.sessionId)},
      dataDir: ${JSON.stringify(opts.dataDir)},
      allowedTempRoots: [${JSON.stringify(opts.tempRoot)}],
      homeDir: ${JSON.stringify(opts.homeDir)},
      sourceDirs: [${JSON.stringify(opts.sourceDir)}],
      pid: process.pid,
    });
    tracker.register(${JSON.stringify(opts.targetDir)}, { kind: 'pr-ci-clone' });
    installSessionTempExitHooks(tracker, {
      onSignalExit: (_sig, code) => process.exit(code),
      onFatalExit: () => process.exit(1),
    });
    process.stdout.write('READY\\n');
    const mode = ${JSON.stringify(opts.mode)};
    if (mode === 'normal') {
      await tracker.cleanup('normal');
      process.exit(0);
    } else if (mode === 'wait-signal') {
      setInterval(() => {}, 1000);
    } else if (mode === 'uncaught-exception') {
      setTimeout(() => { throw new Error('boom-uncaught'); }, 20);
    } else if (mode === 'unhandled-rejection') {
      setTimeout(() => { void Promise.reject(new Error('boom-rejection')); }, 20);
    }
  `;
  const child = spawnTsEvalWithRepoImports(script, {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  spawnedChildren.push(child);
  return child;
}

async function waitForReadyLine(child: ChildProcess): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    let stdout = '';
    let stderr = '';
    const onData = (chunk: Buffer | string) => {
      stdout += chunk.toString();
      if (stdout.includes('READY')) {
        cleanup();
        resolvePromise();
      }
    };
    const onErr = (chunk: Buffer | string) => { stderr += chunk.toString(); };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`child exited before READY (code=${code}, signal=${signal}): ${stderr}`));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for READY (stdout=${stdout}, stderr=${stderr})`));
    }, 15_000);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onErr);
      child.off('exit', onExit);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onErr);
    child.once('exit', onExit);
  });
}

afterEach(async () => {
  for (const child of spawnedChildren.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = waitForExit(child);
      try { child.kill('SIGKILL'); } catch { /* already dead */ }
      await exited;
    }
  }
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('session temp dir exit cleanup — three exit paths', () => {
  it('cleans up registered temp dir on normal session exit (real child process)', async () => {
    const env = makeSandboxRoot();
    const targetDir = join(env.tempRoot, 'botmux-normal-exit-1');
    mkdirSync(targetDir);
    writeFileSync(join(targetDir, 'artifact.txt'), 'ok');

    const child = spawnTrackedChild({ ...env, targetDir, sessionId: 'sess-normal', mode: 'normal' });
    const exit = await waitForExit(child);

    expect(exit.code).toBe(0);
    expect(existsSync(targetDir)).toBe(false);
  });

  it('cleans up registered temp dir on SIGINT (real child process)', async () => {
    const env = makeSandboxRoot();
    const targetDir = join(env.tempRoot, 'botmux-sigint-1');
    mkdirSync(targetDir);

    const child = spawnTrackedChild({ ...env, targetDir, sessionId: 'sess-sigint', mode: 'wait-signal' });
    await waitForReadyLine(child);
    expect(existsSync(join(targetDir, TEMP_DIR_OWNER_MARKER_FILE))).toBe(true);

    child.kill('SIGINT');
    const exit = await waitForExit(child);

    expect(exit.code).toBe(130);
    expect(existsSync(targetDir)).toBe(false);
  });

  it('cleans up registered temp dir on SIGTERM (real child process)', async () => {
    const env = makeSandboxRoot();
    const targetDir = join(env.tempRoot, 'botmux-sigterm-1');
    mkdirSync(targetDir);

    const child = spawnTrackedChild({ ...env, targetDir, sessionId: 'sess-sigterm', mode: 'wait-signal' });
    await waitForReadyLine(child);

    child.kill('SIGTERM');
    const exit = await waitForExit(child);

    expect(exit.code).toBe(143);
    expect(existsSync(targetDir)).toBe(false);
  });

  it('cleans up registered temp dir on uncaughtException (real child process)', async () => {
    const env = makeSandboxRoot();
    const targetDir = join(env.tempRoot, 'botmux-uncaught-1');
    mkdirSync(targetDir);

    const child = spawnTrackedChild({ ...env, targetDir, sessionId: 'sess-uncaught', mode: 'uncaught-exception' });
    await waitForReadyLine(child);
    const exit = await waitForExit(child);

    expect(exit.code).toBe(1);
    expect(existsSync(targetDir)).toBe(false);
  });

  it('cleans up registered temp dir on unhandledRejection (real child process)', async () => {
    const env = makeSandboxRoot();
    const targetDir = join(env.tempRoot, 'botmux-rejection-1');
    mkdirSync(targetDir);

    const child = spawnTrackedChild({ ...env, targetDir, sessionId: 'sess-rejection', mode: 'unhandled-rejection' });
    await waitForReadyLine(child);
    const exit = await waitForExit(child);

    expect(exit.code).toBe(1);
    expect(existsSync(targetDir)).toBe(false);
  });

  it('disarm() preserves registered temp dirs on suspend / transfer / restart detach, and double signals are idempotent', () => {
    const env = makeSandboxRoot();
    const dirA = join(env.tempRoot, 'botmux-disarmed-1');
    const dirB = join(env.tempRoot, 'botmux-idempotent-1');
    mkdirSync(dirA);
    mkdirSync(dirB);

    const emitterA = new EventEmitter();
    const trackerA = new SessionTempDirTracker({
      sessionId: 'sess-suspend',
      dataDir: env.dataDir,
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      sourceDirs: [env.sourceDir],
      processCheckerSync: () => ({ status: 'free' }),
      gitCheckerSync: () => ({ status: 'clean', commits: [] }),
    });
    trackerA.register(dirA);
    const hooksA = installSessionTempExitHooks(trackerA, { target: emitterA });
    trackerA.disarm();
    emitterA.emit('SIGTERM');
    emitterA.emit('exit', 0);
    hooksA.dispose();
    expect(existsSync(dirA)).toBe(true);

    const emitterB = new EventEmitter();
    const trackerB = new SessionTempDirTracker({
      sessionId: 'sess-double-sig',
      dataDir: env.dataDir,
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      sourceDirs: [env.sourceDir],
      processCheckerSync: () => ({ status: 'free' }),
      gitCheckerSync: () => ({ status: 'clean', commits: [] }),
    });
    trackerB.register(dirB);
    const resultsSeen: number[] = [];
    const hooksB = installSessionTempExitHooks(trackerB, {
      target: emitterB,
      onSignalExit: (_sig, _code, res) => resultsSeen.push(res.length),
      onProcessExit: (_code, res) => resultsSeen.push(res.length),
    });
    emitterB.emit('SIGINT');
    emitterB.emit('SIGINT');
    emitterB.emit('exit', 130);
    hooksB.dispose();
    expect(existsSync(dirB)).toBe(false);
    expect(resultsSeen).toEqual([1, 1, 1]);
  });
});

describe('guardrail counterexamples — ownership, process occupation, unpushed commits', () => {
  it('refuses deletion on every ownership mismatch counterexample', async () => {
    const env = makeSandboxRoot();
    const commonOpts = {
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      processChecker: async () => ({ status: 'free' as const }),
      gitChecker: async () => ({ status: 'clean' as const, commits: [] as [] }),
    };

    // 1. Missing marker
    const unmarked = join(env.tempRoot, 'botmux-unmarked');
    mkdirSync(unmarked);
    const rMissing = await cleanupTempDirIfSafe(unmarked, { ...commonOpts, expectedSessionId: 'sess-1' });
    expect(rMissing.action).toBe('skipped');
    expect(rMissing.reason).toBe('missing_ownership_marker');
    expect(existsSync(unmarked)).toBe(true);

    // 2. Different sessionId
    const otherSession = join(env.tempRoot, 'botmux-other-session');
    mkdirSync(otherSession);
    writeTempDirOwnershipMarker(otherSession, { ...commonOpts, sessionId: 'sess-owner' });
    const rWrongSession = await cleanupTempDirIfSafe(otherSession, { ...commonOpts, expectedSessionId: 'sess-intruder' });
    expect(rWrongSession.action).toBe('skipped');
    expect(rWrongSession.reason).toBe('ownership_mismatch');
    expect(existsSync(otherSession)).toBe(true);

    // Also refuses foreign overwrite during register
    expect(() => registerSessionTempDir(otherSession, { ...commonOpts, sessionId: 'sess-intruder' }))
      .toThrow(/owned by session sess-owner/);

    // 3. Wrong ownerToken
    const tokenDir = join(env.tempRoot, 'botmux-token-check');
    mkdirSync(tokenDir);
    writeTempDirOwnershipMarker(tokenDir, { ...commonOpts, sessionId: 'sess-1', ownerToken: 'tok-real' });
    const rWrongToken = await cleanupTempDirIfSafe(tokenDir, {
      ...commonOpts,
      expectedSessionId: 'sess-1',
      expectedOwnerToken: 'tok-wrong',
    });
    expect(rWrongToken.action).toBe('skipped');
    expect(rWrongToken.reason).toBe('ownership_mismatch');
    expect(existsSync(tokenDir)).toBe(true);

    // 4. Marker copied from another directory (registeredPath mismatch)
    const copiedDir = join(env.tempRoot, 'botmux-copied-marker');
    mkdirSync(copiedDir);
    writeFileSync(join(copiedDir, TEMP_DIR_OWNER_MARKER_FILE), JSON.stringify({
      version: 1,
      owner: 'botmux',
      sessionId: 'sess-1',
      registeredPath: otherSession,
      createdAt: new Date().toISOString(),
      createdAtMs: Date.now(),
    }));
    const rCopied = await cleanupTempDirIfSafe(copiedDir, { ...commonOpts, expectedSessionId: 'sess-1' });
    expect(rCopied.action).toBe('skipped');
    expect(rCopied.reason).toBe('ownership_mismatch');
    expect(existsSync(copiedDir)).toBe(true);

    // 5. Symlinked marker file
    const symMarkerDir = join(env.tempRoot, 'botmux-symlink-marker');
    mkdirSync(symMarkerDir);
    symlinkSync(join(otherSession, TEMP_DIR_OWNER_MARKER_FILE), join(symMarkerDir, TEMP_DIR_OWNER_MARKER_FILE));
    const rSymMarker = await cleanupTempDirIfSafe(symMarkerDir, { ...commonOpts, expectedSessionId: 'sess-owner' });
    expect(rSymMarker.action).toBe('skipped');
    expect(rSymMarker.reason).toBe('ownership_mismatch');
    expect(existsSync(symMarkerDir)).toBe(true);

    // 6. Malformed / wrong owner JSON
    const badOwnerDir = join(env.tempRoot, 'botmux-bad-owner');
    mkdirSync(badOwnerDir);
    writeFileSync(join(badOwnerDir, TEMP_DIR_OWNER_MARKER_FILE), JSON.stringify({
      version: 1,
      owner: 'external-tool',
      sessionId: 'sess-1',
      registeredPath: badOwnerDir,
      createdAtMs: Date.now(),
    }));
    const rBadOwner = await cleanupTempDirIfSafe(badOwnerDir, { ...commonOpts, expectedSessionId: 'sess-1' });
    expect(rBadOwner.action).toBe('skipped');
    expect(rBadOwner.reason).toBe('ownership_mismatch');
    expect(existsSync(badOwnerDir)).toBe(true);
  });

  it.runIf(process.platform === 'linux')('refuses deletion while a real process occupies the directory, then removes once exited', async () => {
    const env = makeSandboxRoot();
    const target = join(env.tempRoot, 'botmux-live-proc');
    mkdirSync(target);
    writeTempDirOwnershipMarker(target, {
      sessionId: 'sess-proc',
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
    });

    const child = await spawnSleeperInDir(target);

    // Both async and sync probes must block deletion while child is alive.
    const blockedAsync = await cleanupTempDirIfSafe(target, {
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      expectedSessionId: 'sess-proc',
      ignoreOwnerPid: process.pid,
    });
    expect(blockedAsync.action).toBe('skipped');
    expect(blockedAsync.reason).toBe('process_occupied');
    expect(blockedAsync.occupyingPids).toContain(child.pid);
    expect(existsSync(target)).toBe(true);

    const blockedSync = cleanupTempDirIfSafeSync(target, {
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      expectedSessionId: 'sess-proc',
      ignoreOwnerPid: process.pid,
    });
    expect(blockedSync.action).toBe('skipped');
    expect(blockedSync.reason).toBe('process_occupied');
    expect(existsSync(target)).toBe(true);

    // Kill and reap child -> now cleanup succeeds.
    const exited = waitForExit(child);
    child.kill('SIGKILL');
    await exited;

    const removed = await cleanupTempDirIfSafe(target, {
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      expectedSessionId: 'sess-proc',
      ignoreOwnerPid: process.pid,
    });
    expect(removed.action).toBe('removed');
    expect(existsSync(target)).toBe(false);
  });

  it('fails closed when process occupation probe is unknown (async and sync)', async () => {
    const env = makeSandboxRoot();
    const target = join(env.tempRoot, 'botmux-probe-unknown');
    mkdirSync(target);
    writeTempDirOwnershipMarker(target, {
      sessionId: 'sess-probe',
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
    });

    const rAsync = await cleanupTempDirIfSafe(target, {
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      expectedSessionId: 'sess-probe',
      processChecker: async () => ({ status: 'unknown', error: 'lsof timed out' }),
    });
    expect(rAsync.action).toBe('skipped');
    expect(rAsync.reason).toBe('process_probe_unknown');
    expect(existsSync(target)).toBe(true);

    const rSync = cleanupTempDirIfSafeSync(target, {
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      expectedSessionId: 'sess-probe',
      processCheckerSync: () => ({ status: 'unknown', error: 'procfs unreadable' }),
    });
    expect(rSync.action).toBe('skipped');
    expect(rSync.reason).toBe('process_probe_unknown');
    expect(existsSync(target)).toBe(true);

    // Sync dir-process-probe helpers fail closed when procfs/lsof/ps unavailable
    expect(findProcessesWithCwdUnderSync('/x', { platform: 'linux', procRoot: join(env.root, 'missing-proc') }).status).toBe('unknown');
    expect(findLiveProcessReferencesSync(['/x'], {
      platform: 'darwin',
      runPsSync: () => { throw new Error('ps unavailable'); },
      selfPid: 100,
    })).toBeNull();
  });

  it('refuses deletion on unpushed git commits, and removes once pushed (including gitignored node_modules)', async () => {
    const env = makeSandboxRoot();
    const cloneDir = join(env.tempRoot, 'botmux-pr-clone-1');
    makeRemoteAndClone(env.root, cloneDir);
    // Simulate a heavy gitignored node_modules inside the PR clone
    mkdirSync(join(cloneDir, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(cloneDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');

    const baseOpts = {
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      expectedSessionId: 'sess-git',
      processChecker: async () => ({ status: 'free' as const }),
      processCheckerSync: () => ({ status: 'free' as const }),
    };
    writeTempDirOwnershipMarker(cloneDir, { ...baseOpts, sessionId: 'sess-git', kind: 'pr-ci-clone' });

    // Create local branch with an unpushed commit -> MUST NOT DELETE (async & sync)
    git(cloneDir, 'checkout', '-b', 'feat/unpushed');
    writeFileSync(join(cloneDir, 'work.txt'), 'unpushed change\n');
    git(cloneDir, 'add', 'work.txt');
    git(cloneDir, 'commit', '-m', 'local unpushed work');

    const rBlocked = await cleanupTempDirIfSafe(cloneDir, baseOpts);
    expect(rBlocked.action).toBe('skipped');
    expect(rBlocked.reason).toBe('unpushed_commits');
    expect(rBlocked.unpushedCommits?.length).toBeGreaterThan(0);
    expect(existsSync(cloneDir)).toBe(true);

    const rBlockedSync = cleanupTempDirIfSafeSync(cloneDir, baseOpts);
    expect(rBlockedSync.action).toBe('skipped');
    expect(rBlockedSync.reason).toBe('unpushed_commits');
    expect(existsSync(cloneDir)).toBe(true);

    // Switch back to clean master — the unpushed commit still lives on feat/unpushed -> STILL REFUSED!
    git(cloneDir, 'checkout', 'master');
    const rBlockedOtherBranch = await cleanupTempDirIfSafe(cloneDir, baseOpts);
    expect(rBlockedOtherBranch.action).toBe('skipped');
    expect(rBlockedOtherBranch.reason).toBe('unpushed_commits');
    expect(existsSync(cloneDir)).toBe(true);

    // Push feat/unpushed to origin -> now zero unpushed commits -> REMOVED cleanly!
    git(cloneDir, 'push', 'origin', 'feat/unpushed');
    const rRemoved = await cleanupTempDirIfSafe(cloneDir, baseOpts);
    expect(rRemoved.action).toBe('removed');
    expect(existsSync(cloneDir)).toBe(false);
  });

  it('refuses deletion for detached HEAD unpushed commit, no-remote local commit, nested git repo, and corrupt .git', async () => {
    const env = makeSandboxRoot();
    const baseOpts = {
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      expectedSessionId: 'sess-git-edge',
      processChecker: async () => ({ status: 'free' as const }),
    };

    // 1. Detached HEAD unpushed commit
    const detachedDir = join(env.tempRoot, 'botmux-detached-unpushed');
    makeRemoteAndClone(env.root, detachedDir);
    git(detachedDir, 'checkout', '--detach');
    writeFileSync(join(detachedDir, 'd.txt'), 'detached\n');
    git(detachedDir, 'add', 'd.txt');
    git(detachedDir, 'commit', '-m', 'detached commit');
    writeTempDirOwnershipMarker(detachedDir, { ...baseOpts, sessionId: 'sess-git-edge' });
    expect((await cleanupTempDirIfSafe(detachedDir, baseOpts)).reason).toBe('unpushed_commits');
    expect(existsSync(detachedDir)).toBe(true);

    // 2. Local git init with no remotes and 1 commit
    const localOnlyDir = join(env.tempRoot, 'botmux-local-only-git');
    mkdirSync(localOnlyDir);
    git(localOnlyDir, 'init');
    writeFileSync(join(localOnlyDir, 'a.txt'), 'a\n');
    git(localOnlyDir, 'add', 'a.txt');
    git(localOnlyDir, 'commit', '-m', 'local only');
    writeTempDirOwnershipMarker(localOnlyDir, { ...baseOpts, sessionId: 'sess-git-edge' });
    expect((await cleanupTempDirIfSafe(localOnlyDir, baseOpts)).reason).toBe('unpushed_commits');
    expect(existsSync(localOnlyDir)).toBe(true);

    // 3. Depth-1 nested git repo inside temp dir
    const nestedRoot = join(env.tempRoot, 'botmux-nested-workspace');
    mkdirSync(nestedRoot);
    const nestedClone = join(nestedRoot, 'repo');
    makeRemoteAndClone(env.root, nestedClone);
    writeFileSync(join(nestedClone, 'n.txt'), 'nested\n');
    git(nestedClone, 'add', 'n.txt');
    git(nestedClone, 'commit', '-m', 'nested unpushed');
    writeTempDirOwnershipMarker(nestedRoot, { ...baseOpts, sessionId: 'sess-git-edge' });
    expect((await cleanupTempDirIfSafe(nestedRoot, baseOpts)).reason).toBe('unpushed_commits');
    expect(existsSync(nestedRoot)).toBe(true);

    // 4. Corrupt .git fails closed
    const corruptDir = join(env.tempRoot, 'botmux-corrupt-git');
    mkdirSync(join(corruptDir, '.git'), { recursive: true });
    writeFileSync(join(corruptDir, '.git', 'HEAD'), 'not-a-valid-head\n');
    writeTempDirOwnershipMarker(corruptDir, { ...baseOpts, sessionId: 'sess-git-edge' });
    expect((await cleanupTempDirIfSafe(corruptDir, baseOpts)).reason).toBe('git_check_failed');
    expect(existsSync(corruptDir)).toBe(true);
  });
});

describe('hard protected paths — never touches source, ~/.botmux, ~/.persona, ~/Downloads/Persona, active sessions, or symlinks', () => {
  it('blocks register and cleanup on every protected directory and symlink target', async () => {
    const env = makeSandboxRoot();
    const activeDir = join(env.tempRoot, 'botmux-active-session-dir');
    mkdirSync(activeDir);
    const guardOpts = {
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      activeSessionDirs: [activeDir],
      processChecker: async () => ({ status: 'free' as const }),
      gitChecker: async () => ({ status: 'clean' as const, commits: [] as [] }),
    };

    const protectedTargets = [
      env.sourceDir,
      detectBotmuxSourceRoot()!,
      join(env.homeDir, '.botmux'),
      join(env.homeDir, '.botmux', 'bots.json'),
      join(env.homeDir, '.persona'),
      join(env.homeDir, 'Downloads', 'Persona'),
      activeDir,
      env.homeDir,
      '/',
    ];

    for (const target of protectedTargets) {
      expect(() => registerSessionTempDir(target, { ...guardOpts, sessionId: 'sess-guard' })).toThrow(/protected_path/);
      const res = await cleanupTempDirIfSafe(target, { ...guardOpts, expectedSessionId: 'sess-guard' });
      expect(res.action).toBe('skipped');
      expect(res.reason).toBe('protected_path');
    }

    // macOS case-insensitive protection for ~/downloads/persona
    const lowerPersonaDownloads = join(env.homeDir, 'downloads', 'persona');
    const resDarwin = await cleanupTempDirIfSafe(lowerPersonaDownloads, {
      ...guardOpts,
      platform: 'darwin',
      expectedSessionId: 'sess-guard',
    });
    expect(resDarwin.action).toBe('skipped');
    expect(resDarwin.reason).toBe('protected_path');

    // Symlink named /tmp/botmux-link -> ~/.persona MUST be refused without touching ~/.persona
    const symlinkDir = join(env.tempRoot, 'botmux-symlink-persona');
    symlinkSync(join(env.homeDir, '.persona'), symlinkDir);
    writeFileSync(join(env.homeDir, '.persona', 'keep.txt'), 'safe');
    const resSym = await cleanupTempDirIfSafe(symlinkDir, { ...guardOpts, expectedSessionId: 'sess-guard' });
    expect(resSym.action).toBe('skipped');
    expect(['symlink_target', 'protected_path']).toContain(resSym.reason);
    expect(existsSync(join(env.homeDir, '.persona', 'keep.txt'))).toBe(true);

    // Non-botmux-* name inside allowed temp root is refused
    const foreignName = join(env.tempRoot, 'other-project-dir');
    mkdirSync(foreignName);
    expect((await cleanupTempDirIfSafe(foreignName, guardOpts)).reason).toBe('invalid_name');
    expect(existsSync(foreignName)).toBe(true);

    // Nested directory (not a direct child of temp root) is refused
    const parentDir = join(env.tempRoot, 'botmux-parent');
    const nestedChild = join(parentDir, 'botmux-child');
    mkdirSync(nestedChild, { recursive: true });
    expect((await cleanupTempDirIfSafe(nestedChild, guardOpts)).reason).toBe('outside_allowed_temp_root');
    expect(existsSync(nestedChild)).toBe(true);
  });
});

describe('orphan fallback sweep — >24h, unoccupied, terminal task, default OFF & default dry-run', () => {
  it('defaults to OFF and dry-run, independent of sessionCleanup switch', () => {
    // Enable sessionCleanup and confirm orphanTempSweep stays OFF + dryRun ON.
    mergeGlobalConfig({ sessionCleanup: { enabled: true, olderThanHours: 24, intervalMinutes: 30 } });
    const cfgDefault = readOrphanTempSweepConfig({});
    expect(cfgDefault).toEqual({
      enabled: false,
      dryRun: true,
      minAgeHours: 24,
      intervalMinutes: 60,
    });

    // Enable orphanTempSweep without setting dryRun -> dryRun MUST remain true!
    writeOrphanTempSweepConfig({ enabled: true });
    expect(readOrphanTempSweepConfig({})).toEqual({
      enabled: true,
      dryRun: true,
      minAgeHours: 24,
      intervalMinutes: 60,
    });

    // Env overrides work independently and respect explicit false for dryRun
    expect(readOrphanTempSweepConfig({
      BOTMUX_ORPHAN_TEMP_SWEEP_ENABLED: 'false',
    }).enabled).toBe(false);
    expect(readOrphanTempSweepConfig({
      BOTMUX_ORPHAN_TEMP_SWEEP_ENABLED: '1',
      BOTMUX_ORPHAN_TEMP_SWEEP_DRY_RUN: '0',
      BOTMUX_ORPHAN_TEMP_SWEEP_MIN_AGE_HOURS: '48',
      BOTMUX_ORPHAN_TEMP_SWEEP_INTERVAL_MINUTES: '30',
    })).toEqual({
      enabled: true,
      dryRun: false,
      minAgeHours: 48,
      intervalMinutes: 30,
    });
  });

  it('sweeper does nothing while disabled, and defaults to dry-run when enabled', async () => {
    const env = makeSandboxRoot();
    const now = Date.now();
    const oldTs = now - (DEFAULT_ORPHAN_TEMP_MAX_AGE_MS + 60_000);
    const orphanDir = join(env.tempRoot, 'botmux-orphan-dryrun');
    mkdirSync(orphanDir);
    writeTempDirOwnershipMarker(orphanDir, {
      sessionId: 'sess-closed-1',
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      pid: 999_999_999,
      now: oldTs,
    });
    utimesSync(orphanDir, new Date(oldTs), new Date(oldTs));
    seedPersistedSessionRows(env.dataDir, 'appA', {
      'sess-closed-1': {
        sessionId: 'sess-closed-1',
        chatId: 'oc_1',
        rootMessageId: 'om_1',
        title: 'closed',
        status: 'closed',
        createdAt: new Date(oldTs).toISOString(),
      },
    });

    const log = { info: vi.fn(), warn: vi.fn() };
    const disabledSweeper = createOrphanTempSweeper({
      dataDir: env.dataDir,
      ownActiveSessionIds: () => [],
      ownActiveWorkingDirs: () => [],
      readConfig: () => ({ enabled: false, dryRun: true, minAgeHours: 24, intervalMinutes: 60 }),
      log,
    });
    const disabledRes = await disabledSweeper();
    expect(disabledRes).toEqual({ enabled: false, ran: false, dryRun: true });
    expect(existsSync(orphanDir)).toBe(true);

    // Now enabled with default dryRun: true -> reports wouldRemove and keeps dir on disk!
    const dryRunReport = await sweepOrphanBotmuxTempDirs({
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      now,
      processChecker: async () => ({ status: 'free' }),
      gitChecker: async () => ({ status: 'clean', commits: [] }),
    });
    expect(dryRunReport.dryRun).toBe(true);
    expect(dryRunReport.wouldRemove).toEqual([orphanDir]);
    expect(dryRunReport.removed).toEqual([]);
    expect(existsSync(orphanDir)).toBe(true);
  });

  it('with dryRun=false removes only >24h + unoccupied + terminal + clean botmux-* dirs', async () => {
    const env = makeSandboxRoot();
    const now = Date.now();
    const age25h = now - 25 * 60 * 60 * 1000;
    const age12h = now - 12 * 60 * 60 * 1000;

    seedPersistedSessionRows(env.dataDir, 'appA', {
      'sess-closed': {
        sessionId: 'sess-closed',
        chatId: 'oc_1',
        rootMessageId: 'om_1',
        title: 'closed',
        status: 'closed',
        createdAt: new Date(age25h).toISOString(),
      },
      'sess-active': {
        sessionId: 'sess-active',
        chatId: 'oc_1',
        rootMessageId: 'om_2',
        title: 'active',
        status: 'active',
        createdAt: new Date(age25h).toISOString(),
      },
    });

    const mkOldDir = (name: string, sessionId: string, createdMs: number, mtimeMs = createdMs, taskId?: string) => {
      const dir = join(env.tempRoot, name);
      mkdirSync(dir);
      writeTempDirOwnershipMarker(dir, {
        sessionId,
        taskId,
        allowedTempRoots: [env.tempRoot],
        homeDir: env.homeDir,
        dataDir: env.dataDir,
        sourceDirs: [env.sourceDir],
        pid: 999_999_999,
        now: createdMs,
      });
      utimesSync(dir, new Date(mtimeMs), new Date(mtimeMs));
      return dir;
    };

    // 1. Eligible: >24h, closed session, unoccupied, clean -> REMOVED
    const eligible = mkOldDir('botmux-eligible-old', 'sess-closed', age25h);
    // 2. Too young (<24h) -> SKIPPED (age_below_threshold)
    const tooYoung = mkOldDir('botmux-young-12h', 'sess-closed', age12h);
    // 3. Created >24h ago but mtime refreshed 1h ago -> SKIPPED (age_below_threshold)
    const recentlyTouched = mkOldDir('botmux-touched-1h', 'sess-closed', age25h, now - 60 * 60 * 1000);
    // 4. Active session -> SKIPPED (task_not_terminal)
    const activeTask = mkOldDir('botmux-active-task', 'sess-active', age25h);
    // 5. Unknown session (not in store and no terminal stamp) -> SKIPPED (task_not_terminal, fail-closed)
    const unknownTask = mkOldDir('botmux-unknown-task', 'sess-mystery', age25h);
    // 6. Workflow run still running -> SKIPPED (task_not_terminal)
    const wfRunningDir = join(env.dataDir, 'workflows', 'v3', 'runs', 'wf-running');
    mkdirSync(wfRunningDir, { recursive: true });
    writeFileSync(join(wfRunningDir, 'STATE'), JSON.stringify({ runStatus: 'running' }));
    const activeWf = mkOldDir('botmux-wf-running', 'sess-closed', age25h, age25h, 'wf-running');
    // 7. Workflow run succeeded -> REMOVED
    const wfDoneDir = join(env.dataDir, 'workflows', 'v3', 'runs', 'wf-done');
    mkdirSync(wfDoneDir, { recursive: true });
    writeFileSync(join(wfDoneDir, 'STATE'), JSON.stringify({ runStatus: 'succeeded' }));
    const doneWf = mkOldDir('botmux-wf-done', 'sess-closed', age25h, age25h, 'wf-done');
    // 8. Unmarked old botmux-* dir -> SKIPPED (missing_ownership_marker)
    const unmarked = join(env.tempRoot, 'botmux-unmarked-old');
    mkdirSync(unmarked);
    utimesSync(unmarked, new Date(age25h), new Date(age25h));

    const report = await sweepOrphanBotmuxTempDirs({
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      activeSessionIds: new Set(['sess-active']),
      now,
      dryRun: false,
      processChecker: async () => ({ status: 'free' }),
      gitChecker: async () => ({ status: 'clean', commits: [] }),
    });

    expect(report.removed.sort()).toEqual([doneWf, eligible].sort());
    expect(existsSync(eligible)).toBe(false);
    expect(existsSync(doneWf)).toBe(false);

    const reasonByPath = new Map(report.skipped.map(s => [s.path, s.reason]));
    expect(reasonByPath.get(tooYoung)).toBe('age_below_threshold');
    expect(reasonByPath.get(recentlyTouched)).toBe('age_below_threshold');
    expect(reasonByPath.get(activeTask)).toBe('task_not_terminal');
    expect(reasonByPath.get(unknownTask)).toBe('task_not_terminal');
    expect(reasonByPath.get(activeWf)).toBe('task_not_terminal');
    expect(reasonByPath.get(unmarked)).toBe('missing_ownership_marker');
    for (const kept of [tooYoung, recentlyTouched, activeTask, unknownTask, activeWf, unmarked]) {
      expect(existsSync(kept)).toBe(true);
    }
  });

  it('skips whole daemon orphan sweep round when cross-bot stores are unreadable and never overlaps rounds', async () => {
    const env = makeSandboxRoot();
    mkdirSync(join(env.dataDir, 'session-stores', 'appBad'), { recursive: true });
    writeFileSync(join(env.dataDir, 'session-stores', 'appBad', 'sessions.db'), 'corrupt');

    const sweepMock = vi.fn(async () => ({
      dryRun: true,
      minAgeMs: DEFAULT_ORPHAN_TEMP_MAX_AGE_MS,
      scanned: 0,
      removed: [],
      wouldRemove: [],
      skipped: [],
      results: [],
    }));
    const log = { info: vi.fn(), warn: vi.fn() };
    const sweeperFailClosed = createOrphanTempSweeper({
      dataDir: env.dataDir,
      ownActiveSessionIds: () => [],
      ownActiveWorkingDirs: () => [],
      readConfig: () => ({ enabled: true, dryRun: false, minAgeHours: 24, intervalMinutes: 60 }),
      sweep: sweepMock,
      log,
    });
    const resCorrupt = await sweeperFailClosed();
    expect(resCorrupt.ran).toBe(false);
    expect(sweepMock).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);

    // Single-flight check
    let release!: () => void;
    const blockingSweep = vi.fn(() => new Promise<any>(resolvePromise => {
      release = () => resolvePromise({
        dryRun: true,
        minAgeMs: DEFAULT_ORPHAN_TEMP_MAX_AGE_MS,
        scanned: 0,
        removed: [],
        wouldRemove: [],
        skipped: [],
        results: [],
      });
    }));
    const sweeperSF = createOrphanTempSweeper({
      dataDir: env.dataDir,
      ownActiveSessionIds: () => [],
      ownActiveWorkingDirs: () => [],
      readAllActiveSessionIds: () => new Set(),
      readAllActiveWorkingDirs: () => new Set(),
      readConfig: () => ({ enabled: true, dryRun: true, minAgeHours: 24, intervalMinutes: 60 }),
      sweep: blockingSweep,
      log,
    });
    const first = sweeperSF();
    await vi.waitFor(() => expect(blockingSweep).toHaveBeenCalledTimes(1));
    const second = await sweeperSF();
    expect(second.ran).toBe(false);
    expect(blockingSweep).toHaveBeenCalledTimes(1);
    release();
    await first;
  });

  it('recovers a dir skipped at session exit for unpushed commits once pushed and aged >24h', async () => {
    const env = makeSandboxRoot();
    const cloneDir = join(env.tempRoot, 'botmux-recover-later');
    makeRemoteAndClone(env.root, cloneDir);
    const t0 = Date.now() - 25 * 60 * 60 * 1000;

    registerSessionTempDir(cloneDir, {
      sessionId: 'sess-ephemeral',
      dataDir: env.dataDir,
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      sourceDirs: [env.sourceDir],
      pid: 999_999_999,
      now: t0,
    });
    git(cloneDir, 'checkout', '-b', 'feat/later');
    writeFileSync(join(cloneDir, 'f.txt'), 'wip\n');
    git(cloneDir, 'add', 'f.txt');
    git(cloneDir, 'commit', '-m', 'wip');

    // Session exits while unpushed -> skipped, and marker stamped terminal
    const exitRes = await cleanupRegisteredTempDirsForSession(env.dataDir, 'sess-ephemeral', {
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      sourceDirs: [env.sourceDir],
      processChecker: async () => ({ status: 'free' }),
      now: t0,
    });
    expect(exitRes[0]?.reason).toBe('unpushed_commits');
    expect(existsSync(cloneDir)).toBe(true);
    const marker = readTempDirOwnershipMarker(cloneDir);
    expect(marker.status).toBe('ok');
    if (marker.status === 'ok') expect(marker.marker.taskState).toBe('terminal');

    // Still refused by orphan sweep while unpushed
    utimesSync(cloneDir, new Date(t0), new Date(t0));
    const sweepStillBlocked = await sweepOrphanBotmuxTempDirs({
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      dryRun: false,
      processChecker: async () => ({ status: 'free' }),
    });
    expect(sweepStillBlocked.removed).toEqual([]);
    expect(existsSync(cloneDir)).toBe(true);

    // Now push commits -> orphan sweep reclaims after >24h
    git(cloneDir, 'push', 'origin', 'feat/later');
    utimesSync(cloneDir, new Date(t0), new Date(t0));
    const sweepClean = await sweepOrphanBotmuxTempDirs({
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      dryRun: false,
      processChecker: async () => ({ status: 'free' }),
    });
    expect(sweepClean.removed).toEqual([cloneDir]);
    expect(existsSync(cloneDir)).toBe(false);
  });
});

describe('CLI `botmux temp-dir` subcommand', () => {
  it('registers, lists, dry-runs, and cleans up a session temp dir via CLI', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-cli-temp-')));
    cleanupDirs.push(dir);
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-cli-data-')));
    cleanupDirs.push(dataDir);

    const run = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runTempDirCommand(args, {
        stdout: l => out.push(l),
        stderr: l => err.push(l),
        env: { ...process.env, SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: 'cli-sess-1' },
      });
      return { code, out: out.join('\n'), err: err.join('\n') };
    };

    const reg = await run(['register', dir, '--kind', 'pr-ci-clone', '--json']);
    expect(reg.code).toBe(0);
    expect(JSON.parse(reg.out).ok).toBe(true);

    const list = await run(['list', '--json']);
    expect(list.code).toBe(0);
    expect(JSON.parse(list.out).entries.map((e: { path: string }) => e.path)).toEqual([dir]);

    const dry = await run(['cleanup', '--dry-run', '--json']);
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.out).results[0].action).toBe('would_remove');
    expect(existsSync(dir)).toBe(true);

    const sweepDry = await run(['sweep', '--json']);
    expect(sweepDry.code).toBe(0);
    expect(JSON.parse(sweepDry.out).report.dryRun).toBe(true);
    expect(existsSync(dir)).toBe(true);

    const clean = await run(['cleanup', '--json']);
    expect(clean.code).toBe(0);
    expect(JSON.parse(clean.out).results[0].action).toBe('removed');
    expect(existsSync(dir)).toBe(false);
  });

  it('supports --flag=value, rejects missing flag values, and fails closed on corrupt stores', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-cli-flag-')));
    cleanupDirs.push(dir);
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-cli-corrupt-')));
    cleanupDirs.push(dataDir);

    const run = async (args: string[], extraEnv: Record<string, string> = {}) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runTempDirCommand(args, {
        stdout: l => out.push(l),
        stderr: l => err.push(l),
        env: { ...process.env, SESSION_DATA_DIR: dataDir, ...extraEnv },
      });
      return { code, out: out.join('\n'), err: err.join('\n') };
    };

    // Missing value before another flag must fail rather than swallowing `--json`
    const missingVal = await run(['register', dir, '--session', '--json']);
    expect(missingVal.code).toBe(2);

    // `--session=id` form succeeds and `unregister` strips marker on disk too
    const reg = await run(['register', dir, '--session=cli-eq-1', '--json']);
    expect(reg.code).toBe(0);
    expect(existsSync(join(dir, TEMP_DIR_OWNER_MARKER_FILE))).toBe(true);

    const unreg = await run(['unregister', dir, '--session=cli-eq-1', '--json']);
    expect(unreg.code).toBe(0);
    expect(existsSync(join(dir, TEMP_DIR_OWNER_MARKER_FILE))).toBe(false);

    // Corrupt SQLite store forces fail-closed refusal on register & cleanup
    const corruptStoreDir = join(dataDir, 'session-stores', 'appBad');
    mkdirSync(corruptStoreDir, { recursive: true });
    writeFileSync(join(corruptStoreDir, 'sessions.db'), 'not-a-valid-sqlite-database');
    const regCorrupt = await run(['register', dir, '--session=cli-eq-1', '--json']);
    expect(regCorrupt.code).toBe(1);
    const cleanCorrupt = await run(['cleanup', '--session=cli-eq-1', '--json']);
    expect(cleanCorrupt.code).toBe(1);
  });
});

describe('adversarial hardening — git bypasses, TOCTOU, races, v3-runs, macOS probes', () => {
  it('blocks symlink to non-protected temp dir with symlink_target and refuses markRegisteredTempDirTerminal on symlinks', async () => {
    const env = makeSandboxRoot();
    const realTarget = join(env.tempRoot, 'botmux-real-target');
    const linkPath = join(env.tempRoot, 'botmux-link-to-temp');
    mkdirSync(realTarget);
    writeTempDirOwnershipMarker(realTarget, {
      sessionId: 'sess-real',
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
    });
    symlinkSync(realTarget, linkPath);

    const res = await cleanupTempDirIfSafe(linkPath, {
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      expectedSessionId: 'sess-real',
      processChecker: async () => ({ status: 'free' }),
      gitChecker: async () => ({ status: 'clean', commits: [] }),
    });
    expect(res.action).toBe('skipped');
    expect(res.reason).toBe('symlink_target');
    expect(existsSync(realTarget)).toBe(true);

    // markRegisteredTempDirTerminal must also refuse symlinks and leave marker active
    expect(markRegisteredTempDirTerminal(linkPath, 'sess-real', {
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
    })).toBe(false);
    const marker = readTempDirOwnershipMarker(realTarget);
    expect(marker.status).toBe('ok');
    if (marker.status === 'ok') expect(marker.marker.taskState).toBe('active');
  });

  it('resists ambient GIT_DIR hijack and catches bare repos, stashes, and depth-2 nested repos', async () => {
    const env = makeSandboxRoot();
    const cleanRemote = join(env.root, 'clean-origin.git');
    const cleanClone = join(env.root, 'clean-clone');
    mkdirSync(cleanRemote);
    git(cleanRemote, 'init', '--bare');
    git(env.root, 'clone', cleanRemote, cleanClone);
    git(cleanClone, 'config', 'user.email', 'test@example.com');
    git(cleanClone, 'config', 'user.name', 'Test User');
    writeFileSync(join(cleanClone, 'README.md'), 'clean\n');
    git(cleanClone, 'add', '.');
    git(cleanClone, 'commit', '-m', 'init');
    git(cleanClone, 'push', 'origin', 'HEAD');

    // 1. Ambient GIT_DIR pointing to clean repo must NOT bypass unpushed commits in target
    const dirtyClone = join(env.tempRoot, 'botmux-git-env-hijack');
    git(env.root, 'clone', cleanRemote, dirtyClone);
    git(dirtyClone, 'config', 'user.email', 'test@example.com');
    git(dirtyClone, 'config', 'user.name', 'Test User');
    writeFileSync(join(dirtyClone, 'wip.txt'), 'unpushed\n');
    git(dirtyClone, 'add', 'wip.txt');
    git(dirtyClone, 'commit', '-m', 'unpushed');
    writeTempDirOwnershipMarker(dirtyClone, {
      sessionId: 'sess-git-hard',
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
    });
    const prevGitDir = process.env.GIT_DIR;
    process.env.GIT_DIR = join(cleanClone, '.git');
    try {
      const res = await cleanupTempDirIfSafe(dirtyClone, {
        allowedTempRoots: [env.tempRoot],
        homeDir: env.homeDir,
        dataDir: env.dataDir,
        sourceDirs: [env.sourceDir],
        expectedSessionId: 'sess-git-hard',
        processChecker: async () => ({ status: 'free' }),
      });
      expect(res.action).toBe('skipped');
      expect(res.reason).toBe('unpushed_commits');
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
    }

    // 2. Stashed work (`refs/stash`) blocks deletion even when HEAD is pushed
    const stashClone = join(env.tempRoot, 'botmux-git-stash');
    git(env.root, 'clone', cleanRemote, stashClone);
    git(stashClone, 'config', 'user.email', 'test@example.com');
    git(stashClone, 'config', 'user.name', 'Test User');
    writeFileSync(join(stashClone, 'README.md'), 'stashed edit\n');
    git(stashClone, 'stash', 'push', '-m', 'wip');
    writeTempDirOwnershipMarker(stashClone, {
      sessionId: 'sess-git-hard',
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
    });
    const stashRes = await cleanupTempDirIfSafe(stashClone, {
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      expectedSessionId: 'sess-git-hard',
      processChecker: async () => ({ status: 'free' }),
    });
    expect(stashRes.action).toBe('skipped');
    expect(stashRes.reason).toBe('unpushed_commits');

    // 3. Bare repository with local branch not pushed to any remote blocks deletion
    const bareRepo = join(env.tempRoot, 'botmux-git-bare');
    git(env.root, 'clone', '--bare', dirtyClone, bareRepo);
    writeTempDirOwnershipMarker(bareRepo, {
      sessionId: 'sess-git-hard',
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
    });
    const bareRes = cleanupTempDirIfSafeSync(bareRepo, {
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      expectedSessionId: 'sess-git-hard',
      processCheckerSync: () => ({ status: 'free' }),
    });
    expect(bareRes.action).toBe('skipped');
    expect(bareRes.reason).toBe('unpushed_commits');

    // 4. Depth-2 nested repo (`/tmp/botmux-x/workspace/repo`) with unpushed commit blocks deletion
    const deepWrapper = join(env.tempRoot, 'botmux-git-depth2');
    const deepRepo = join(deepWrapper, 'workspace', 'repo');
    mkdirSync(join(deepWrapper, 'workspace'), { recursive: true });
    git(env.root, 'clone', cleanRemote, deepRepo);
    git(deepRepo, 'config', 'user.email', 'test@example.com');
    git(deepRepo, 'config', 'user.name', 'Test User');
    writeFileSync(join(deepRepo, 'deep.txt'), 'unpushed\n');
    git(deepRepo, 'add', 'deep.txt');
    git(deepRepo, 'commit', '-m', 'deep unpushed');
    writeTempDirOwnershipMarker(deepWrapper, {
      sessionId: 'sess-git-hard',
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
    });
    const deepRes = await cleanupTempDirIfSafe(deepWrapper, {
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      expectedSessionId: 'sess-git-hard',
      processChecker: async () => ({ status: 'free' }),
    });
    expect(deepRes.action).toBe('skipped');
    expect(deepRes.reason).toBe('unpushed_commits');
  });

  it('manual cleanup neither stamps terminal nor bricks later exit cleanup, and preserves concurrent registrations', async () => {
    const env = makeSandboxRoot();
    const tracker = new SessionTempDirTracker({
      sessionId: 'sess-manual-race',
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      processChecker: async () => ({ status: 'free' }),
      gitChecker: async () => ({ status: 'clean', commits: [] }),
    });

    const dir1 = join(env.tempRoot, 'botmux-manual-1');
    const dir2 = join(env.tempRoot, 'botmux-concurrent-2');
    mkdirSync(dir1);
    mkdirSync(dir2);
    tracker.register(dir1);

    // Manual cleanup skipped because occupied -> must NOT stamp terminal and must NOT cache lastResults!
    const manualSkipped = await tracker.cleanup('manual', {
      processChecker: async () => ({ status: 'occupied', pids: [12345] }),
    });
    expect(manualSkipped[0]?.reason).toBe('process_occupied');
    const mAfterManual = readTempDirOwnershipMarker(dir1);
    expect(mAfterManual.status).toBe('ok');
    if (mAfterManual.status === 'ok') expect(mAfterManual.marker.taskState).toBe('active');

    // Concurrent registration during async cleanup of dir1 must survive in registry!
    const asyncResults = await cleanupRegisteredTempDirsForSession(env.dataDir, 'sess-manual-race', {
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      sourceDirs: [env.sourceDir],
      exitKind: 'manual',
      processChecker: async () => {
        // Simulate another process registering dir2 mid-flight
        registerSessionTempDir(dir2, {
          sessionId: 'sess-manual-race',
          allowedTempRoots: [env.tempRoot],
          homeDir: env.homeDir,
          dataDir: env.dataDir,
          sourceDirs: [env.sourceDir],
        });
        return { status: 'free' };
      },
      gitChecker: async () => ({ status: 'clean', commits: [] }),
    });
    expect(asyncResults[0]?.action).toBe('removed');
    expect(existsSync(dir1)).toBe(false);
    expect(readSessionTempRegistry(env.dataDir, 'sess-manual-race').map(e => e.path)).toEqual([dir2]);

    // Subsequent real exit cleanup on the tracker still runs and cleans dir2
    // (dir1 was already deleted by the external call, so it reports skipped/not_found).
    const exitResults = await tracker.cleanup('normal');
    const dir2Result = exitResults.find(r => r.path === dir2);
    const dir1Result = exitResults.find(r => r.path === dir1);
    expect(dir2Result?.action).toBe('removed');
    expect(dir1Result?.action).toBe('skipped');
    expect(dir1Result?.reason).toBe('not_found');
    expect(existsSync(dir2)).toBe(false);
  });

  it('honors ~/.botmux/v3-runs STATE, rejects forged marker.dataDir, respects mid-sweep disable, and catches TOCTOU token swaps', async () => {
    const env = makeSandboxRoot();
    const now = Date.now();
    const age25h = now - 25 * 60 * 60 * 1000;

    // Seed an active session in authoritative env.dataDir
    seedPersistedSessionRows(env.dataDir, 'appAuth', {
      'sess-live-auth': {
        sessionId: 'sess-live-auth',
        chatId: 'oc_1',
        rootMessageId: 'om_1',
        title: 'live',
        status: 'active',
        createdAt: new Date(age25h).toISOString(),
      },
    });

    // 1. Forged marker.dataDir pointing to empty dir must NOT bypass authoritative env.dataDir
    const emptyFakeDataDir = join(env.root, 'empty-fake-data');
    mkdirSync(emptyFakeDataDir, { recursive: true });
    const forgedDir = join(env.tempRoot, 'botmux-forged-datadir');
    mkdirSync(forgedDir);
    writeTempDirOwnershipMarker(forgedDir, {
      sessionId: 'sess-live-auth',
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: emptyFakeDataDir,
      sourceDirs: [env.sourceDir],
      pid: 999_999_999,
      now: age25h,
    });
    // Mark terminal manually to attempt bypass
    writeFileSync(
      join(forgedDir, TEMP_DIR_OWNER_MARKER_FILE),
      JSON.stringify({
        version: 1,
        owner: 'botmux',
        sessionId: 'sess-live-auth',
        taskState: 'terminal',
        pid: 999_999_999,
        dataDir: emptyFakeDataDir,
        registeredPath: forgedDir,
        createdAt: new Date(age25h).toISOString(),
        createdAtMs: age25h,
      }),
    );
    utimesSync(forgedDir, new Date(age25h), new Date(age25h));

    // 2. Real production v3-runs path `~/.botmux/v3-runs/<taskId>/STATE`
    const v3Running = join(env.homeDir, '.botmux', 'v3-runs', 'run-live-1');
    const v3Done = join(env.homeDir, '.botmux', 'v3-runs', 'run-done-1');
    mkdirSync(v3Running, { recursive: true });
    mkdirSync(v3Done, { recursive: true });
    writeFileSync(join(v3Running, 'STATE'), JSON.stringify({ runStatus: 'running' }));
    writeFileSync(join(v3Done, 'STATE'), JSON.stringify({ runStatus: 'succeeded' }));

    const dirV3Run = join(env.tempRoot, 'botmux-v3-running');
    const dirV3Done = join(env.tempRoot, 'botmux-v3-done');
    for (const [d, tid] of [[dirV3Run, 'run-live-1'], [dirV3Done, 'run-done-1']] as const) {
      mkdirSync(d);
      writeTempDirOwnershipMarker(d, {
        sessionId: `wf-${tid}`,
        taskId: tid,
        allowedTempRoots: [env.tempRoot],
        homeDir: env.homeDir,
        dataDir: env.dataDir,
        sourceDirs: [env.sourceDir],
        pid: 999_999_999,
        now: age25h,
      });
      utimesSync(d, new Date(age25h), new Date(age25h));
    }

    // 3. Unregistered dir loses its marker and is skipped by orphan sweep
    const dirUnreg = join(env.tempRoot, 'botmux-unreg-skip');
    mkdirSync(dirUnreg);
    registerSessionTempDir(dirUnreg, {
      sessionId: 'sess-unreg',
      taskId: 'run-done-1',
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      pid: 999_999_999,
      now: age25h,
    });
    expect(unregisterSessionTempDir(dirUnreg, env.dataDir, 'sess-unreg', process.platform, {
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      sourceDirs: [env.sourceDir],
    })).toBe(true);
    utimesSync(dirUnreg, new Date(age25h), new Date(age25h));

    const sweepRes = await sweepOrphanBotmuxTempDirs({
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      dryRun: false,
      now,
      processChecker: async () => ({ status: 'free' }),
      gitChecker: async () => ({ status: 'clean', commits: [] }),
    });
    expect(sweepRes.removed).toEqual([dirV3Done]);
    expect(existsSync(forgedDir)).toBe(true);
    expect(existsSync(dirV3Run)).toBe(true);
    expect(existsSync(dirUnreg)).toBe(true);
    expect(existsSync(dirV3Done)).toBe(false);

    // 4. Mid-sweep disable stops before touching subsequent candidates
    const stopEnv = makeSandboxRoot();
    const stopV3Done = join(stopEnv.homeDir, '.botmux', 'v3-runs', 'run-stop-done');
    mkdirSync(stopV3Done, { recursive: true });
    writeFileSync(join(stopV3Done, 'STATE'), JSON.stringify({ runStatus: 'succeeded' }));
    const dirStop1 = join(stopEnv.tempRoot, 'botmux-stop-1');
    const dirStop2 = join(stopEnv.tempRoot, 'botmux-stop-2');
    for (const d of [dirStop1, dirStop2]) {
      mkdirSync(d);
      writeTempDirOwnershipMarker(d, {
        sessionId: 'wf-stop',
        taskId: 'run-stop-done',
        allowedTempRoots: [stopEnv.tempRoot],
        homeDir: stopEnv.homeDir,
        dataDir: stopEnv.dataDir,
        sourceDirs: [stopEnv.sourceDir],
        pid: 999_999_999,
        now: age25h,
      });
      utimesSync(d, new Date(age25h), new Date(age25h));
    }
    let seen = 0;
    const stopRes = await sweepOrphanBotmuxTempDirs({
      allowedTempRoots: [stopEnv.tempRoot],
      homeDir: stopEnv.homeDir,
      dataDir: stopEnv.dataDir,
      sourceDirs: [stopEnv.sourceDir],
      dryRun: false,
      now,
      processChecker: async () => ({ status: 'free' }),
      gitChecker: async () => ({ status: 'clean', commits: [] }),
      beforeCandidate: () => ({ stop: ++seen > 1 }),
    });
    expect(stopRes.removed.length).toBe(1);
    expect(existsSync(dirStop1) !== existsSync(dirStop2)).toBe(true);

    // 5. TOCTOU token swap between initial check and deletion aborts removal
    const dirToctou = join(env.tempRoot, 'botmux-toctou-swap');
    mkdirSync(dirToctou);
    writeTempDirOwnershipMarker(dirToctou, {
      sessionId: 'sess-toctou',
      ownerToken: 'tok-old',
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
    });
    const toctouRes = await cleanupTempDirIfSafe(dirToctou, {
      allowedTempRoots: [env.tempRoot],
      homeDir: env.homeDir,
      dataDir: env.dataDir,
      sourceDirs: [env.sourceDir],
      expectedSessionId: 'sess-toctou',
      expectedOwnerToken: 'tok-old',
      processChecker: async () => {
        // Re-register in place with a new ownerToken while async probe was running
        writeTempDirOwnershipMarker(dirToctou, {
          sessionId: 'sess-toctou',
          ownerToken: 'tok-new',
          allowedTempRoots: [env.tempRoot],
          homeDir: env.homeDir,
          dataDir: env.dataDir,
          sourceDirs: [env.sourceDir],
        });
        return { status: 'free' };
      },
      gitChecker: async () => ({ status: 'clean', commits: [] }),
    });
    expect(toctouRes.action).toBe('skipped');
    expect(toctouRes.reason).toBe('toctou_changed');
    expect(existsSync(dirToctou)).toBe(true);

    // 6. macOS ps -E multi-line env continuation + case-insensitive needle matching
    const psOut = [
      '  100 node worker.js PATH=/usr/bin MULTI=line1',
      '  /Private/Tmp/Botmux-Self-Only',
      '  200 zsh TMPDIR=/Private/Tmp/Botmux-Other-Case PATH=/usr/bin',
    ].join('\n');
    const refs = findLiveProcessReferencesSync(
      ['/private/tmp/botmux-self-only', '/private/tmp/botmux-other-case'],
      { platform: 'darwin', selfPid: 100, excludePids: new Set([100]), runPsSync: () => psOut },
    );
    expect(refs).not.toBeNull();
    expect(refs?.has('/private/tmp/botmux-self-only')).toBe(false);
    expect(refs?.has('/private/tmp/botmux-other-case')).toBe(true);
  });
});
