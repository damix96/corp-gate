import { existsSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { RuntimeSettings } from './settings.js';
import { WindowsTask } from '../setup/windows-task.js';
import { UnixLaunch } from '../setup/unix-launch.js';
import { CommandRunner } from '../setup/commands.js';

export class HostLaunch {
  constructor(private settings: RuntimeSettings, private viaScheduler = false, private spawner: typeof spawn = spawn, private runScheduler?: CommandRunner) {}

  public start = async (_timeout: number): Promise<void> => {
    if (this.viaScheduler) {
      if (process.platform === 'win32') new WindowsTask(this.settings, this.runScheduler).start();
      else new UnixLaunch(this.settings, this.runScheduler).start(process.platform);
      return;
    }
    const compiled = path.join(this.settings.packageRoot, 'dist', 'index.js');
    const entry = existsSync(compiled) ? compiled : process.argv[1];
    if (!entry) throw new Error('Could not resolve CorpGate entry script');
    const tsxLoader = path.join(this.settings.packageRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs');
    const execArgs = entry.endsWith('.ts') ? ['--import', existsSync(tsxLoader) ? pathToFileURL(tsxLoader).href : 'tsx'] : [];
    mkdirSync(this.settings.dataDir, { recursive: true });
    await new Promise<void>((resolve, reject) => {
      const child = this.spawner(process.execPath, [...execArgs, entry, 'serve', ...this.settings.arguments()], { detached: true, windowsHide: true, stdio: 'ignore', cwd: this.settings.dataDir, env: process.env });
      let settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        child.unref();
        error ? reject(error) : resolve();
      };
      child.once('error', finish);
      child.once('spawn', () => finish());
    });
  };
}
