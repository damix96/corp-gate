import { existsSync } from 'node:fs';
import os from 'node:os';
import { createInterface, Interface as ReadlineInterface } from 'node:readline/promises';
import { RuntimeArguments } from '../runtime/arguments.js';
import { RuntimeClient } from '../runtime/client.js';
import { RuntimeCredentials } from '../runtime/credentials.js';
import { RuntimeSettings } from '../runtime/settings.js';
import { AppliedEndpointResult, InitEndpointApplier } from './init-applier.js';
import { ClientEndpointDiscovery, DiscoveredEndpoint } from './init-discovery.js';
import { AppliedIntegrationResult, DiscoveredIntegration, InitIntegrations } from './init-integrations.js';
import { InitRecoveryStore } from './init-recovery.js';
import { WindowsLaunchMode, WindowsLaunchModeStore } from './launch-mode.js';

export interface InitCommandDeps {
  homeDir?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  isTTY?: boolean;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
}

type SelectableItem =
  | { kind: 'endpoint'; endpoint: DiscoveredEndpoint }
  | { kind: 'integration'; integration: DiscoveredIntegration };

export class InitCommand {
  constructor(private settings: RuntimeSettings, private deps: InitCommandDeps = {}) {}

  public run = async (args: RuntimeArguments): Promise<void> => {
    const yes = Boolean(args.values.yes);
    const dryRun = Boolean(args.values['dry-run']);
    const json = Boolean(args.values.json);
    const explicitMode = WindowsLaunchModeStore.parse(args.values['window-mode']);
    if (explicitMode && !dryRun) new WindowsLaunchModeStore(this.settings.dataDir).write(explicitMode);
    const homeDir = this.deps.homeDir ?? os.homedir();
    const cwd = args.values.cwd ?? this.deps.cwd ?? process.cwd();
    const env = this.deps.env ?? process.env;
    const platform = this.deps.platform ?? process.platform;
    const discovery = new ClientEndpointDiscovery({ homeDir, cwd, env, corpGatePort: this.settings.port });
    const integrationManager = new InitIntegrations({ settings: this.settings, homeDir, cwd, env, platform });
    const discovered = discovery.discover();
    const integrations = integrationManager.discover();
    if (discovered.length === 0 && integrations.length === 0) {
      if (json) console.log(JSON.stringify({ dryRun, discovered: [], integrations: [], results: [] }));
      else console.log('No overridden AI client BASE_URL configurations or supported AI clients were found.\nRun npx corp-gate setup for manual setup instructions.');
      return;
    }
    if (dryRun) {
      if (json) console.log(JSON.stringify({ dryRun: true, discovered: discovered.map(item => ({ ...item, corpGateUrl: `${this.settings.url}/${item.suggestedPrefix}` })), integrations }));
      else this.printDryRun(discovered, integrations);
      return;
    }
    const selectable: SelectableItem[] = [
      ...discovered.map(endpoint => ({ kind: 'endpoint' as const, endpoint })),
      ...integrations.map(integration => ({ kind: 'integration' as const, integration })),
    ];
    let selected = selectable;
    const isTTY = this.deps.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (!yes) {
      if (!isTTY) throw new Error('Non-interactive terminal detected. Re-run with --yes to import all discovered settings or --dry-run to preview.');
      const rl = createInterface({ input: this.deps.stdin ?? process.stdin, output: this.deps.stdout ?? process.stdout });
      try {
        const picked = await this.promptSelection(selectable, rl);
        if (!picked) {
          if (json) console.log(JSON.stringify({ cancelled: true, results: [], integrations: [] }));
          else console.log('Cancelled. No files or routes were modified.');
          return;
        }
        selected = picked;
        if (platform === 'win32' && !explicitMode && selected.length > 0) {
          const mode = await this.promptWindowMode(rl);
          new WindowsLaunchModeStore(this.settings.dataDir).write(mode);
        }
      } finally { rl.close(); }
    }
    const selectedEndpoints = selected.filter((item): item is { kind: 'endpoint'; endpoint: DiscoveredEndpoint } => item.kind === 'endpoint').map(item => item.endpoint);
    const selectedIntegrations = selected.filter((item): item is { kind: 'integration'; integration: DiscoveredIntegration } => item.kind === 'integration').map(item => item.integration);
    if (selectedEndpoints.length === 0 && selectedIntegrations.length === 0) {
      if (json) console.log(JSON.stringify({ cancelled: false, results: [], integrations: [] }));
      else console.log('No items selected. Nothing was changed.');
      return;
    }
    const recovery = new InitRecoveryStore(this.settings.dataDir);
    const backedUp = new Map<string, string>();
    let results: AppliedEndpointResult[] = [];
    if (selectedEndpoints.length > 0) {
      const runtime = await new RuntimeClient(this.settings).inspect().catch(() => undefined);
      if (runtime?.identity.state !== 'ready') throw new Error('CorpGate is not running. Start it first with: npx -y corp-gate start');
      const adminToken = new RuntimeCredentials(this.settings).readAdminToken();
      const applier = new InitEndpointApplier({ settings: this.settings, recovery, adminToken, fetchImpl: this.deps.fetchImpl, platform });
      results = await applier.apply(selectedEndpoints, backedUp);
    }
    const integrationResults = selectedIntegrations.length > 0 ? integrationManager.apply(selectedIntegrations, recovery, backedUp) : [];
    if (integrationResults.some(r => r.status === 'failed')) process.exitCode = 1;
    if (json) console.log(JSON.stringify({ dryRun: false, recoveryDoc: recovery.recoveryDocPath, results, integrations: integrationResults }));
    else this.printSummary(results, integrationResults, recovery.recoveryDocPath);
  };

  public restore = async (args: RuntimeArguments): Promise<void> => {
    const json = Boolean(args.values.json);
    const recovery = new InitRecoveryStore(this.settings.dataDir);
    const report = recovery.restore();
    if (json) {
      console.log(JSON.stringify(report));
      if (report.failed.length > 0) process.exitCode = 1;
      return;
    }
    if (report.restored.length === 0 && report.skipped.length === 0 && report.failed.length === 0) {
      console.log('No CorpGate init backups found in ' + recovery.manifestPath);
      return;
    }
    for (const item of report.restored) console.log(item.deleted ? `Removed: ${item.filePath}` : `Restored: ${item.filePath} <- ${item.backupPath}`);
    for (const item of report.skipped) console.log(`Skipped: ${item.filePath || item.id} (${item.reason})`);
    for (const item of report.failed) console.error(`Failed: ${item.filePath} (${item.error})`);
    if (report.failed.length > 0) process.exitCode = 1;
  };

  private promptSelection = async (items: SelectableItem[], rl: ReadlineInterface): Promise<SelectableItem[] | null> => {
    const checked = items.map(() => true);
    while (true) {
      console.log('');
      items.forEach((item, idx) => {
        const mark = checked[idx] ? '[x]' : '[ ]';
        if (item.kind === 'endpoint') {
          const e = item.endpoint;
          console.log(`${mark} ${idx + 1}. [BASE_URL] ${e.client} (${e.sourceLabel})  ${e.currentUrl} -> ${this.settings.url}/${e.suggestedPrefix}`);
        } else {
          const i = item.integration;
          console.log(`${mark} ${idx + 1}. [${i.kind.toUpperCase()}] ${i.client} -> ${i.displayPath} (${i.action === 'unchanged' ? 'already configured' : i.action})`);
        }
      });
      const answer = (await rl.question('\nEnter numbers to toggle (e.g. 2), Enter to apply selected, q to cancel: ')).trim();
      if (answer === '') return items.filter((_, idx) => checked[idx]);
      if (answer.toLowerCase() === 'q' || answer.toLowerCase() === 'quit') return null;
      for (const token of answer.split(/[\s,]+/).filter(Boolean)) {
        const num = Number(token);
        if (Number.isInteger(num) && num >= 1 && num <= items.length) checked[num - 1] = !checked[num - 1];
      }
    }
  };

  private promptWindowMode = async (rl: ReadlineInterface): Promise<WindowsLaunchMode> => {
    console.log('\nWindows launch mode:\n  1. headless (hidden background console, default)\n  2. minimized (minimized taskbar console, EDR-safe fallback)\n  3. normal (visible console window)');
    while (true) {
      const answer = (await rl.question('Choose Windows launch mode [1]: ')).trim().toLowerCase();
      if (answer === '' || answer === '1' || answer === 'headless') return 'headless';
      if (answer === '2' || answer === 'minimized') return 'minimized';
      if (answer === '3' || answer === 'normal') return 'normal';
      console.log('Please enter 1, 2, or 3.');
    }
  };

  private printDryRun = (items: DiscoveredEndpoint[], integrations: DiscoveredIntegration[]): void => {
    console.log('Dry run (no files or routes were changed):\n');
    if (items.length > 0) {
      console.log('Endpoints (BASE_URL):');
      items.forEach((item, idx) => {
        const target = `${this.settings.url}/${item.suggestedPrefix}`;
        const mode = item.editable ? 'auto-edit' : 'manual';
        console.log(`${idx + 1}. [${mode}] ${item.client} (${item.sourceLabel})  ${item.currentUrl} -> ${target}`);
      });
    }
    if (integrations.length > 0) {
      if (items.length > 0) console.log('');
      console.log('Integrations (MCP & Skill):');
      integrations.forEach((item, idx) => console.log(`${idx + 1}. [${item.action}] ${item.label} -> ${item.displayPath}`));
    }
  };

  private printSummary = (results: AppliedEndpointResult[], integrationResults: AppliedIntegrationResult[], recoveryDocPath: string): void => {
    console.log('');
    for (const r of results) {
      if (r.status === 'applied') console.log(`Applied: ${r.endpoint.client} (${r.endpoint.sourceLabel}) -> ${r.corpGateUrl}`);
      else console.log(`Manual:  ${r.endpoint.client} (${r.endpoint.sourceLabel}) -> ${r.manualInstruction}${r.error ? ' (' + r.error + ')' : ''}`);
    }
    for (const r of integrationResults) {
      const detail = r.error ? ` (${r.error})` : '';
      console.log(`${r.status === 'failed' ? 'Failed' : r.status.charAt(0).toUpperCase() + r.status.slice(1)}: ${r.integration.label} -> ${r.integration.displayPath}${detail}`);
    }
    if (existsSync(recoveryDocPath)) {
      console.log('\nRecovery guide: ' + recoveryDocPath);
      console.log('Rollback command: npx -y corp-gate restore');
    }
    console.log('\nIf CorpGate stops or after a reboot (without autostart), run: npx -y corp-gate@latest start');
  };
}
