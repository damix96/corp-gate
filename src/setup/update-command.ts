import { existsSync } from 'node:fs';
import os from 'node:os';
import { RuntimeArguments } from '../runtime/arguments.js';
import { RuntimeClient } from '../runtime/client.js';
import { RuntimeLauncher } from '../runtime/launcher.js';
import { HostLaunch } from '../runtime/host-launch.js';
import { RuntimeSettings } from '../runtime/settings.js';
import { AutostartInstaller } from './autostart.js';
import { InitIntegrations } from './init-integrations.js';

export interface UpdateReport {
  previousVersion: string | null;
  currentVersion: string;
  restarted: boolean;
  autostartUpdated: boolean;
  skillsUpdated: string[];
  status: string;
}

export interface UpdateCommandDeps {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  client?: Pick<RuntimeClient, 'inspect'>;
  launcher?: Pick<RuntimeLauncher, 'stop' | 'ensure'>;
  autostart?: Pick<AutostartInstaller, 'current' | 'install'>;
  integrations?: Pick<InitIntegrations, 'knownSkillDirs' | 'syncSkillDir'>;
}

export class UpdateCommand {
  constructor(private settings: RuntimeSettings, private deps: UpdateCommandDeps = {}) {}

  public run = async (args?: RuntimeArguments): Promise<UpdateReport> => {
    const json = Boolean(args?.values.json);
    const viaScheduler = Boolean(args?.values['via-scheduler']);
    const homeDir = this.deps.homeDir ?? os.homedir();
    const env = this.deps.env ?? process.env;
    const client = this.deps.client ?? new RuntimeClient(this.settings);
    const launcher = this.deps.launcher ?? new RuntimeLauncher(this.settings, new HostLaunch(this.settings, viaScheduler).start, process.platform, viaScheduler);
    const autostart = this.deps.autostart ?? new AutostartInstaller(this.settings, undefined, process.platform, env, homeDir);
    const integrations = this.deps.integrations ?? new InitIntegrations({ settings: this.settings, homeDir, env });
    const current = await client.inspect().catch(() => undefined);
    const previousVersion = current?.identity.version ?? null;
    const restarted = current ? await launcher.stop() : false;
    const activeAutostart = autostart.current();
    const autostartUpdated = activeAutostart !== 'off' ? autostart.install(activeAutostart).changed : false;
    const skillsUpdated = integrations.knownSkillDirs().filter(dir => existsSync(dir) && integrations.syncSkillDir(dir));
    const identity = await launcher.ensure(false, Date.now() - Math.round(process.uptime() * 1000));
    const report: UpdateReport = { previousVersion, currentVersion: identity.version, restarted, autostartUpdated, skillsUpdated, status: identity.state };
    if (json) console.log(JSON.stringify(report));
    else this.printSummary(report);
    return report;
  };

  private printSummary = (report: UpdateReport): void => {
    const lines = [
      `CorpGate update complete (${report.status})`,
      `Previous version: ${report.previousVersion ?? 'not running'}`,
      `Current version:  ${report.currentVersion}`,
      `Daemon restarted: ${report.restarted ? 'yes' : 'no'}`,
      `Autostart updated:${report.autostartUpdated ? ' yes' : ' no'}`,
      `Skills updated:   ${report.skillsUpdated.length > 0 ? report.skillsUpdated.join(', ') : 'none'}`,
    ];
    console.log(lines.join('\n'));
  };
}
