import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuntimeArguments } from '../../src/runtime/arguments.js';
import { RuntimeCommand } from '../../src/runtime/command.js';
import { RuntimeIdentity } from '../../src/runtime/identity.js';
import { RuntimeLauncher } from '../../src/runtime/launcher.js';
import { RuntimeSettings } from '../../src/runtime/settings.js';
import { AutostartMode } from '../../src/setup/autostart.js';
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
      await assert.rejects(runtimeCmd.run(['start', '--window-mode', 'invalid']), /Invalid --window-mode/);
      await runtimeCmd.run(['autostart', 'off', '--window-mode', 'minimized', '--data-dir', dataDir, '--db', ':memory:']);
      assert.equal(new WindowsLaunchModeStore(dataDir).read(), 'minimized');
      const winLauncher = new RuntimeLauncher(new RuntimeSettings({ dataDir, databasePath: ':memory:', port: 43239, startupTimeoutMs: 120 }), async () => {}, 'win32');
      await assert.rejects(winLauncher.ensure(), /Windows launch mode "minimized".*--window-mode minimized \(or normal\)/);
      console.log('PASS update: daemon stop/start, autostart refresh, existing-only skill sync, and JSON/human output');
    } finally { rmSync(root, { recursive: true, force: true }); }
  };
}

await new UpdateTests().run();
