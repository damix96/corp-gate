import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuntimeArguments } from '../../src/runtime/arguments.js';
import { RuntimeCommand } from '../../src/runtime/command.js';
import { HostLaunch } from '../../src/runtime/host-launch.js';
import { RuntimeIdentity } from '../../src/runtime/identity.js';
import { RuntimeLauncher } from '../../src/runtime/launcher.js';
import { RuntimeSettings } from '../../src/runtime/settings.js';
import { AutostartMode } from '../../src/setup/autostart.js';
import { CommandRunner } from '../../src/setup/commands.js';
import { WindowsLaunchModeStore } from '../../src/setup/launch-mode.js';
import { UpdateCommand } from '../../src/setup/update-command.js';

class UpdateTests {
  private captureLogs = async (fn: () => Promise<unknown>): Promise<string[]> => {
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (msg?: unknown) => { logs.push(String(msg ?? '')); };
    try { await fn(); }
    finally { console.log = origLog; }
    return logs;
  };

  public run = async (): Promise<void> => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'corpgate-update-'));
    const homeDir = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const claudeSkillDir = path.join(homeDir, '.claude', 'skills', 'corp-gate');
    mkdirSync(claudeSkillDir, { recursive: true });
    writeFileSync(path.join(claudeSkillDir, 'SKILL.md'), 'outdated skill\n');

    const settings = new RuntimeSettings({ dataDir, databasePath: ':memory:', port: 8767 });
    const makeIdentity = (version: string): RuntimeIdentity => ({
      product: 'corp-gate', runtimeProtocol: 1, version, instanceId: '11111111-1111-4111-8111-111111111111',
      startedAt: Date.now(), pid: process.pid, port: 8767, state: 'ready',
    });

    try {
      const calls: string[] = [];
      const cmd1 = new UpdateCommand(settings, {
        homeDir,
        env: {},
        client: { inspect: async () => ({ identity: makeIdentity('1.0.0'), record: {} as any }) },
        launcher: {
          stop: async () => { calls.push('stop'); return true; },
          ensure: async () => { calls.push('ensure'); return makeIdentity(settings.version); },
        },
        autostart: {
          current: () => 'scheduler',
          install: (mode: AutostartMode) => { calls.push('autostart:' + mode); return { mode, changed: true, message: 'ok' }; },
        },
      });
      const logs1 = await this.captureLogs(() => cmd1.run(new RuntimeArguments(['status', '--json', '--data-dir', dataDir, '--db', ':memory:'])));
      const report1 = JSON.parse(logs1[0]);
      assert.deepEqual(calls, ['stop', 'autostart:scheduler', 'ensure']);
      assert.equal(report1.previousVersion, '1.0.0');
      assert.equal(report1.currentVersion, settings.version);
      assert.equal(report1.restarted, true);
      assert.equal(report1.autostartUpdated, true);
      assert.deepEqual(report1.skillsUpdated, [claudeSkillDir]);
      assert.equal(report1.status, 'ready');
      assert.equal(existsSync(path.join(homeDir, '.cursor', 'skills', 'corp-gate')), false);
      assert.equal(existsSync(path.join(claudeSkillDir, 'references', 'setup-and-recovery.md')), true);
      assert.ok(readFileSync(path.join(claudeSkillDir, 'SKILL.md'), 'utf8').includes('# CorpGate'));

      const calls2: string[] = [];
      const cmd2 = new UpdateCommand(settings, {
        homeDir,
        env: {},
        client: { inspect: async () => undefined },
        launcher: {
          stop: async () => { calls2.push('stop'); return true; },
          ensure: async () => { calls2.push('ensure'); return makeIdentity(settings.version); },
        },
        autostart: {
          current: () => 'off',
          install: (mode: AutostartMode) => { calls2.push('autostart:' + mode); return { mode, changed: true, message: 'ok' }; },
        },
      });
      const logs2 = await this.captureLogs(() => cmd2.run());
      assert.deepEqual(calls2, ['ensure']);
      assert.ok(logs2[0].includes('CorpGate update complete (ready)'));
      assert.ok(logs2[0].includes('Previous version: not running'));
      assert.ok(logs2[0].includes('Daemon restarted: no'));
      assert.ok(logs2[0].includes('Skills updated:   none'));

      const runtimeCmd = new RuntimeCommand({ createRuntime: async () => { throw new Error('unused'); }, startBridge: async () => {} });
      const helpLogs = await this.captureLogs(() => runtimeCmd.run(['update', '--help']));
      assert.ok(helpLogs[0].includes('update'));
      assert.ok(helpLogs[0].includes('--window-mode'));
      assert.ok(helpLogs[0].includes('--via-scheduler'));
      assert.equal(new RuntimeArguments(['start']).values['via-scheduler'], false);
      assert.equal(new RuntimeArguments(['start', '--via-scheduler']).values['via-scheduler'], true);
      await assert.rejects(runtimeCmd.run(['start', '--window-mode', 'invalid']), /Invalid --window-mode/);
      await runtimeCmd.run(['autostart', 'off', '--window-mode', 'minimized', '--data-dir', dataDir, '--db', ':memory:']);
      assert.equal(new WindowsLaunchModeStore(dataDir).read(), 'minimized');
      const winSchedulerLauncher = new RuntimeLauncher(new RuntimeSettings({ dataDir, databasePath: ':memory:', port: 43239, startupTimeoutMs: 120 }), async () => {}, 'win32', true);
      await assert.rejects(winSchedulerLauncher.ensure(), /Windows launch mode "minimized".*--window-mode minimized \(or normal\)/);
      const winDirectLauncher = new RuntimeLauncher(new RuntimeSettings({ dataDir, databasePath: ':memory:', port: 43239, startupTimeoutMs: 120 }), async () => {}, 'win32', false);
      await assert.rejects(winDirectLauncher.ensure(), err => !/--window-mode/.test((err as Error).message) && /--via-scheduler/.test((err as Error).message));
      await this.testHostLaunch(root);
      console.log('PASS update: daemon stop/start, autostart refresh, existing-only skill sync, direct vs scheduler HostLaunch, and JSON/human output');
    } finally { rmSync(root, { recursive: true, force: true }); }
  };

  private testHostLaunch = async (root: string): Promise<void> => {
    const hostDir = path.join(root, 'host-launch-data');
    const hostSettings = new RuntimeSettings({ dataDir: hostDir, databasePath: ':memory:', port: 43240 });
    let spawned: { command: string; args: string[]; options: Record<string, unknown>; unrefCalled: boolean } | undefined;
    const okSpawner = ((command: string, args: string[], options: Record<string, unknown>) => {
      const child = new EventEmitter() as EventEmitter & { unref: () => void };
      const record = { command, args, options, unrefCalled: false };
      child.unref = () => { record.unrefCalled = true; };
      spawned = record;
      queueMicrotask(() => child.emit('spawn'));
      return child;
    }) as unknown as typeof import('node:child_process').spawn;
    await new HostLaunch(hostSettings, false, okSpawner).start(5000);
    assert.ok(spawned);
    assert.equal(spawned.command, process.execPath);
    assert.deepEqual(spawned.args.slice(-7), ['serve', '--data-dir', hostSettings.dataDir, '--db', hostSettings.databasePath, '--port', String(hostSettings.port)]);
    assert.equal(spawned.options.detached, true);
    assert.equal(spawned.options.windowsHide, true);
    assert.equal(spawned.options.stdio, 'ignore');
    assert.equal(spawned.options.cwd, hostSettings.dataDir);
    assert.equal(spawned.unrefCalled, true);
    assert.equal(existsSync(hostDir), true);

    const errSpawner = (() => {
      const child = new EventEmitter() as EventEmitter & { unref: () => void };
      child.unref = () => {};
      queueMicrotask(() => child.emit('error', new Error('spawn failed')));
      return child;
    }) as unknown as typeof import('node:child_process').spawn;
    await assert.rejects(new HostLaunch(hostSettings, false, errSpawner).start(5000), /spawn failed/);

    const schedulerCalls: Array<{ file: string; args: string[] }> = [];
    const tasks = new Map<string, string>();
    const schedulerRunner: CommandRunner = (file, args) => {
      schedulerCalls.push({ file, args });
      if (file.toLowerCase().endsWith('\\whoami.exe')) return { ok: true, output: '"user","S-1-5-21-12345-1001"', status: 0 };
      if (file.toLowerCase().endsWith('\\schtasks.exe')) {
        const name = args[args.indexOf('/TN') + 1];
        if (args[0] === '/Create') tasks.set(name, readFileSync(args[args.indexOf('/XML') + 1], 'utf16le').replace(/^\uFEFF/, ''));
        return { ok: args[0] !== '/Query' || tasks.has(name), output: tasks.get(name) || '', status: 0 };
      }
      return { ok: true, output: 'active', status: 0 };
    };
    if (process.platform === 'win32') {
      await new HostLaunch(hostSettings, true, okSpawner, schedulerRunner).start(5000);
      assert.ok(schedulerCalls.some(call => call.file.toLowerCase().endsWith('\\schtasks.exe') && call.args[0] === '/Run'));
    } else {
      try {
        await new HostLaunch(hostSettings, true, okSpawner, schedulerRunner).start(5000);
        assert.ok(schedulerCalls.length > 0);
      } catch (error) {
        assert.match((error as Error).message, /graphical user session|desktop session/);
      }
    }
  };
}

await new UpdateTests().run();
