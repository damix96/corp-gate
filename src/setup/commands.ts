import { spawnSync } from 'node:child_process';
import path from 'node:path';

export interface CommandResult { ok: boolean; output: string; status: number | null }
export type CommandRunner = (file: string, args: string[]) => CommandResult;

export class SystemCommands {
  public static env = (env: NodeJS.ProcessEnv, name: string): string | undefined => Object.entries(env).find(([key, value]) => key.toLowerCase() === name.toLowerCase() && Boolean(value))?.[1];
  public static system32 = (binary: string, env: NodeJS.ProcessEnv = process.env): string => path.win32.join(env.SystemRoot || env.SYSTEMROOT || this.env(env, 'SystemRoot') || 'C:\\Windows', 'System32', binary);
  public static quote = (value: string): string => value.includes(' ') ? '"' + value + '"' : value;
  public static run: CommandRunner = (file, args) => {
    const result = spawnSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 1048576, shell: false });
    return { ok: !result.error && result.status === 0, output: String(result.stdout || ''), status: result.status };
  };
  public static require = (run: CommandRunner, file: string, args: string[], message: string): string => {
    const result = run(file, args);
    if (!result.ok) throw new Error(message);
    return result.output;
  };
}
