import { mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { RuntimeSettings } from '../runtime/settings.js';
import { HostCommand } from './host-command.js';
import { CommandRunner, SystemCommands } from './commands.js';
import { WindowsLaunchMode, WindowsLaunchModeStore } from './launch-mode.js';

export class WindowsTask {
  constructor(private settings: RuntimeSettings, private run: CommandRunner = SystemCommands.run, private env: NodeJS.ProcessEnv = process.env, private mode?: WindowsLaunchMode) {}
  public name = (login = false): string => 'CorpGate-' + (login ? 'Autostart-' : 'Start-') + createHash('sha256').update(this.settings.dataDir + '|' + this.settings.port).digest('hex').slice(0, 16);
  public definition = (login = false, mode = this.resolveMode(), user = this.user(), shell = HostCommand.shell(this.settings)): string => { const exec = this.exec(mode, shell); return this.buildXml(login, exec.command, exec.args, user); };
  public install = (login = false): boolean => {
    const user = this.user();
    const definition = this.definition(login, this.resolveMode(), user);
    const schtasks = SystemCommands.system32('schtasks.exe', this.env);
    const existing = this.run(schtasks, ['/Query', '/TN', this.name(login), '/XML']);
    if (existing.ok && this.matches(existing.output, definition)) return false;
    if (existing.ok && !existing.output.includes('CorpGate user-session launch')) throw new Error('The task name is already used by another application. No task was changed.');
    if (existing.ok && !this.knownDefinitions(login, user).some(known => this.matches(existing.output, known))) throw new Error('The saved task was changed outside CorpGate; it was not overwritten.');
    const directory = mkdtempSync(path.join(os.tmpdir(), 'corpgate-task-'));
    const file = path.join(directory, 'task.xml');
    try {
      writeFileSync(file, '\uFEFF' + definition, 'utf16le');
      SystemCommands.require(this.run, schtasks, ['/Create', '/TN', this.name(login), '/XML', file, '/F'], 'Task Scheduler registration was denied or failed. No alternative method was attempted.');
      const saved = SystemCommands.require(this.run, schtasks, ['/Query', '/TN', this.name(login), '/XML'], 'Task Scheduler registration could not be verified.');
      if (!this.matches(saved, definition)) throw new Error('Task Scheduler saved a different command or session setting.');
      return true;
    } finally { rmSync(file, { force: true }); rmdirSync(directory); }
  };
  public start = (): void => { this.install(false); SystemCommands.require(this.run, SystemCommands.system32('schtasks.exe', this.env), ['/Run', '/TN', this.name(false)], 'Task Scheduler could not start CorpGate. Check the logged-in user session and task permissions.'); };
  public remove = (login = true): boolean => {
    const schtasks = SystemCommands.system32('schtasks.exe', this.env);
    const task = this.run(schtasks, ['/Query', '/TN', this.name(login), '/XML']);
    if (!task.ok) return false;
    if (!task.output.includes('CorpGate user-session launch')) throw new Error('The saved task was changed outside CorpGate; it was not removed.');
    const user = this.user();
    if (!this.knownDefinitions(login, user).some(known => this.matches(task.output, known))) throw new Error('The saved task was changed outside CorpGate; it was not removed.');
    SystemCommands.require(this.run, schtasks, ['/Delete', '/TN', this.name(login), '/F'], 'Task Scheduler could not remove the CorpGate registration.');
    return true;
  };
  private resolveMode = (): WindowsLaunchMode => this.mode ?? new WindowsLaunchModeStore(this.settings.dataDir).read();
  private knownDefinitions = (login: boolean, user: string): string[] => WindowsLaunchModeStore.modes.flatMap(mode => HostCommand.shells(this.settings).map(shell => this.definition(login, mode, user, shell)));
  private exec = (mode: WindowsLaunchMode, shell = HostCommand.shell(this.settings)): { command: string; args: string } => {
    const cmd = SystemCommands.system32('cmd.exe', this.env);
    if (mode === 'headless') return { command: SystemCommands.system32('conhost.exe', this.env), args: '--headless ' + SystemCommands.quote(cmd) + ' ' + this.cmdArgs(shell) };
    if (mode === 'minimized') return { command: cmd, args: '/d /s /c "start "" /min ' + SystemCommands.quote(cmd) + ' ' + this.cmdArgs(shell) + '"' };
    return { command: cmd, args: this.cmdArgs(shell) };
  };
  private cmdArgs = (shell = HostCommand.shell(this.settings)): string => '/d /s /c "' + shell + '"';
  private buildXml = (login: boolean, command: string, args: string, user = this.user()): string => {
    const xml = HostCommand.xml;
    return '<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><RegistrationInfo><Description>CorpGate user-session launch</Description></RegistrationInfo><Triggers>' + (login ? '<LogonTrigger><Enabled>true</Enabled><UserId>' + xml(user) + '</UserId></LogonTrigger>' : '') + '</Triggers><Principals><Principal id="User"><UserId>' + xml(user) + '</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><Enabled>true</Enabled></Settings><Actions Context="User"><Exec><Command>' + xml(command) + '</Command><Arguments>' + xml(args) + '</Arguments></Exec></Actions></Task>';
  };
  private matches = (saved: string, expected: string): boolean => {
    const read = (xml: string, tag: string): string | undefined => xml.match(new RegExp('<' + tag + '>([^<]*)</' + tag + '>'))?.[1].replace(/&(lt|gt|amp|quot|apos);/g, (_, name: string) => ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[name]!));
    return ['Command', 'Arguments', 'UserId', 'LogonType', 'RunLevel'].every(tag => {
      const left = read(saved, tag) ?? (tag === 'RunLevel' ? 'LeastPrivilege' : undefined);
      const right = read(expected, tag) ?? (tag === 'RunLevel' ? 'LeastPrivilege' : undefined);
      return tag === 'Command' ? left?.toLowerCase() === right?.toLowerCase() : left === right;
    }) && saved.includes('<LogonTrigger>') === expected.includes('<LogonTrigger>');
  };
  private user = (): string => {
    const user = this.run(SystemCommands.system32('whoami.exe', this.env), ['/user', '/fo', 'csv', '/nh']);
    const sid = user.output.match(/S-1-\d+(?:-\d+)+/i)?.[0];
    if (!user.ok || !sid) throw new Error('Cannot determine the current Windows user for interactive launch.');
    return sid;
  };
}
