import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import os from 'node:os';
import { RuntimeArguments } from '../../src/runtime/arguments.js';
import { RuntimeSettings } from '../../src/runtime/settings.js';
import { AutostartInstaller } from '../../src/setup/autostart.js';
import { CommandRunner, SystemCommands } from '../../src/setup/commands.js';
import { HostCommand } from '../../src/setup/host-command.js';
import { InitCommand } from '../../src/setup/init-command.js';
import { UnixLaunch } from '../../src/setup/unix-launch.js';
import { WindowsTask } from '../../src/setup/windows-task.js';
import { WindowsShortcut } from '../../src/setup/windows-shortcut.js';
import { WindowsLaunchModeStore } from '../../src/setup/launch-mode.js';

class AutostartTests {
  public run = async (): Promise<void> => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'corpgate-autostart-'));
    const settings = new RuntimeSettings({ dataDir: path.join(root, "space & percent %TEMP% '"), port: 43234 });
    const env: NodeJS.ProcessEnv = { ...process.env, APPDATA: path.join(root, 'appdata'), PATH: '/usr/bin:/opt/node/bin', DISPLAY: ':1' };
    const sys = (binary: string, customEnv = env): string => SystemCommands.system32(binary, customEnv);
    const commands: Array<{ file: string; args: string[] }> = [];
    const tasks = new Map<string, string>();
    let registry = '';
    const run: CommandRunner = (file, args) => {
      commands.push({ file, args });
      if (file.toLowerCase().endsWith('\\whoami.exe')) return { ok: true, output: '"user","S-1-5-21-12345-1001"', status: 0 };
      if (file.toLowerCase().endsWith('\\reg.exe')) { if (args[0] === 'add') registry = args[args.indexOf('/d') + 1]; if (args[0] === 'delete') registry = ''; return { ok: args[0] !== 'query' || Boolean(registry), output: registry, status: registry || args[0] !== 'query' ? 0 : 1 }; }
      const name = args[args.indexOf('/TN') + 1];
      if (file.toLowerCase().endsWith('\\schtasks.exe')) {
        if (args[0] === '/Create') tasks.set(name, readFileSync(args[args.indexOf('/XML') + 1], 'utf16le').replace(/^\uFEFF/, ''));
        if (args[0] === '/Delete') tasks.delete(name);
        return { ok: args[0] !== '/Query' || tasks.has(name), output: tasks.get(name) || '', status: 0 };
      }
      return { ok: true, output: 'active', status: 0 };
    };
    try {
      const registryMode = new AutostartInstaller(settings, run, 'win32', env, root);
      assert.equal(registryMode.install('registry').changed, true);
      assert.equal(registryMode.install('registry').changed, false);
      assert.ok(registry.includes('"' + sys('conhost.exe') + '" --headless ' + sys('cmd.exe') + ' /d /s /c "npx -y corp-gate start --host-settings'));
      assert.ok(!registry.includes('powershell') && !registry.includes('node.exe') && !registry.includes('%TEMP%'));
      assert.equal(registryMode.install('off').changed, true);
      assert.equal(registryMode.install('off').changed, false);
      const scheduler = new AutostartInstaller(settings, run, 'win32', env, root);
      assert.equal(scheduler.install('scheduler').changed, true);
      assert.equal(scheduler.install('scheduler').changed, false);
      assert.equal(scheduler.install('off').changed, true);
      new WindowsTask(settings, run, env).start();
      assert.ok([...tasks.values()].every(xml => xml.includes('<Command>' + HostCommand.xml(sys('conhost.exe')) + '</Command>') && xml.includes('<Arguments>--headless ' + HostCommand.xml(sys('cmd.exe')) + ' /d /s /c ') && xml.includes('<LogonType>InteractiveToken</LogonType>') && !xml.includes('<LogonTrigger>')));
      assert.ok(commands.filter(item => /(whoami|reg|schtasks)\.exe$/i.test(item.file)).every(item => item.file === sys(path.win32.basename(item.file))));
      const gitBashEnv: NodeJS.ProcessEnv = { SYSTEMROOT: 'D:\\WinGit', COMSPEC: 'D:\\WinGit\\System32\\cmd.exe' };
      assert.equal(SystemCommands.system32('whoami.exe', gitBashEnv), 'D:\\WinGit\\System32\\whoami.exe');
      const task = new WindowsTask(settings, run, gitBashEnv);
      assert.ok(task.definition(true).includes('<Command>D:\\WinGit\\System32\\conhost.exe</Command>'));
      tasks.set(task.name(true), '<?xml version="1.0"?><Task><RegistrationInfo><Description>CorpGate user-session launch</Description></RegistrationInfo><Triggers><LogonTrigger><Enabled>true</Enabled><UserId>S-1-5-21-12345-1001</UserId></LogonTrigger></Triggers><Principals><Principal><UserId>S-1-5-21-12345-1001</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Actions><Exec><Command>D:\\WinGit\\System32\\cmd.exe</Command><Arguments>/d /s /c &quot;' + HostCommand.shell(settings) + '&quot;</Arguments></Exec></Actions></Task>');
      assert.equal(task.remove(true), true);
      tasks.set(task.name(true), '<?xml version="1.0"?><Task><RegistrationInfo><Description>CorpGate user-session launch</Description></RegistrationInfo><Actions><Exec><Command>evil.exe</Command><Arguments>bad</Arguments></Exec></Actions></Task>');
      assert.throws(() => task.remove(true), /outside CorpGate/);
      const legacyReg = new AutostartInstaller(settings, run, 'win32', gitBashEnv, root);
      registry = '"' + gitBashEnv.COMSPEC + '" /d /s /c "' + HostCommand.shell(settings) + '"';
      assert.equal(legacyReg.install('registry').changed, true);
      assert.ok(registry.includes('--headless D:\\WinGit\\System32\\cmd.exe'));
      registry = '"' + gitBashEnv.COMSPEC + '" /d /s /c "' + HostCommand.shell(settings) + '"';
      assert.equal(legacyReg.install('off').changed, true);
      assert.equal(registry, '');
      const calls = commands.length;
      const denied = new AutostartInstaller(settings, () => ({ ok: false, output: '', status: 5 }), 'win32', env, root);
      assert.throws(() => denied.install('registry'), /denied or failed/);
      assert.equal(commands.length, calls);

      const modeDir = path.join(root, 'mode-store-data');
      const modeStore = new WindowsLaunchModeStore(modeDir);
      assert.equal(modeStore.read(), 'headless');
      assert.equal(existsSync(modeDir), false);
      assert.equal(WindowsLaunchModeStore.parse(undefined), undefined);
      assert.equal(WindowsLaunchModeStore.parse('minimized'), 'minimized');
      assert.throws(() => WindowsLaunchModeStore.parse('bad'), /Invalid --window-mode/);

      const modeSettings = new RuntimeSettings({ dataDir: modeDir, port: 43235 });
      const modeTask = new WindowsTask(modeSettings, run, env);
      assert.ok(modeTask.definition(false, 'headless').includes('<Command>' + HostCommand.xml(sys('conhost.exe')) + '</Command>'));
      const minXml = modeTask.definition(false, 'minimized');
      assert.ok(minXml.includes('<Command>' + HostCommand.xml(sys('cmd.exe')) + '</Command>'));
      assert.ok(minXml.includes(HostCommand.xml('/d /s /c "start "" /min ' + sys('cmd.exe') + ' /d /s /c "' + HostCommand.shell(modeSettings) + '""')));
      const normXml = modeTask.definition(false, 'normal');
      assert.ok(normXml.includes('<Command>' + HostCommand.xml(sys('cmd.exe')) + '</Command>'));
      assert.ok(normXml.includes('<Arguments>' + HostCommand.xml('/d /s /c "' + HostCommand.shell(modeSettings) + '"') + '</Arguments>'));

      const modeAutostart = new AutostartInstaller(modeSettings, run, 'win32', env, root);
      assert.equal(modeAutostart.install('registry').changed, true);
      assert.ok(registry.includes('conhost.exe'));
      modeStore.write('minimized');
      assert.equal(modeStore.read(), 'minimized');
      assert.equal(modeAutostart.install('registry').changed, true);
      assert.equal(modeAutostart.install('registry').changed, false);
      assert.ok(registry.includes('start "" /min'));
      modeStore.write('normal');
      assert.equal(modeAutostart.install('registry').changed, true);
      assert.ok(!registry.includes('conhost.exe') && !registry.includes('start "" /min'));
      modeStore.write('headless');
      assert.equal(modeAutostart.install('off').changed, true);
      assert.equal(registry, '');
      registry = 'evil.exe --bad';
      assert.throws(() => modeAutostart.install('registry'), /outside CorpGate/);
      registry = '';

      modeStore.write('headless');
      assert.equal(modeAutostart.install('scheduler').changed, true);
      modeStore.write('minimized');
      assert.equal(modeAutostart.install('scheduler').changed, true);
      assert.equal(modeAutostart.install('scheduler').changed, false);
      assert.ok((tasks.get(modeTask.name(true)) || '').includes('start &quot;&quot; /min'));
      modeStore.write('normal');
      assert.equal(modeAutostart.install('off').changed, true);
      assert.equal(tasks.has(modeTask.name(true)), false);
      const unix = new UnixLaunch(settings, run, env, root);
      for (const mode of ['xdg', 'systemd', 'launchagent'] as const) {
        assert.ok(unix.content(mode).includes(mode === 'launchagent' ? '<string>npx</string><string>-y</string><string>corp-gate</string>' : 'npx -y corp-gate start --host-settings'));
        assert.equal(unix.install(mode), true);
        assert.equal(unix.install(mode), false);
        assert.equal(unix.remove(mode), true);
      }
      assert.equal(HostCommand.decode(HostCommand.settings(settings)).dataDir, settings.dataDir);
      if (process.platform === 'win32') {
        const target = path.join(root, 'actual shortcut.lnk');
        const shortcuts = new WindowsShortcut();
        const definition = { executable: SystemCommands.system32('cmd.exe'), arguments: '/d /s /c "npx --version"', workingDirectory: root, windowStyle: 7 };
        shortcuts.write(target, definition);
        assert.equal(shortcuts.equal(shortcuts.inspect(target), definition), true);
        assert.equal(existsSync(target), true);
      }
      await this.testInteractiveInitWindowMode(root);
      console.log('PASS autostart: no-PS npx command, conhost headless, System32 paths, legacy upgrade/removal, idempotent registry/task/files, only owned removal, policy denial no fallback, strict host settings; real temporary Windows shortcut serialization');
    } finally { rmSync(root, { recursive: true, force: true }); }
  };

  private testInteractiveInitWindowMode = async (root: string): Promise<void> => {
    const homeDir = path.join(root, 'init-home');
    const cwd = path.join(root, 'init-proj');
    const dataDir = path.join(root, 'init-data');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ projects: {} }));
    const settings = new RuntimeSettings({ dataDir, databasePath: ':memory:', port: 8767 });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let sentSel = false;
    let sentMode = false;
    stdout.on('data', chunk => {
      const text = String(chunk);
      if (!sentSel && text.includes('Enter numbers to toggle')) { sentSel = true; stdin.write('\n'); }
      if (!sentMode && text.includes('Choose Windows launch mode')) { sentMode = true; stdin.write('2\n'); }
    });
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (msg?: unknown) => { logs.push(String(msg ?? '')); };
    try {
      const cmd = new InitCommand(settings, { homeDir, cwd, env: {}, platform: 'win32', isTTY: true, stdin, stdout });
      await cmd.run(new RuntimeArguments(['init', '--cwd', cwd, '--data-dir', dataDir, '--db', ':memory:']));
      assert.equal(new WindowsLaunchModeStore(dataDir).read(), 'minimized');
      assert.ok(logs.join('\n').includes('If CorpGate stops or after a reboot (without autostart), run: npx -y corp-gate@latest start'));
      const stdin2 = new PassThrough();
      const stdout2 = new PassThrough();
      stdout2.on('data', chunk => { if (String(chunk).includes('Enter numbers to toggle')) stdin2.write('\n'); });
      const cmd2 = new InitCommand(settings, { homeDir, cwd, env: {}, platform: 'win32', isTTY: true, stdin: stdin2, stdout: stdout2 });
      await cmd2.run(new RuntimeArguments(['init', '--cwd', cwd, '--data-dir', dataDir, '--db', ':memory:', '--window-mode', 'normal']));
      assert.equal(new WindowsLaunchModeStore(dataDir).read(), 'normal');
    } finally { console.log = origLog; }
  };
}

await new AutostartTests().run();
