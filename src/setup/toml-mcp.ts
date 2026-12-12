import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';

export interface McpCommandEntry { command: string; args: string[] }

export class CodexTomlMcpPatcher {
  public static apply = (raw: string, entry: McpCommandEntry): string => {
    const block = stringifyToml({ mcp_servers: { corpgate: entry } });
    const updated = raw.trim() === '' ? block : CodexTomlMcpPatcher.upsert(raw, entry, block);
    const verified = parseToml(updated) as Record<string, unknown>;
    const servers = CodexTomlMcpPatcher.asRecord(verified?.mcp_servers);
    const got = CodexTomlMcpPatcher.asRecord(servers?.corpgate);
    const args = got?.args;
    if (!got || got.command !== entry.command || !Array.isArray(args) || args.length !== entry.args.length || args.some((v, i) => v !== entry.args[i])) {
      throw new Error('Codex TOML MCP verification failed');
    }
    return updated;
  };

  private static upsert = (raw: string, entry: McpCommandEntry, block: string): string => {
    parseToml(raw);
    const lines = raw.match(/[^\r\n]*(?:\r\n|\n|\r)?/g) ?? [];
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    let section = '';
    let foundSection = false;
    let replacedCommand = false;
    let replacedArgs = false;
    let arrayDepth = 0;
    const out: string[] = [];
    const flushMissing = (): void => {
      if (out.length > 0 && !/[\r\n]$/.test(out[out.length - 1])) out[out.length - 1] += eol;
      if (!replacedCommand) out.push(`command = ${JSON.stringify(entry.command)}${eol}`);
      if (!replacedArgs) out.push(`args = [ ${entry.args.map(item => JSON.stringify(item)).join(', ')} ]${eol}`);
    };
    for (const seg of lines) {
      if (!seg) continue;
      const code = CodexTomlMcpPatcher.stripComment(seg.replace(/[\r\n]+$/, ''));
      const trimmed = code.trim();
      if (arrayDepth > 0) { arrayDepth = Math.max(0, arrayDepth + CodexTomlMcpPatcher.bracketDelta(code)); continue; }
      if (/^\[{1,2}[^\]]+\]{1,2}$/.test(trimmed)) {
        if (section === 'mcp_servers.corpgate') flushMissing();
        section = trimmed.replace(/^\[+|\]+$/g, '').trim().replace(/["'\s]/g, '');
        if (section === 'mcp_servers.corpgate') foundSection = true;
        out.push(seg);
        continue;
      }
      if (section === 'mcp_servers.corpgate' && /^command\s*=/.test(trimmed)) { replacedCommand = true; out.push(`command = ${JSON.stringify(entry.command)}${eol}`); continue; }
      if (section === 'mcp_servers.corpgate' && /^args\s*=/.test(trimmed)) {
        replacedArgs = true;
        out.push(`args = [ ${entry.args.map(item => JSON.stringify(item)).join(', ')} ]${eol}`);
        arrayDepth = Math.max(0, CodexTomlMcpPatcher.bracketDelta(trimmed.slice(trimmed.indexOf('=') + 1)));
        continue;
      }
      if (section === 'mcp_servers' && /^corpgate\s*=/.test(trimmed)) { arrayDepth = Math.max(0, CodexTomlMcpPatcher.bracketDelta(trimmed.slice(trimmed.indexOf('=') + 1))); continue; }
      out.push(seg);
    }
    if (section === 'mcp_servers.corpgate') flushMissing();
    if (foundSection) return out.join('');
    const sep = raw.endsWith('\n\n') || raw.endsWith('\r\n\r\n') ? '' : (raw.endsWith('\n') || raw.endsWith('\r') ? eol : eol + eol);
    return raw + sep + block.replace(/\n/g, eol);
  };

  private static stripComment = (line: string): string => {
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (quote === '"') { if (ch === '\\') { i += 1; continue; } if (ch === '"') quote = null; continue; }
      if (quote === "'") { if (ch === "'") quote = null; continue; }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '#') return line.slice(0, i);
    }
    return line;
  };

  private static bracketDelta = (text: string): number => {
    let delta = 0;
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (quote === '"') { if (ch === '\\') { i += 1; continue; } if (ch === '"') quote = null; continue; }
      if (quote === "'") { if (ch === "'") quote = null; continue; }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '[') delta += 1;
      else if (ch === ']') delta -= 1;
    }
    return delta;
  };

  private static asRecord = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
