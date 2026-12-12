import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { CorpGateProxyServer } from '../../src/proxy/server.js';
import { RuntimeApplication } from '../../src/runtime/application.js';
import { RuntimeArguments } from '../../src/runtime/arguments.js';
import { RuntimeSettings } from '../../src/runtime/settings.js';
import { InitEndpointApplier } from '../../src/setup/init-applier.js';
import { InitCommand } from '../../src/setup/init-command.js';
import { ClientEndpointDiscovery } from '../../src/setup/init-discovery.js';
import { InitRecoveryStore } from '../../src/setup/init-recovery.js';
import { VaultDatabase } from '../../src/vault/sqlite-db.js';
import { VaultStore } from '../../src/vault/store.js';

class InitTests {
  private secretMarker = 'sk-ant-do-not-leak-9876543210';

  public run = async (): Promise<void> => {
    await this.testEndpointsAndRestore();
    await this.testIntegrationsAndCombinedRestore();
    console.log('PASS init: discovery, secret isolation, route registration, JSON/TOML updates, env manual fallback, MCP+Skill integrations, idempotency, RECOVERY.md, and byte-for-byte restore');
  };

  private captureJson = async (fn: () => Promise<void>): Promise<any> => {
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (msg?: unknown) => { logs.push(String(msg ?? '')); };
    try { await fn(); }
    finally { console.log = origLog; }
    return JSON.parse(logs[0]);
  };

  private testEndpointsAndRestore = async (): Promise<void> => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'corpgate-init-'));
    const homeDir = path.join(root, 'home');
    const cwd = path.join(root, 'project');
    const dataDir = path.join(root, 'data');
    mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    mkdirSync(path.join(homeDir, '.config', 'opencode'), { recursive: true });
    mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
    mkdirSync(path.join(cwd, '.claude'), { recursive: true });

    const claudeHomePath = path.join(homeDir, '.claude', 'settings.json');
    const claudeLocalPath = path.join(cwd, '.claude', 'settings.local.json');
    const openCodePath = path.join(homeDir, '.config', 'opencode', 'opencode.json');
    const codexPath = path.join(homeDir, '.codex', 'config.toml');

    const claudeHomeOrig = JSON.stringify({ model: 'claude-sonnet', env: { ANTHROPIC_BASE_URL: 'https://litellm.corp.internal/anthropic', ANTHROPIC_AUTH_TOKEN: this.secretMarker } }, null, 2) + '\n';
    const claudeLocalOrig = JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8767/claude-corp' } }, null, 2) + '\n';
    const openCodeOrig = JSON.stringify({ provider: { litellm: { options: { baseURL: 'https://litellm.corp.internal/v1', apiKey: this.secretMarker } }, already: { options: { baseUrl: 'http://localhost:8767/opencode-already' } } } }, null, 2) + '\n';
    const codexOrig = [
      '# Codex user config comment',
      'model = "gpt-5.4"',
      'openai_base_url = "https://codex-gw.corp.internal/v1" # keep inline comment',
      '',
      '[model_providers.corp]',
      'name = "Corp Gateway"',
      `env_key = "${this.secretMarker}"`,
      'base_url = "https://provider.corp.internal/openai"',
      '',
    ].join('\n');

    writeFileSync(claudeHomePath, claudeHomeOrig);
    writeFileSync(claudeLocalPath, claudeLocalOrig);
    writeFileSync(openCodePath, openCodeOrig);
    writeFileSync(codexPath, codexOrig);

    const env: NodeJS.ProcessEnv = { OPENAI_BASE_URL: 'https://env-gw.corp.internal/v1', ANTHROPIC_BASE_URL: 'http://127.0.0.1:8767/anthropic', OPENAI_API_KEY: this.secretMarker };
    const db = new VaultDatabase(':memory:');
    const server = new CorpGateProxyServer(new VaultStore(db), { port: 0, host: '127.0.0.1' });
    try {
      const port = Number(new URL(await server.listen()).port);
      const settings = new RuntimeSettings({ dataDir, databasePath: ':memory:', port });
      const discovered = new ClientEndpointDiscovery({ homeDir, cwd, env, corpGatePort: 8767 }).discover();

      assert.equal(discovered.length, 5);
      assert.equal(JSON.stringify(discovered).includes(this.secretMarker), false);
      assert.equal(discovered.some(d => d.currentUrl.includes('127.0.0.1:8767') || d.currentUrl.includes('localhost:8767')), false);
      assert.equal(new Set(discovered.map(d => d.suggestedPrefix)).size, discovered.length);
      assert.ok(discovered.find(d => d.filePath === claudeHomePath && d.suggestedPrefix === 'claude-corp'));
      assert.ok(discovered.find(d => d.filePath === openCodePath && d.suggestedPrefix === 'opencode-litellm'));
      assert.ok(discovered.find(d => d.filePath === codexPath && d.fieldPath[0] === 'openai_base_url' && d.suggestedPrefix === 'codex-corp'));
      assert.ok(discovered.find(d => d.filePath === codexPath && d.fieldPath[0] === 'model_providers' && d.suggestedPrefix === 'codex-corp-2'));
      assert.ok(discovered.find(d => d.sourceKind === 'env' && d.envKey === 'OPENAI_BASE_URL' && d.editable === false));

      const drySettings = new RuntimeSettings({ dataDir, databasePath: ':memory:', port: 8767 });
      const args = new RuntimeArguments(['init', '--yes', '--dry-run', '--json', '--cwd', cwd, '--port', '8767', '--data-dir', dataDir, '--db', ':memory:']);
      const dryOutput = await this.captureJson(() => new InitCommand(drySettings, { homeDir, cwd, env }).run(args));
      assert.equal(dryOutput.dryRun, true);
      assert.equal(dryOutput.discovered.length, 5);
      assert.ok(dryOutput.integrations.length >= 6);
      assert.equal(existsSync(path.join(dataDir, 'RECOVERY.md')), false);

      const adminToken = server.getAdminToken();
      await server.getApp().inject({ method: 'POST', url: '/api/routes', headers: { authorization: 'Bearer ' + adminToken, 'content-type': 'application/json' }, payload: { name: 'Existing Claude', prefix: 'claude-corp', upstreamUrl: 'https://other.corp.internal', proxyMode: 'direct' } });

      const recovery = new InitRecoveryStore(dataDir);
      const applier = new InitEndpointApplier({ settings, recovery, adminToken, platform: 'linux' });
      const results = await applier.apply(discovered);
      assert.equal(results.length, 5);

      const claudeResult = results.find(r => r.endpoint.filePath === claudeHomePath)!;
      assert.equal(claudeResult.status, 'applied');
      assert.equal(claudeResult.prefix, 'claude-corp-2');
      const claudeUpdated = JSON.parse(readFileSync(claudeHomePath, 'utf8'));
      assert.equal(claudeUpdated.env.ANTHROPIC_BASE_URL, claudeResult.corpGateUrl);
      assert.equal(claudeUpdated.env.ANTHROPIC_AUTH_TOKEN, this.secretMarker);
      assert.equal(readFileSync(claudeLocalPath, 'utf8'), claudeLocalOrig);

      const openCodeResult = results.find(r => r.endpoint.filePath === openCodePath)!;
      const openCodeUpdated = JSON.parse(readFileSync(openCodePath, 'utf8'));
      assert.equal(openCodeUpdated.provider.litellm.options.baseURL, openCodeResult.corpGateUrl);
      assert.equal(openCodeUpdated.provider.litellm.options.apiKey, this.secretMarker);

      const codexText = readFileSync(codexPath, 'utf8');
      assert.ok(codexText.includes('# Codex user config comment') && codexText.includes('# keep inline comment'));
      const codexParsed = parseToml(codexText) as Record<string, any>;
      assert.equal(codexParsed.openai_base_url, `http://127.0.0.1:${port}/codex-corp`);
      assert.equal(codexParsed.model_providers.corp.base_url, `http://127.0.0.1:${port}/codex-corp-2`);

      const envResult = results.find(r => r.endpoint.sourceKind === 'env')!;
      assert.equal(envResult.status, 'manual');
      assert.equal(envResult.manualInstruction, `export OPENAI_BASE_URL="http://127.0.0.1:${port}/env-openai"`);

      const winEnvResult = await new InitEndpointApplier({ settings, recovery, adminToken, platform: 'win32' }).apply([discovered.find(d => d.sourceKind === 'env')!]);
      assert.equal(winEnvResult[0].manualInstruction, `$env:OPENAI_BASE_URL="http://127.0.0.1:${port}/env-openai"`);

      const routes = (await server.getApp().inject({ url: '/api/routes', headers: { authorization: 'Bearer ' + adminToken } })).json() as Array<{ prefix: string; upstreamUrl: string; proxyMode: string }>;
      for (const r of results) {
        const route = routes.find(item => item.prefix === r.prefix);
        assert.ok(route && route.proxyMode === 'direct' && route.upstreamUrl === r.endpoint.currentUrl.replace(/\/+$/, ''));
      }

      const recoveryText = readFileSync(recovery.recoveryDocPath, 'utf8');
      assert.equal(recoveryText.includes(this.secretMarker), false);
      assert.ok(recoveryText.includes('npx -y corp-gate restore') && recoveryText.includes('https://litellm.corp.internal/anthropic'));

      const readOnlyDir = path.join(root, 'readonly-dir');
      mkdirSync(readOnlyDir, { recursive: true });
      const readOnlyPath = path.join(readOnlyDir, 'readonly-settings.json');
      writeFileSync(readOnlyPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://ro.corp.internal/anthropic' } }));
      chmodSync(readOnlyPath, 0o444);
      if (process.platform !== 'win32') chmodSync(readOnlyDir, 0o555);
      const roOutcome = await applier.apply([{ id: 'ro-1', client: 'Claude ReadOnly', sourceKind: 'json', editable: true, apiFormat: 'anthropic', sourceLabel: readOnlyPath, filePath: readOnlyPath, fieldPath: ['env', 'ANTHROPIC_BASE_URL'], currentUrl: 'https://ro.corp.internal/anthropic', suggestedPrefix: 'claude-ro' }]);
      if (process.platform !== 'win32') chmodSync(readOnlyDir, 0o755);
      chmodSync(readOnlyPath, 0o600);
      assert.equal(roOutcome[0].status, 'manual');

      const restoreReport = recovery.restore();
      assert.equal(restoreReport.failed.length, 0);
      assert.equal(restoreReport.restored.length, 3);
      assert.equal(readFileSync(claudeHomePath, 'utf8'), claudeHomeOrig);
      assert.equal(readFileSync(openCodePath, 'utf8'), openCodeOrig);
      assert.equal(readFileSync(codexPath, 'utf8'), codexOrig);
    } finally {
      await server.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  };

  private testIntegrationsAndCombinedRestore = async (): Promise<void> => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'corpgate-init-int-'));
    const homeDir = path.join(root, 'home');
    const cwd = path.join(root, 'project');
    const dataDir = path.join(root, 'data');
    const codexHome = path.join(root, 'codex-custom');
    mkdirSync(path.join(homeDir, '.claude', 'skills', 'corp-gate'), { recursive: true });
    mkdirSync(path.join(homeDir, '.cursor'), { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const claudeJson = path.join(homeDir, '.claude.json');
    const claudeJsonOrig = JSON.stringify({ projects: { '/repo': true } }, null, 2) + '\n';
    const claudeSkillOrig = 'custom user skill\n';
    const codexToml = path.join(codexHome, 'config.toml');
    const codexTomlOrig = '# keep codex comment\nmodel = "gpt-5.4"\n[mcp_servers.other]\ncommand = "other"\n';
    const openCodeJson = path.join(cwd, 'opencode.json');
    const openCodeOrig = JSON.stringify({ $schema: 'https://opencode.ai/config.json', provider: { corp: { options: { baseURL: 'http://127.0.0.1:8767/oc' } } } }, null, 2) + '\n';

    writeFileSync(claudeJson, claudeJsonOrig);
    writeFileSync(path.join(homeDir, '.claude', 'skills', 'corp-gate', 'SKILL.md'), claudeSkillOrig);
    writeFileSync(codexToml, codexTomlOrig);
    writeFileSync(openCodeJson, openCodeOrig);

    const env: NodeJS.ProcessEnv = { CODEX_HOME: codexHome };
    const settings = new RuntimeSettings({ dataDir, databasePath: ':memory:', port: 8767 });
    const cmd = new InitCommand(settings, { homeDir, cwd, env, platform: 'linux', isTTY: false });
    try {
      const dry = await this.captureJson(() => cmd.run(new RuntimeArguments(['init', '--dry-run', '--json', '--cwd', cwd, '--data-dir', dataDir, '--db', ':memory:'])));
      assert.equal(dry.dryRun, true);
      assert.equal(dry.discovered.length, 0);
      assert.equal(dry.integrations.length, 8);
      assert.equal(existsSync(path.join(homeDir, '.cursor', 'mcp.json')), false);

      const applyOut = await this.captureJson(() => cmd.run(new RuntimeArguments(['init', '--yes', '--json', '--cwd', cwd, '--data-dir', dataDir, '--db', ':memory:'])));
      assert.equal(applyOut.dryRun, false);
      assert.equal(applyOut.results.length, 0);
      assert.equal(applyOut.integrations.length, 8);
      assert.equal(applyOut.integrations.every((r: any) => r.status === 'created' || r.status === 'updated'), true);

      const claudeParsed = JSON.parse(readFileSync(claudeJson, 'utf8'));
      assert.equal(claudeParsed.projects['/repo'], true);
      assert.equal(claudeParsed.mcpServers.corpgate.command, 'npx');
      assert.equal(claudeParsed.mcpServers.corpgate.args[1], 'corp-gate');
      const cursorParsed = JSON.parse(readFileSync(path.join(homeDir, '.cursor', 'mcp.json'), 'utf8'));
      assert.equal(cursorParsed.mcpServers.corpgate.command, 'npx');
      const codexText = readFileSync(codexToml, 'utf8');
      assert.ok(codexText.includes('# keep codex comment'));
      const codexParsed = parseToml(codexText) as Record<string, any>;
      assert.equal(codexParsed.mcp_servers.other.command, 'other');
      assert.equal(codexParsed.mcp_servers.corpgate.command, 'npx');
      const openCodeParsed = JSON.parse(readFileSync(openCodeJson, 'utf8'));
      assert.equal(openCodeParsed.provider.corp.options.baseURL, 'http://127.0.0.1:8767/oc');
      assert.equal(openCodeParsed.mcp.corpgate.type, 'local');
      assert.equal(openCodeParsed.mcp.corpgate.enabled, true);
      assert.ok(existsSync(path.join(codexHome, 'skills', 'corp-gate', 'SKILL.md')));
      assert.ok(existsSync(path.join(codexHome, 'skills', 'corp-gate', 'references', 'setup-and-recovery.md')));
      assert.ok(existsSync(path.join(homeDir, '.cursor', 'skills', 'corp-gate', 'SKILL.md')));
      assert.ok(existsSync(path.join(homeDir, '.config', 'opencode', 'skills', 'corp-gate', 'SKILL.md')));

      const secondOut = await this.captureJson(() => cmd.run(new RuntimeArguments(['init', '--yes', '--json', '--cwd', cwd, '--data-dir', dataDir, '--db', ':memory:'])));
      assert.equal(secondOut.integrations.every((r: any) => r.status === 'unchanged'), true);

      const restoreOut = await this.captureJson(() => cmd.restore(new RuntimeArguments(['restore', '--json', '--data-dir', dataDir, '--db', ':memory:'])));
      assert.equal(restoreOut.failed.length, 0);
      assert.equal(readFileSync(claudeJson, 'utf8'), claudeJsonOrig);
      assert.equal(readFileSync(path.join(homeDir, '.claude', 'skills', 'corp-gate', 'SKILL.md'), 'utf8'), claudeSkillOrig);
      assert.equal(existsSync(path.join(homeDir, '.claude', 'skills', 'corp-gate', 'references')), false);
      assert.equal(readFileSync(codexToml, 'utf8'), codexTomlOrig);
      assert.equal(readFileSync(openCodeJson, 'utf8'), openCodeOrig);
      assert.equal(existsSync(path.join(homeDir, '.cursor', 'mcp.json')), false);
      assert.equal(existsSync(path.join(homeDir, '.cursor')), true);
      assert.equal(existsSync(path.join(homeDir, '.cursor', 'skills', 'corp-gate')), false);
      assert.equal(existsSync(path.join(codexHome, 'skills', 'corp-gate')), false);
      assert.equal(existsSync(path.join(homeDir, '.config', 'opencode', 'skills', 'corp-gate')), false);
    } finally { rmSync(root, { recursive: true, force: true }); }

    await this.testCombinedEndpointAndMultilineTomlMcp();
  };

  private testCombinedEndpointAndMultilineTomlMcp = async (): Promise<void> => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'corpgate-init-combo-'));
    const homeDir = path.join(root, 'home');
    const cwd = path.join(root, 'project');
    const dataDir = path.join(root, 'data');
    mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const codexPath = path.join(homeDir, '.codex', 'config.toml');
    const codexOrig = [
      '# header comment',
      'openai_base_url = "https://codex-gw.corp.internal/v1"',
      '',
      '[mcp_servers.corpgate]',
      'command = "old-npx"',
      'args = [',
      '  "-y",',
      '  "corp-gate@old",',
      ']',
      'startup_timeout_sec = 45',
      '',
    ].join('\n');
    writeFileSync(codexPath, codexOrig);

    const socket = createServer();
    await new Promise<void>(resolve => socket.listen(0, '127.0.0.1', resolve));
    const port = (socket.address() as { port: number }).port;
    await new Promise<void>(resolve => socket.close(() => resolve()));
    const settings = new RuntimeSettings({ dataDir, port });
    const runtime = RuntimeApplication.create(settings);
    try {
      await runtime.start();
      const cmd = new InitCommand(settings, { homeDir, cwd, env: {}, platform: 'win32', isTTY: false });
      const out = await this.captureJson(() => cmd.run(new RuntimeArguments(['init', '--yes', '--json', '--cwd', cwd, '--port', String(port), '--data-dir', dataDir])));
      assert.equal(out.results.length, 1);
      assert.equal(out.results[0].status, 'applied');
      assert.equal(out.integrations.length, 2);
      const codexText = readFileSync(codexPath, 'utf8');
      assert.ok(codexText.includes('# header comment'));
      const parsed = parseToml(codexText) as Record<string, any>;
      assert.equal(parsed.openai_base_url, `http://127.0.0.1:${port}/codex-corp`);
      assert.equal(parsed.mcp_servers.corpgate.command, 'cmd');
      assert.equal(parsed.mcp_servers.corpgate.startup_timeout_sec, 45);
      assert.ok(parsed.mcp_servers.corpgate.args[3].startsWith('npx -y corp-gate mcp-bridge'));

      const restored = await this.captureJson(() => cmd.restore(new RuntimeArguments(['restore', '--json', '--port', String(port), '--data-dir', dataDir])));
      assert.equal(restored.failed.length, 0);
      assert.equal(readFileSync(codexPath, 'utf8'), codexOrig);
      assert.equal(existsSync(path.join(homeDir, '.codex', 'skills', 'corp-gate')), false);
    } finally {
      await runtime.close();
      rmSync(root, { recursive: true, force: true });
    }
  };
}

await new InitTests().run();
