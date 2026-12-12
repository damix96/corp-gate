import { execFile, ExecFileException } from 'node:child_process';
import path from 'node:path';
import { RuntimeLogger } from '../runtime/logger.js';

export type BrowserLaunchResult = 'attempted' | 'unavailable';
export interface BrowserCommand { file: string; args: string[]; env: NodeJS.ProcessEnv; windowsVerbatimArguments?: boolean }
export interface BrowserExecutionResult { ok: boolean; reason?: string; code?: string | number; stderr?: string }
export type BrowserCommandRunner = (command: BrowserCommand) => Promise<boolean | BrowserExecutionResult>;
export type BrowserLaunchOutcome = { status: BrowserLaunchResult; reason?: string; code?: string | number; stderr?: string; platform: NodeJS.Platform };

export class SecretInputBrowser {
  constructor(private platform = process.platform, private run: BrowserCommandRunner = SecretInputBrowser.execute, private logger?: RuntimeLogger) {}

  public open = async (address: URL): Promise<BrowserLaunchResult> => (await this.openDetailed(address)).status;

  public openDetailed = async (address: URL): Promise<BrowserLaunchOutcome> => {
    if (!this.isAllowedUrl(address)) return this.fail(address, { status: 'unavailable', reason: 'Disallowed browser launch URL', platform: this.platform });
    const command = this.command(address);
    if (!command) {
      const reason = this.platform === 'linux' ? 'No graphical display session (DISPLAY or WAYLAND_DISPLAY is not set)' : `Unsupported platform: ${this.platform}`;
      return this.fail(address, { status: 'unavailable', reason, platform: this.platform });
    }
    try {
      const result = await this.run(command);
      if (result === true) return { status: 'attempted', platform: this.platform };
      if (result === false) return this.fail(address, { status: 'unavailable', reason: 'Browser launch failed', platform: this.platform });
      if (result.ok) return { status: 'attempted', platform: this.platform };
      return this.fail(address, {
        status: 'unavailable',
        reason: RuntimeLogger.redact(result.reason || 'Browser launch failed'),
        ...(result.code !== undefined ? { code: result.code } : {}),
        ...(result.stderr ? { stderr: RuntimeLogger.redact(result.stderr) } : {}),
        platform: this.platform,
      });
    } catch (error) {
      const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
      const reason = RuntimeLogger.redact(err?.killed || err?.signal === 'SIGTERM' ? 'Browser launch timed out' : (err?.message || 'Browser launch failed'));
      return this.fail(address, { status: 'unavailable', reason, ...(err?.code !== undefined ? { code: err.code } : {}), platform: this.platform });
    }
  };

  public command = (address: URL): BrowserCommand | undefined => {
    if (!this.isAllowedUrl(address)) return;
    const env: NodeJS.ProcessEnv = { ...process.env, CORPGATE_INPUT_URL: address.href };
    if (this.platform === 'win32') {
      const query = [...address.searchParams.entries()].map(([key, value]) => key + '=' + value).join('&');
      const target = address.origin + address.pathname + (query ? '?' + query : '') + address.hash;
      const comspec = process.env.ComSpec || process.env.COMSPEC || path.win32.join(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows', 'System32', 'cmd.exe');
      return { file: comspec, args: ['/d', '/s', '/c', 'start "" "' + target.replace(/&/g, '^&') + '"'], env, windowsVerbatimArguments: true };
    }
    if (this.platform === 'darwin') return { file: '/usr/bin/open', args: [address.href], env };
    if (this.platform === 'linux' && (env.DISPLAY || env.WAYLAND_DISPLAY)) return { file: '/usr/bin/xdg-open', args: [address.href], env };
    return undefined;
  };

  private isAllowedUrl = (address: URL): boolean => {
    if (address.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname) || address.username || address.password) return false;
    const isDashboard = ['/', '/dashboard', '/vault', '/rules'].includes(address.pathname);
    const validHash = ['', '#overview', '#vault', '#rules', '#secrets'].includes(address.hash);
    if (!validHash) return false;
    if (isDashboard) {
      const keys = [...address.searchParams.keys()];
      if (keys.some(key => key !== 'token' && key !== 'ticket') || keys.length > 1) return false;
      const token = address.searchParams.get('token');
      if (token !== null && !/^[a-f0-9]{64}$/.test(token)) return false;
      const ticket = address.searchParams.get('ticket');
      if (ticket !== null && !/^[A-Za-z0-9_-]{16,128}$/.test(ticket)) return false;
    } else {
      if (address.hash) return false;
      if (!/^\/vault\/set(?:\/[a-zA-Z0-9_-]{4,36})?$/.test(address.pathname)) return false;
      if ([...address.searchParams.keys()].some(key => key !== 'request' && key !== 'secrets')) return false;
      if (['request', 'secrets'].some(key => address.searchParams.getAll(key).length > 1)) return false;
      const request = address.searchParams.get('request');
      const names = address.searchParams.get('secrets');
      if (request && !/^[a-zA-Z0-9_-]{4,36}$/.test(request)) return false;
      if (names && !/^[A-Z0-9_]+(?:,[A-Z0-9_]+)*$/.test(names)) return false;
    }
    return address.href.length <= 8192;
  };

  private fail = (address: URL, outcome: BrowserLaunchOutcome): BrowserLaunchOutcome => {
    this.logger?.warn('browser-launcher', outcome.reason || 'Browser launch unavailable', {
      platform: outcome.platform,
      ...(outcome.code !== undefined ? { code: outcome.code } : {}),
      ...(outcome.stderr ? { stderr: outcome.stderr } : {}),
      url: RuntimeLogger.redact(address.href),
    });
    return outcome;
  };

  private static execute: BrowserCommandRunner = command => new Promise(resolve => {
    const child = execFile(command.file, command.args, {
      env: command.env,
      windowsHide: true,
      timeout: 10000,
      maxBuffer: 64 * 1024,
      shell: false,
      detached: true,
      ...(command.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    } as any, (error: ExecFileException | null, _stdout?: string | Buffer, stderr?: string | Buffer) => {
      const cleanStderr = stderr ? RuntimeLogger.redact(String(stderr).trim()).slice(0, 256) : undefined;
      if (!error) { resolve({ ok: true }); return; }
      const timedOut = Boolean(error.killed || error.signal === 'SIGTERM');
      const reason = RuntimeLogger.redact(timedOut ? 'Browser launch timed out' : (error.message || 'Browser execution failed'));
      const code = error.code ?? undefined;
      resolve({ ok: false, reason, ...(code !== undefined ? { code } : {}), ...(cleanStderr ? { stderr: cleanStderr } : {}) });
    });
    child?.unref?.();
  });
}
