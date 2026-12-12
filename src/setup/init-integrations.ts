import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { RuntimeSettings } from '../runtime/settings.js';
import { HostCommand } from './host-command.js';
import { InitRecoveryStore } from './init-recovery.js';
import { CodexTomlMcpPatcher, McpCommandEntry } from './toml-mcp.js';

export type IntegrationKind = 'mcp' | 'skill';
export type IntegrationClient = 'Claude Code' | 'Codex CLI' | 'Cursor' | 'OpenCode';
export type IntegrationAction = 'create' | 'update' | 'unchanged';
type McpFormat = 'mcpServers' | 'codexToml' | 'opencode';

export interface DiscoveredIntegration {
  id: string;
  kind: IntegrationKind;
  client: IntegrationClient;
  label: string;
  targetPath: string;
  displayPath: string;
  action: IntegrationAction;
  format?: McpFormat;
}

export interface AppliedIntegrationResult {
  integration: DiscoveredIntegration;
  status: 'created' | 'updated' | 'unchanged' | 'failed';
  backupPath?: string;
  error?: string;
}

export interface InitIntegrationsOptions { settings: RuntimeSettings; homeDir?: string; cwd?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }

export class InitIntegrations {
  private homeDir: string;
  private cwd: string;
  private env: NodeJS.ProcessEnv;
  private platform: NodeJS.Platform;
  private tmpCounter = 0;

  constructor(private options: InitIntegrationsOptions) {
    this.homeDir = path.resolve(options.homeDir ?? os.homedir());
    this.cwd = path.resolve(options.cwd ?? process.cwd());
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
  }

  public discover = (): DiscoveredIntegration[] => {
    const found: DiscoveredIntegration[] = [];
    const addMcp = (client: IntegrationClient, targetPath: string, format: McpFormat): void => {
      found.push({ id: `mcp-${found.length + 1}`, kind: 'mcp', client, label: `${client} MCP`, targetPath, displayPath: this.displayPath(targetPath), action: this.inspectMcpAction(targetPath, format), format });
    };
    const addSkill = (client: IntegrationClient, targetPath: string): void => {
      found.push({ id: `skill-${found.length + 1}`, kind: 'skill', client, label: `${client} Skill`, targetPath, displayPath: this.displayPath(targetPath), action: this.inspectSkillAction(targetPath) });
    };
    const claudeDir = path.join(this.homeDir, '.claude');
    const claudeJson = path.join(this.homeDir, '.claude.json');
    if (existsSync(claudeJson) || existsSync(claudeDir)) {
      addMcp('Claude Code', claudeJson, 'mcpServers');
      addSkill('Claude Code', path.join(claudeDir, 'skills', 'corp-gate'));
    }
    const codexHome = this.resolveCodexHome();
    if (codexHome) {
      addMcp('Codex CLI', path.join(codexHome, 'config.toml'), 'codexToml');
      addSkill('Codex CLI', path.join(codexHome, 'skills', 'corp-gate'));
    }
    const cursorDir = path.join(this.homeDir, '.cursor');
    if (existsSync(cursorDir)) {
      addMcp('Cursor', path.join(cursorDir, 'mcp.json'), 'mcpServers');
      addSkill('Cursor', path.join(cursorDir, 'skills', 'corp-gate'));
    }
    const homeOpenCodeDir = path.join(this.homeDir, '.config', 'opencode');
    const homeOpenCodeJson = path.join(homeOpenCodeDir, 'opencode.json');
    const cwdOpenCodeJson = path.join(this.cwd, 'opencode.json');
    if (existsSync(homeOpenCodeDir) || existsSync(cwdOpenCodeJson)) {
      const mcpTarget = existsSync(homeOpenCodeJson) ? homeOpenCodeJson : (existsSync(cwdOpenCodeJson) ? cwdOpenCodeJson : homeOpenCodeJson);
      addMcp('OpenCode', mcpTarget, 'opencode');
      addSkill('OpenCode', path.join(homeOpenCodeDir, 'skills', 'corp-gate'));
    }
    return found;
  };

  public apply = (items: DiscoveredIntegration[], recovery: InitRecoveryStore, backedUp = new Map<string, string>()): AppliedIntegrationResult[] => {
    const results: AppliedIntegrationResult[] = [];
    for (const item of items) {
      try {
        if (item.kind === 'mcp') results.push(this.applyMcp(item, recovery, backedUp));
        else results.push(this.applySkill(item, recovery, backedUp));
      } catch (error) {
        results.push({ integration: item, status: 'failed', error: (error as Error).message });
      }
    }
    return results;
  };

  public syncSkillDir = (targetDir: string): boolean => {
    const files = this.bundledSkillFiles();
    let changed = false;
    for (const file of files) {
      const dest = path.join(targetDir, file.rel);
      if (existsSync(dest) && readFileSync(dest).equals(file.data)) continue;
      mkdirSync(path.dirname(dest), { recursive: true });
      this.writeAtomic(dest, file.data);
      changed = true;
    }
    return changed;
  };

  public knownSkillDirs = (): string[] => {
    const codexHome = this.env.CODEX_HOME?.trim() ? path.resolve(this.env.CODEX_HOME.trim()) : path.join(this.homeDir, '.codex');
    const candidates = [
      path.join(this.homeDir, '.claude', 'skills', 'corp-gate'),
      path.join(codexHome, 'skills', 'corp-gate'),
      path.join(this.homeDir, '.agents', 'skills', 'corp-gate'),
      path.join(this.homeDir, '.cursor', 'skills', 'corp-gate'),
      path.join(this.homeDir, '.config', 'opencode', 'skills', 'corp-gate'),
    ];
    const seen = new Set<string>();
    return candidates.filter(dir => {
      const key = this.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };

  private resolveCodexHome = (): string | undefined => {
    const raw = this.env.CODEX_HOME?.trim();
    if (raw && existsSync(path.resolve(raw))) return path.resolve(raw);
    const fallback = path.join(this.homeDir, '.codex');
    return existsSync(fallback) ? fallback : undefined;
  };

  private mcpEntry = (): McpCommandEntry => {
    const args = ['-y', 'corp-gate', 'mcp-bridge', '--host-settings', HostCommand.settings(this.options.settings)];
    return this.platform === 'win32' ? { command: 'cmd', args: ['/d', '/s', '/c', 'npx ' + args.join(' ')] } : { command: 'npx', args };
  };

  private openCodeMcpEntry = (): { type: 'local'; command: string[]; enabled: true } => {
    const entry = this.mcpEntry();
    return { type: 'local', command: [entry.command, ...entry.args], enabled: true };
  };

  private inspectMcpAction = (filePath: string, format: McpFormat): IntegrationAction => {
    if (!existsSync(filePath)) return 'create';
    try {
      const raw = readFileSync(filePath, 'utf8');
      if (format === 'codexToml') {
        const parsed = this.asRecord(parseToml(raw));
        const current = this.asRecord(this.asRecord(parsed?.mcp_servers)?.corpgate);
        const expected = this.mcpEntry();
        return current && current.command === expected.command && this.sameStringArray(current.args, expected.args) ? 'unchanged' : 'update';
      }
      const parsed = this.asRecord(JSON.parse(raw));
      if (format === 'opencode') {
        const mcp = this.asRecord(parsed?.mcp);
        const container = this.asRecord(mcp?.servers) ?? mcp;
        const current = this.asRecord(container?.corpgate);
        const expected = this.openCodeMcpEntry();
        return current && current.type === 'local' && current.enabled === true && this.sameStringArray(current.command, expected.command) ? 'unchanged' : 'update';
      }
      const current = this.asRecord(this.asRecord(parsed?.mcpServers)?.corpgate);
      const expected = this.mcpEntry();
      return current && current.command === expected.command && this.sameStringArray(current.args, expected.args) ? 'unchanged' : 'update';
    } catch { return 'update'; }
  };

  private inspectSkillAction = (targetDir: string): IntegrationAction => {
    if (!existsSync(targetDir)) return 'create';
    const files = this.bundledSkillFiles();
    return files.every(f => existsSync(path.join(targetDir, f.rel)) && readFileSync(path.join(targetDir, f.rel)).equals(f.data)) ? 'unchanged' : 'update';
  };

  private applyMcp = (item: DiscoveredIntegration, recovery: InitRecoveryStore, backedUp: Map<string, string>): AppliedIntegrationResult => {
    const format = item.format ?? 'mcpServers';
    const currentAction = this.inspectMcpAction(item.targetPath, format);
    if (currentAction === 'unchanged') return { integration: item, status: 'unchanged' };
    const timestamp = new Date().toISOString();
    const existed = existsSync(item.targetPath);
    const backupPath = existed ? this.ensureBackup(item.targetPath, recovery, backedUp) : '';
    const content = format === 'codexToml' ? CodexTomlMcpPatcher.apply(existed ? readFileSync(item.targetPath, 'utf8') : '', this.mcpEntry()) : this.buildJsonMcp(existed ? readFileSync(item.targetPath, 'utf8') : undefined, format);
    mkdirSync(path.dirname(item.targetPath), { recursive: true });
    this.writeAtomic(item.targetPath, content);
    recovery.recordBackup({ id: item.id, client: item.client, filePath: item.targetPath, backupPath, kind: 'mcp', created: !existed, timestamp });
    return { integration: item, status: existed ? 'updated' : 'created', ...(backupPath ? { backupPath } : {}) };
  };

  private applySkill = (item: DiscoveredIntegration, recovery: InitRecoveryStore, backedUp: Map<string, string>): AppliedIntegrationResult => {
    const files = this.bundledSkillFiles();
    const timestamp = new Date().toISOString();
    let createdCount = 0;
    let updatedCount = 0;
    let firstBackup: string | undefined;
    for (const file of files) {
      const dest = path.join(item.targetPath, file.rel);
      const existed = existsSync(dest);
      if (existed && readFileSync(dest).equals(file.data)) continue;
      const backupPath = existed ? this.ensureBackup(dest, recovery, backedUp) : '';
      firstBackup ??= backupPath || undefined;
      mkdirSync(path.dirname(dest), { recursive: true });
      this.writeAtomic(dest, file.data);
      recovery.recordBackup({ id: `${item.id}:${file.rel.replaceAll('\\', '/')}`, client: item.client, filePath: dest, backupPath, kind: 'skill', created: !existed, timestamp });
      if (existed) updatedCount += 1;
      else createdCount += 1;
    }
    if (createdCount === 0 && updatedCount === 0) return { integration: item, status: 'unchanged' };
    return { integration: item, status: updatedCount > 0 ? 'updated' : 'created', ...(firstBackup ? { backupPath: firstBackup } : {}) };
  };

  private buildJsonMcp = (raw: string | undefined, format: 'mcpServers' | 'opencode'): string => {
    const root = raw === undefined ? {} : this.asRecord(JSON.parse(raw));
    if (!root) throw new Error('Expected JSON object in MCP config');
    if (format === 'opencode') {
      if (root.$schema === undefined && raw === undefined) root.$schema = 'https://opencode.ai/config.json';
      const mcp = root.mcp === undefined ? {} : this.asRecord(root.mcp);
      if (!mcp) throw new Error('Expected mcp object in opencode.json');
      root.mcp = mcp;
      if (mcp.servers !== undefined) {
        const servers = this.asRecord(mcp.servers);
        if (!servers) throw new Error('Expected mcp.servers object in opencode.json');
        servers.corpgate = this.openCodeMcpEntry();
      } else {
        mcp.corpgate = this.openCodeMcpEntry();
      }
    } else {
      const servers = root.mcpServers === undefined ? {} : this.asRecord(root.mcpServers);
      if (!servers) throw new Error('Expected mcpServers object in MCP config');
      root.mcpServers = servers;
      servers.corpgate = this.mcpEntry();
    }
    const eol = raw === undefined || raw.endsWith('\n') ? '\n' : '';
    return JSON.stringify(root, null, 2) + eol;
  };

  private bundledSkillFiles = (): Array<{ rel: string; data: Buffer }> => {
    const root = path.join(RuntimeSettings.findPackageRoot(), 'skills', 'corp-gate');
    const collected: Array<{ rel: string; data: Buffer }> = [];
    const walk = (dir: string, relBase: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(dir, entry.name);
        const rel = relBase ? path.join(relBase, entry.name) : entry.name;
        if (entry.isDirectory()) walk(full, rel);
        else if (entry.isFile()) collected.push({ rel, data: readFileSync(full) });
      }
    };
    walk(root, '');
    return collected;
  };

  private ensureBackup = (filePath: string, recovery: InitRecoveryStore, backedUp: Map<string, string>): string => {
    const key = this.platform === 'win32' ? path.resolve(filePath).toLowerCase() : path.resolve(filePath);
    const existing = backedUp.get(key);
    if (existing) return existing;
    const created = recovery.backupFile(filePath);
    backedUp.set(key, created);
    return created;
  };

  private writeAtomic = (targetPath: string, content: string | Buffer): void => {
    this.tmpCounter += 1;
    const tmp = `${targetPath}.corpgate-${process.pid}-${Date.now()}-${this.tmpCounter}.tmp`;
    writeFileSync(tmp, content);
    try { renameSync(tmp, targetPath); }
    finally { rmSync(tmp, { force: true }); }
  };

  private asRecord = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

  private sameStringArray = (value: unknown, expected: string[]): boolean =>
    Array.isArray(value) && value.length === expected.length && value.every((item, idx) => item === expected[idx]);

  private displayPath = (filePath: string): string => {
    const resolved = path.resolve(filePath);
    const prefix = this.homeDir + path.sep;
    if (resolved.startsWith(prefix)) return '~/' + resolved.slice(prefix.length).replaceAll('\\', '/');
    const rel = path.relative(this.cwd, resolved);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replaceAll('\\', '/') : resolved;
  };
}
