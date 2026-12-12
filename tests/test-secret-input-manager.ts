import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SecretInputManager } from '../src/secret-input/manager.js';
import { SecretInputBrowser } from '../src/secret-input/browser-launcher.js';
import { SecretInputStorage } from '../src/secret-input/schema.js';
import { RuntimeLogger } from '../src/runtime/logger.js';

let now = 100;
let launches = 0;
let commits = 0;
let lastEntries: any[] = [];
let fail = false;
let settle: (() => void) | undefined;
let gate: Promise<void> | undefined;
const secret = ' synthetic exact\r\n秘密 ';
const storage: SecretInputStorage = {
  inspect: (_operation, names) => names.map(name => ({ name, expectedRevision: null })),
  commit: async (_operation, entries) => {
    commits++;
    lastEntries = entries;
    if (gate) await gate;
    if (fail) throw Object.assign(new Error(secret), { code: 'PROVIDER_UNAVAILABLE' });
    assert.ok(entries.every(entry => entry.value === secret));
    return { variables: entries.map(entry => ({ name: entry.name, token: '$${<' + entry.name + '>}' })) };
  },
};
const manager = new SecretInputManager(storage, new SecretInputBrowser('win32', async () => { launches++; return true; }), () => now);
for (const operation of ['new', 'update']) await assert.rejects(manager.request({ operation, names: ['REJECTED'], idempotencyKey: operation }), { code: 'INVALID_INPUT' });
const first = await manager.request({ operation: 'set', names: ['ONE', 'TWO'], idempotencyKey: 'first' }, 'http://127.0.0.1:12345');
assert.equal(first.state, 'awaiting_input');
assert.equal(first.launch, 'attempted');
assert.ok(first.shortId && /^[a-f0-9]{4}$/.test(first.shortId));
assert.equal(first.url, 'http://127.0.0.1:12345/vault/set/' + first.shortId);
assert.deepEqual(manager.status(first.shortId), first);
assert.deepEqual(await manager.request({ operation: 'set', names: ['TWO', 'ONE'], idempotencyKey: 'first' }, 'http://127.0.0.1:12345'), first);
assert.equal(launches, 1);
await assert.rejects(manager.request({ operation: 'set', names: ['OTHER'], idempotencyKey: 'first' }), { code: 'REQUEST_CONFLICT' });
for (const input of [{ operation: 'set', names: ['bad name'], idempotencyKey: 'invalid' }, { operation: 'set', names: ['DUP', 'DUP'], idempotencyKey: 'dup' }, { operation: 'set', names: [], idempotencyKey: 'none' }]) await assert.rejects(manager.request(input), { code: 'INVALID_INPUT' });
const submissionId = randomUUID();
assert.throws(() => manager.submit(first.requestId, { submissionId, values: [{ name: 'ONE', value: secret }] }), { code: 'REQUEST_CONFLICT' });
assert.throws(() => manager.submit(first.requestId, { submissionId, values: [{ name: 'ONE', value: '' }] }), { code: 'INVALID_INPUT' });
assert.equal(commits, 0);
const completed = await manager.submit(first.requestId, { submissionId, values: ['ONE', 'TWO'].map(name => ({ name, value: secret })) });
assert.equal(completed.state, 'completed');
assert.equal(commits, 1);
assert.equal(JSON.stringify(completed).includes(secret), false);
assert.deepEqual(await manager.submit(first.requestId, { submissionId, values: ['ONE', 'TWO'].map(name => ({ name, value: secret })) }), completed);
assert.equal(commits, 1);
assert.throws(() => manager.submit(first.requestId, { submissionId: randomUUID(), values: [{ name: 'ONE', value: secret }] }), { code: 'REQUEST_CLOSED' });
const withMeta = await manager.request({ operation: 'set', names: ['META_SUB'], idempotencyKey: 'meta-sub' });
await manager.submit(withMeta.requestId, { submissionId: randomUUID(), values: [{ name: 'META_SUB', value: secret, description: 'Submitted desc', isSecret: false }] });
assert.equal(lastEntries[0].name, 'META_SUB');
assert.equal(lastEntries[0].description, 'Submitted desc');
assert.equal(lastEntries[0].isSecret, false);
const cancelled = await manager.request({ operation: 'set', names: ['CANCEL'], idempotencyKey: 'cancel' });
assert.equal(manager.cancel(cancelled.requestId).state, 'cancelled');
assert.equal(manager.cancel(cancelled.requestId).state, 'cancelled');
assert.throws(() => manager.submit(cancelled.requestId, { submissionId: randomUUID(), values: [{ name: 'CANCEL', value: secret }] }), { code: 'REQUEST_CLOSED' });
const superseded = await manager.request({ operation: 'set', names: ['AUTO_CANCEL'], idempotencyKey: 'ac-1' });
assert.equal(superseded.state, 'awaiting_input');
const replacing = await manager.request({ operation: 'set', names: ['AUTO_CANCEL'], idempotencyKey: 'ac-2' });
assert.equal(replacing.state, 'awaiting_input');
assert.equal(manager.status(superseded.requestId).state, 'cancelled');
const expired = await manager.request({ operation: 'set', names: ['EXPIRE'], idempotencyKey: 'expire' });
now = expired.expiresAt;
assert.equal(manager.status(expired.requestId).state, 'expired');
assert.throws(() => manager.submit(expired.requestId, { submissionId: randomUUID(), values: [{ name: 'EXPIRE', value: secret }] }), { code: 'REQUEST_EXPIRED' });
fail = true;
const unavailable = await manager.request({ operation: 'set', names: ['UNAVAILABLE'], idempotencyKey: 'unavailable' });
const failure = await manager.submit(unavailable.requestId, { submissionId: randomUUID(), values: [{ name: 'UNAVAILABLE', value: secret }] });
assert.equal(failure.state, 'failed');
assert.equal(failure.error?.code, 'PROVIDER_UNAVAILABLE');
assert.equal(JSON.stringify(failure).includes(secret), false);
fail = false;
gate = new Promise(resolve => { settle = resolve; });
const pending = await manager.request({ operation: 'set', names: ['PENDING'], idempotencyKey: 'pending' });
const committing = manager.submit(pending.requestId, { submissionId: randomUUID(), values: [{ name: 'PENDING', value: secret }] });
assert.equal(manager.status(pending.requestId).state, 'committing');
assert.throws(() => manager.cancel(pending.requestId), { code: 'COMMIT_IN_PROGRESS' });
await assert.rejects(manager.request({ operation: 'set', names: ['PENDING'], idempotencyKey: 'busy' }), { code: 'NAME_CONFLICT' });
now += 600_001;
assert.equal(manager.status(pending.requestId).state, 'committing');
const closing = manager.close();
await assert.rejects(manager.request({ operation: 'set', names: ['CLOSED'], idempotencyKey: 'closed' }), { code: 'INPUT_STOPPING' });
settle!();
assert.equal((await committing).state, 'completed');
await closing;
assert.throws(() => manager.status('unknown'), { code: 'REQUEST_NOT_FOUND' });
const restarted = new SecretInputManager(storage);
assert.throws(() => restarted.status(pending.requestId), { code: 'REQUEST_NOT_FOUND' });
await restarted.close();

const tempDir = mkdtempSync(path.join(os.tmpdir(), 'corpgate-mgr-log-'));
try {
  const logger = new RuntimeLogger(tempDir);
  const ticketValue = 'TicketManager_1234567890';
  const adminToken = 'c'.repeat(64);
  let callIndex = 0;
  const failingBrowser = new SecretInputBrowser('win32', async () => {
    callIndex++;
    return {
      ok: false,
      reason: callIndex === 1 ? `primary failed token=${adminToken}` : 'fallback failed',
      code: callIndex === 1 ? 'ENOENT' : 'EPERM',
      stderr: `ticket=${ticketValue}`,
    };
  }, logger);
  const failingManager = new SecretInputManager(storage, failingBrowser, () => now, adminToken, () => ticketValue, logger);
  const failedReq = await failingManager.request({ operation: 'set', names: ['FAIL_REQ'], idempotencyKey: 'fail-req' }, 'http://127.0.0.1:12345');
  assert.equal(failedReq.launch, 'unavailable');
  assert.match(failedReq.launchError || '', /primary failed token=\[REDACTED\]/);
  assert.equal(failedReq.launchError?.includes(adminToken), false);
  assert.equal(failedReq.launchError?.includes(ticketValue), false);
  const dashFailed = await failingManager.openDashboard('vault', 'http://127.0.0.1:12345');
  assert.equal(dashFailed.launch, 'unavailable');
  assert.equal(dashFailed.url, `http://127.0.0.1:12345/?ticket=${ticketValue}#vault`);
  assert.equal(dashFailed.url.includes(adminToken), false);
  assert.equal(dashFailed.launchError?.includes(ticketValue), false);
  assert.equal(dashFailed.launchError?.includes('ticket=[REDACTED]'), true);
  let fallbackCalls = 0;
  const fallbackBrowser = new SecretInputBrowser('win32', async () => {
    fallbackCalls++;
    return fallbackCalls === 1 ? { ok: false, reason: 'primary failed' } : true;
  });
  const fallbackManager = new SecretInputManager(storage, fallbackBrowser, () => now);
  const recovered = await fallbackManager.request({ operation: 'set', names: ['RECOVERED'], idempotencyKey: 'recovered' }, 'http://127.0.0.1:12345');
  assert.equal(recovered.launch, 'attempted');
  assert.equal(recovered.launchError, undefined);
  const logText = readFileSync(logger.logPath, 'utf8');
  assert.equal(logText.includes(adminToken), false);
  assert.equal(logText.includes(ticketValue), false);
  await failingManager.close();
  await fallbackManager.close();
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
console.log('Secret input state/dedup/exact values/failure/drain PASS');
