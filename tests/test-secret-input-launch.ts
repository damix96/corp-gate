import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SecretInputBrowser, BrowserCommand } from '../src/secret-input/browser-launcher.js';
import { RuntimeLogger } from '../src/runtime/logger.js';

const commands: BrowserCommand[] = [];
const launcher = new SecretInputBrowser('win32', async command => { commands.push(command); return true; });
const address = new URL('http://127.0.0.1:12345/vault/set?secrets=ONE,TWO&request=12345678-1234-4234-8234-123456789abc');
assert.equal(await launcher.open(address), 'attempted');
assert.equal(commands.length, 1);
assert.equal(commands[0].env.CORPGATE_INPUT_URL, address.href);
assert.equal(commands[0].windowsVerbatimArguments, true);
assert.deepEqual(commands[0].args, ['/d', '/s', '/c', 'start "" "' + address.href.replace(/&/g, '^&') + '"']);
assert.equal(commands[0].file.toLowerCase().includes('powershell'), false);
const cleanAddress = new URL('http://127.0.0.1:12345/vault/set/12345678-1234-4234-8234-123456789abc');
assert.equal(await launcher.open(cleanAddress), 'attempted');
assert.equal(await launcher.open(new URL('http://127.0.0.1:12345/vault/set/e4b2')), 'attempted');
assert.equal(await launcher.open(new URL('http://127.0.0.1:12345/vault/set?secrets=%41%42')), 'attempted');
assert.equal(commands[3].args.at(-1)?.includes('%'), false, 'The Windows shell must not expand percent-encoded URL data as environment variables');
assert.equal(await launcher.open(new URL('http://127.0.0.1:12345/?token=' + 'a'.repeat(64) + '#vault')), 'attempted');
const validTicket = 'AbCdEf0123456789_-xyz';
assert.equal(await launcher.open(new URL('http://127.0.0.1:12345/?ticket=' + validTicket + '#vault')), 'attempted');
for (const invalid of [
  'https://evil.example/vault/set', 'file:///vault/set', 'http://127.0.0.1:12345/api/export', 'http://user:password@localhost/vault/set',
  'http://localhost/vault/set?secrets=A%26calc', 'http://localhost/vault/set#credential', 'http://localhost/vault/set?url=https://evil.example',
  'http://localhost/vault/new', 'http://localhost/vault/update', 'http://localhost/vault/set?request=e4b2&request=abcd',
  'http://127.0.0.1:12345/?token=bad', 'http://127.0.0.1:12345/?token=' + 'a'.repeat(64) + '&extra=1',
  'http://127.0.0.1:12345/?ticket=short', 'http://127.0.0.1:12345/?ticket=bad!ticket12345678',
  'http://127.0.0.1:12345/?token=' + 'a'.repeat(64) + '&ticket=' + validTicket, 'http://127.0.0.1:12345/?ticket=' + validTicket + '&ticket=' + validTicket,
]) assert.equal(await launcher.open(new URL(invalid)), 'unavailable');
assert.equal(commands.length, 6);
assert.equal(await new SecretInputBrowser('win32', async () => { throw new Error('private process detail'); }).open(address), 'unavailable');
assert.equal(await new SecretInputBrowser('darwin', async command => command.file === '/usr/bin/open' && command.args[0] === address.href).open(address), 'attempted');
const savedDisplay = process.env.DISPLAY;
const savedWayland = process.env.WAYLAND_DISPLAY;
try {
  delete process.env.DISPLAY;
  delete process.env.WAYLAND_DISPLAY;
  const linuxMissing = await new SecretInputBrowser('linux', async () => true).openDetailed(address);
  assert.equal(linuxMissing.status, 'unavailable');
  assert.match(linuxMissing.reason || '', /DISPLAY/);
  process.env.DISPLAY = ':1';
  assert.equal(await new SecretInputBrowser('linux', async command => command.file === '/usr/bin/xdg-open').open(address), 'attempted');
} finally {
  if (savedDisplay === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = savedDisplay;
  if (savedWayland === undefined) delete process.env.WAYLAND_DISPLAY; else process.env.WAYLAND_DISPLAY = savedWayland;
}
const tempDir = mkdtempSync(path.join(os.tmpdir(), 'corpgate-launch-log-'));
try {
  const logger = new RuntimeLogger(tempDir);
  const rawToken = 'b'.repeat(64);
  const rawTicket = 'TicketValue_1234567890';
  const failing = new SecretInputBrowser('win32', async () => ({
    ok: false,
    reason: `spawn failed for http://127.0.0.1:8767/?token=${rawToken}`,
    code: 'ENOENT',
    stderr: `bad ticket=${rawTicket}`,
  }), logger);
  const outcome = await failing.openDetailed(new URL(`http://127.0.0.1:8767/?ticket=${rawTicket}#overview`));
  assert.equal(outcome.status, 'unavailable');
  assert.equal(outcome.code, 'ENOENT');
  assert.equal(outcome.reason?.includes(rawToken), false);
  assert.equal(outcome.reason?.includes('token=[REDACTED]'), true);
  assert.equal(outcome.stderr?.includes(rawTicket), false);
  assert.equal(outcome.stderr?.includes('ticket=[REDACTED]'), true);
  const thrown = await new SecretInputBrowser('win32', async () => { throw Object.assign(new Error(`boom ticket=${rawTicket}`), { code: 'EACCES' }); }).openDetailed(address);
  assert.equal(thrown.status, 'unavailable');
  assert.equal(thrown.code, 'EACCES');
  assert.equal(thrown.reason?.includes(rawTicket), false);
  assert.equal(thrown.reason?.includes('ticket=[REDACTED]'), true);
  const unsupported = await new SecretInputBrowser('freebsd' as NodeJS.Platform, async () => true).openDetailed(address);
  assert.equal(unsupported.status, 'unavailable');
  assert.match(unsupported.reason || '', /Unsupported platform/);
  const logText = readFileSync(logger.logPath, 'utf8');
  assert.equal(logText.includes(rawToken), false);
  assert.equal(logText.includes(rawTicket), false);
  assert.equal(logText.includes('ticket=[REDACTED]'), true);
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
console.log('PASS controlled browser launch: set-only URLs, ticket allowlist, verbatim args, & escaping, openDetailed diagnostics, and redaction');
