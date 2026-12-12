import { RuntimeArguments } from './arguments.js';
import { RuntimeOptions, RuntimeSettings } from './settings.js';
import { CorpGateRuntime } from './service.js';
import { RuntimeLauncher } from './launcher.js';
import { HostLaunch } from './host-launch.js';
import { SetupCommand } from '../setup/command.js';
import { AutostartCommand } from '../setup/autostart-command.js';
import { InitCommand } from '../setup/init-command.js';
import { WindowsLaunchModeStore } from '../setup/launch-mode.js';
import { UpdateCommand } from '../setup/update-command.js';
import { RuntimeDiagnostics } from './diagnostics.js';
import { RuntimeProbe } from './probe.js';
import { RuntimeCredentials } from './credentials.js';
import { SecretInputBrowser } from '../secret-input/browser-launcher.js';
import { RuntimeLogger } from './logger.js';

export interface RuntimeCommands {
  createRuntime: (settings: RuntimeSettings) => CorpGateRuntime | Promise<CorpGateRuntime>;
  startBridge: (settings: RuntimeSettings) => Promise<void>;
}

export class RuntimeCommand {
  constructor(private commands: RuntimeCommands) {}

  public run = async (input = process.argv.slice(2), defaults: RuntimeOptions = {}): Promise<void> => {
    const args = new RuntimeArguments(input, defaults);
    if (args.values.help) {
      console.log([
        'npx corp-gate <start|stop|restart|status|open|logs|doctor|probe|setup|init|restore|autostart|update|mcp-bridge> [--port N] [--data-dir PATH] [--db PATH]',
        'Getting started:',
        '  1. start [--port N] [--data-dir PATH] [--db PATH] [--via-scheduler] [--window-mode headless|minimized|normal] start CorpGate gateway and MCP server',
        '  2. init [--yes|-y] [--dry-run] [--json] [--cwd PATH] [--window-mode MODE] discover and switch existing client BASE_URLs',
        '  3. autostart [shortcut|scheduler|registry|launchagent|xdg|systemd|off] [--window-mode MODE] configure login autostart',
        'Commands:',
        '  open                                                 open the web dashboard in a browser',
        '  logs [--lines N] [--json]                            print recent corpgate.log entries (default 100)',
        '  status | stop | restart                              check status, stop, or restart the running gateway',
        '  update [--via-scheduler]                             update CorpGate package and restart the gateway',
        '  doctor                                               verify server, dashboard, and MCP readiness',
        '  probe --connection PREFIX --model MODEL --api-format anthropic|openai [--endpoint PATH] [--credential-env NAME --credential-header authorization|x-api-key --credential-prefix PREFIX]',
        '  restore [--json]                                     restore backed-up client configurations from init-manifest.json',
        '  setup [--client codex|claude|cursor]                 (read-only) print manual instructions only',
        '  mcp-bridge                                           run stdio MCP bridge',
        'Options:',
        '  --via-scheduler                                      launch via OS scheduler instead of direct background spawn (for sandboxed agents on Windows)',
      ].join('\n'));
      return;
    }
    const windowMode = WindowsLaunchModeStore.parse(args.values['window-mode']);
    if (windowMode && ['start', 'ensure-start', 'restart', 'autostart', 'init', 'update'].includes(args.command) && !(args.command === 'init' && args.values['dry-run'])) new WindowsLaunchModeStore(args.settings.dataDir).write(windowMode);
    if (args.command === 'setup') { new SetupCommand().run(args); return; }
    if (args.command === 'init') { await new InitCommand(args.settings).run(args); return; }
    if (args.command === 'restore') { await new InitCommand(args.settings).restore(args); return; }
    if (args.command === 'autostart') { await new AutostartCommand(args.settings).run(args.selection); return; }
    if (args.command === 'update') { await new UpdateCommand(args.settings).run(args); return; }
    if (args.command === 'doctor') { const result = await new RuntimeDiagnostics(args.settings).doctor(); console.log(JSON.stringify(result)); if (!result.ok) process.exitCode = 1; return; }
    if (args.command === 'probe') {
      const result = await new RuntimeProbe(args.settings).run({ connection: args.values.connection, model: args.values.model, format: args.values['api-format'], endpoint: args.values.endpoint, credentialEnv: args.values['credential-env'], credentialHeader: args.values['credential-header'], credentialPrefix: args.values['credential-prefix'] });
      console.log(JSON.stringify(result));
      if (!result.ok) process.exitCode = 1;
      return;
    }
    if (args.command === 'start' && args.values['host-settings']) { await this.serve(args.settings); return; }
    if (args.command === 'serve') { await this.serve(args.settings); return; }
    if (args.command === 'mcp-bridge' || args.command === 'mcp') { await this.commands.startBridge(args.settings); return; }
    if (args.command === 'logs') {
      const lines = args.values.lines === undefined ? 100 : Number(args.values.lines);
      if (!Number.isInteger(lines) || lines < 1) throw new Error('Invalid --lines value');
      const entries = RuntimeLogger.readTail(args.settings.logPath, lines);
      console.log(args.values.json ? JSON.stringify({ logPath: args.settings.logPath, lines: entries }) : (entries.length ? entries.join('\n') : `No log entries found at ${args.settings.logPath}`));
      return;
    }
    const viaScheduler = Boolean(args.values['via-scheduler']);
    const launcher = new RuntimeLauncher(args.settings, new HostLaunch(args.settings, viaScheduler).start, process.platform, viaScheduler);
    if (args.command === 'open') {
      await launcher.ensure();
      const adminToken = new RuntimeCredentials(args.settings).readAdminToken();
      const logger = new RuntimeLogger(args.settings.logPath);
      const outcome = await new SecretInputBrowser(process.platform, undefined, logger).openDetailed(new URL(args.settings.url + '/?token=' + adminToken));
      const launchError = outcome.status === 'unavailable' ? RuntimeLogger.redact([outcome.reason, outcome.code !== undefined ? `(code ${outcome.code})` : '', outcome.stderr].filter(Boolean).join(' ').trim()).slice(0, 512) : undefined;
      console.log(JSON.stringify({ url: args.settings.url, launch: outcome.status, ...(launchError ? { launchError } : {}) }));
      return;
    }
    if (args.command === 'restart') { await launcher.stop(); console.log(JSON.stringify(await launcher.ensure())); return; }
    if (args.command === 'start' || args.command === 'ensure-start') { console.log(JSON.stringify(await launcher.ensure(Boolean(args.values.force), Date.now() - Math.round(process.uptime() * 1000)))); return; }
    if (args.command === 'status') { console.log(JSON.stringify(await launcher.status() ?? { state: 'stopped' })); return; }
    if (args.command === 'stop') { console.log(JSON.stringify({ stopped: await launcher.stop() })); return; }
    throw new Error('Unknown CorpGate command');
  };

  private serve = async (settings: RuntimeSettings): Promise<void> => {
    const runtime = await this.commands.createRuntime(settings);
    const stop = (): void => { void runtime.close().catch(() => { process.exitCode = 1; }); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      const identity = await runtime.start();
      if (process.send) process.send({ type: 'ready' });
      else console.log(JSON.stringify(identity));
    } catch (error) {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      const code = (error as { code?: string }).code;
      if (process.send) process.send({ type: 'error', code });
      else console.error(code === 'EADDRINUSE' ? 'Port already in use' : 'CorpGate startup failed');
      process.exitCode = code === 'EADDRINUSE' ? 2 : 1;
    } finally { if (process.connected) process.disconnect(); }
  };
}
