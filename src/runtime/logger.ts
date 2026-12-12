import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR';

export class RuntimeLogger {
  public readonly logPath: string;

  constructor(dataDirOrPath: string, private maxBytes = 2 * 1024 * 1024) {
    this.logPath = dataDirOrPath.endsWith('.log') ? dataDirOrPath : path.join(dataDirOrPath, 'corpgate.log');
  }

  public info = (component: string, message: string, meta?: Record<string, unknown>): void => this.log('INFO', component, message, meta);
  public warn = (component: string, message: string, meta?: Record<string, unknown>): void => this.log('WARN', component, message, meta);
  public error = (component: string, message: string, meta?: Record<string, unknown>): void => this.log('ERROR', component, message, meta);

  public log = (level: LogLevel, component: string, message: string, meta?: Record<string, unknown>): void => {
    try {
      mkdirSync(path.dirname(this.logPath), { recursive: true });
      this.rotateIfNeeded();
      const cleanComponent = RuntimeLogger.sanitize(component);
      const cleanMessage = RuntimeLogger.sanitize(message);
      const suffix = meta && Object.keys(meta).length ? ' ' + RuntimeLogger.sanitize(RuntimeLogger.serialize(meta)) : '';
      const line = `[${new Date().toISOString()}] [${level}] [${cleanComponent}] ${cleanMessage}${suffix}\n`;
      appendFileSync(this.logPath, line, 'utf8');
    } catch {}
  };

  private rotateIfNeeded = (): void => {
    if (!existsSync(this.logPath)) return;
    const size = statSync(this.logPath).size;
    if (size < this.maxBytes) return;
    const backup = this.logPath + '.1';
    try {
      rmSync(backup, { force: true });
      renameSync(this.logPath, backup);
    } catch {
      try { writeFileSync(this.logPath, '', 'utf8'); } catch {}
    }
  };

  public static redact = (value: string): string => value.replace(/token=[a-f0-9]{64}/gi, 'token=[REDACTED]').replace(/ticket=[A-Za-z0-9_-]{16,}/g, 'ticket=[REDACTED]');

  private static sanitize = (value: string): string => RuntimeLogger.redact(value).replace(/[\r\n]+/g, ' ').trim();

  private static serialize = (meta: Record<string, unknown>): string => {
    try { return JSON.stringify(meta); }
    catch { return '{}'; }
  };

  public static readTail = (logPath: string, lines = 100): string[] => {
    if (lines <= 0 || !existsSync(logPath)) return [];
    try {
      const content = readFileSync(logPath, 'utf8');
      if (!content) return [];
      const all = content.split(/\r?\n/).filter(line => line.length > 0);
      return all.slice(-lines);
    } catch { return []; }
  };
}
