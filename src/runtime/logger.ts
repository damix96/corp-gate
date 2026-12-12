import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR';

export class RuntimeLogger {
  public readonly logPath: string;
  private dirReady = false;
  private currentBytes?: number;

  constructor(dataDirOrPath: string, private maxBytes = 2 * 1024 * 1024) {
    this.logPath = dataDirOrPath.endsWith('.log') ? dataDirOrPath : path.join(dataDirOrPath, 'corpgate.log');
  }

  public info = (component: string, message: string, meta?: Record<string, unknown>): void => this.log('INFO', component, message, meta);
  public warn = (component: string, message: string, meta?: Record<string, unknown>): void => this.log('WARN', component, message, meta);
  public error = (component: string, message: string, meta?: Record<string, unknown>): void => this.log('ERROR', component, message, meta);

  public log = (level: LogLevel, component: string, message: string, meta?: Record<string, unknown>): void => {
    try {
      if (!this.dirReady) { mkdirSync(path.dirname(this.logPath), { recursive: true }); this.dirReady = true; }
      if (this.currentBytes === undefined) {
        try { this.currentBytes = statSync(this.logPath).size; } catch { this.currentBytes = 0; }
      }
      this.rotateIfNeeded();
      const cleanComponent = RuntimeLogger.sanitize(component);
      const cleanMessage = RuntimeLogger.sanitize(message);
      const suffix = meta && Object.keys(meta).length ? ' ' + RuntimeLogger.sanitize(RuntimeLogger.serialize(meta)) : '';
      const line = `[${new Date().toISOString()}] [${level}] [${cleanComponent}] ${cleanMessage}${suffix}\n`;
      try {
        appendFileSync(this.logPath, line, 'utf8');
      } catch (err: any) {
        if (err?.code !== 'ENOENT') throw err;
        mkdirSync(path.dirname(this.logPath), { recursive: true });
        this.dirReady = true;
        this.currentBytes = 0;
        appendFileSync(this.logPath, line, 'utf8');
      }
      this.currentBytes += Buffer.byteLength(line, 'utf8');
    } catch {}
  };

  private rotateIfNeeded = (): void => {
    if ((this.currentBytes ?? 0) < this.maxBytes) return;
    const backup = this.logPath + '.1';
    try {
      rmSync(backup, { force: true });
      renameSync(this.logPath, backup);
    } catch {
      try { writeFileSync(this.logPath, '', 'utf8'); } catch {}
    }
    this.currentBytes = 0;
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
