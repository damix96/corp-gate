import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export type WindowsLaunchMode = 'headless' | 'minimized' | 'normal';

const MODES: readonly WindowsLaunchMode[] = ['headless', 'minimized', 'normal'];

export class WindowsLaunchModeStore {
  public static readonly modes = MODES;
  private filePath: string;

  constructor(private dataDir: string) {
    this.filePath = path.join(dataDir, 'launch-mode.json');
  }

  public static isMode = (value: unknown): value is WindowsLaunchMode => typeof value === 'string' && MODES.includes(value as WindowsLaunchMode);

  public static parse = (value: string | undefined): WindowsLaunchMode | undefined => {
    if (value === undefined) return undefined;
    if (WindowsLaunchModeStore.isMode(value)) return value;
    throw new Error(`Invalid --window-mode "${value}". Expected one of: ${MODES.join(', ')}.`);
  };

  public read = (): WindowsLaunchMode => {
    if (!existsSync(this.filePath)) return 'headless';
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as { mode?: unknown };
      return WindowsLaunchModeStore.isMode(parsed?.mode) ? parsed.mode : 'headless';
    } catch { return 'headless'; }
  };

  public write = (mode: WindowsLaunchMode): void => {
    if (!WindowsLaunchModeStore.isMode(mode)) throw new Error(`Invalid Windows launch mode "${String(mode)}". Expected one of: ${MODES.join(', ')}.`);
    mkdirSync(this.dataDir, { recursive: true });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify({ mode }) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    try { renameSync(temporary, this.filePath); }
    finally { rmSync(temporary, { force: true }); }
  };
}
