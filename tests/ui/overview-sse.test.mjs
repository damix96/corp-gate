import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UiBrowserHarness } from './harness.mjs';

const tx = o => ({ id: o.id, session_id: o.sid || 's1', timestamp: o.ts || new Date().toISOString(), latency_ms: 12, method: 'POST', url: o.url || '/anthropic/v1/messages', client: o.client || 'cli', prompt_text: JSON.stringify(o.body || { q: 'hi' }), model_response: JSON.stringify(o.res || { ok: true }), masked_prompt: JSON.stringify(o.masked || o.body || { q: 'hi' }), intercepted_secrets: JSON.stringify(o.secrets || []), target_url: 'https://api.anthropic.com', target_provider: 'anthropic', status: o.status || 200 });

const withHarness = async (setup, run) => {
  const h = new UiBrowserHarness();
  await h.init();
  if (setup) await setup(h);
  try {
    await run(h);
    h.assertClean();
  } finally {
    await h.close();
  }
};

test('overview: route tabs and connection instructions modal', async () => withHarness(async h => {
  h.seedRoute('anthropic', 'Anthropic', 'anthropic', 'https://api.anthropic.com');
  h.seedRoute('openai', 'OpenAI', 'openai', 'https://api.openai.com/v1');
}, async h => {
  await h.host.app.inject({ method: 'POST', url: '/api/workspace', headers: h.adminHeaders(), payload: { visible: ['anthropic', 'openai'], selected: 'anthropic' } });
  await h.open('/dashboard#overview');
  await h.page.getByRole('tab', { name: 'Anthropic' }).waitFor();
  await h.page.getByRole('tab', { name: 'OpenAI' }).click();
  await h.page.getByRole('button', { name: /Как подключить|How to connect/i }).click();
  const m = h.page.getByRole('dialog');
  await m.getByText(/Anthropic|OpenAI|Claude/i).first().waitFor();
  await m.locator('button.mantine-Modal-close').click();
  await m.waitFor({ state: 'hidden' });
}));

test('overview: sessions list seed, filter, select', async () => withHarness(async h => {
  h.seedRoute('anthropic', 'Anthropic', 'anthropic', 'https://api.anthropic.com');
  h.seedTransaction(tx({ id: 't1', sid: 'sess-alpha-001', client: 'alpha-cli' }));
  h.seedTransaction(tx({ id: 't2', sid: 'sess-beta-002', client: 'beta-cli' }));
}, async h => {
  await h.host.app.inject({ method: 'POST', url: '/api/workspace', headers: h.adminHeaders(), payload: { visible: ['anthropic'], selected: 'anthropic' } });
  await h.open('/dashboard#overview');
  const list = h.page.locator('[aria-label="Сессии"], [aria-label="Sessions"]');
  await list.getByRole('button', { name: /sess-alpha-001/ }).waitFor();
  await h.page.getByPlaceholder(/сесс|session/i).fill('beta');
  await list.getByRole('button', { name: /sess-beta-002/ }).waitFor();
  await list.getByRole('button', { name: /sess-alpha-001/ }).waitFor({ state: 'detached' });
  await list.getByRole('button', { name: /sess-beta-002/ }).click();
  await h.page.getByText(/Session|Сессия/i).first().waitFor();
}));

test('overview: Advanced live preview follows session and clears on failed completion', async () => withHarness(async h => {
  h.seedRoute('anthropic', 'Anthropic', 'anthropic', 'https://api.anthropic.com');
  h.seedActiveTransaction(tx({ id: 't1', sid: 'sse1', body: { messages: [{ role: 'user', content: 'orig' }] }, masked: { messages: [{ role: 'user', content: 'masked' }] } }));
  h.seedActiveTransaction(tx({ id: 't2', sid: 'sse2', body: { messages: [{ role: 'user', content: 'other' }] }, masked: { messages: [{ role: 'user', content: 'other' }] } }));
}, async h => {
  await h.host.app.inject({ method: 'POST', url: '/api/workspace', headers: h.adminHeaders(), payload: { visible: ['anthropic'], selected: 'anthropic' } });
  await h.page.addInitScript(() => localStorage.setItem('corpgate.interface-mode', 'advanced'));
  await h.open('/dashboard#overview');
  const list = h.page.locator('[aria-label="Сессии"], [aria-label="Sessions"]');
  await list.getByRole('button', { name: /sse1/ }).click();
  await h.page.locator('label').filter({ hasText: /Full|Полный/i }).click();
  await h.page.locator('[data-occurrence-side="request"]').getByText('masked', { exact: true }).waitFor();
  h.broadcast({ id: 'ev1', type: 'stream_progress', timestamp: new Date().toISOString(), client: 'cli', details: { sessionId: 'sse1', transactionId: 't1', text: 'STREAM_DELTA_TEXT' } });
  const preview = h.page.getByRole('textbox', { name: 'Live response preview' });
  await preview.waitFor();
  assert.equal(await preview.inputValue(), 'STREAM_DELTA_TEXT');
  await list.getByRole('button', { name: /sse2/ }).click();
  await preview.waitFor({ state: 'hidden' });
  h.broadcast({ id: 'ev2', type: 'stream_progress', timestamp: new Date().toISOString(), client: 'cli', details: { sessionId: 'sse2', transactionId: 't2', text: 'OTHER_LIVE_TEXT' } });
  await preview.waitFor();
  assert.equal(await preview.inputValue(), 'OTHER_LIVE_TEXT');
  h.broadcast({ id: 'ev3', type: 'transaction_completed', timestamp: new Date().toISOString(), client: 'cli', details: { sessionId: 'sse1', transactionId: 't1', latest: false, status: 502 } });
  h.broadcast({ id: 'ev4', type: 'stream_progress', timestamp: new Date().toISOString(), client: 'cli', details: { sessionId: 'sse2', transactionId: 't2', text: 'OTHER_STILL_LIVE' } });
  await h.page.waitForFunction(() => document.querySelector('[data-live-response] textarea')?.value === 'OTHER_STILL_LIVE');
  h.broadcast({ id: 'ev5', type: 'transaction_completed', timestamp: new Date().toISOString(), client: 'cli', details: { sessionId: 'sse2', transactionId: 't2', latest: false, status: 502 } });
  await preview.waitFor({ state: 'hidden' });
}));

test('overview: ctrl+click secret token navigates to vault highlight', async () => withHarness(async h => {
  h.seedRoute('anthropic', 'Anthropic', 'anthropic', 'https://api.anthropic.com');
  h.seedSecret('SECRET_KEY', 'real-secret-value');
  h.seedTransaction(tx({ id: 't1', sid: 'nav1', body: { messages: [{ role: 'user', content: 'real-secret-value' }] }, masked: { messages: [{ role: 'user', content: '$${<SECRET_KEY>}' }] }, secrets: [{ key: 'SECRET_KEY', alias: '$${<SECRET_KEY>}', realValue: 'real-secret-value', count: 1 }] }));
}, async h => {
  await h.host.app.inject({ method: 'POST', url: '/api/workspace', headers: h.adminHeaders(), payload: { visible: ['anthropic'], selected: 'anthropic' } });
  await h.open('/dashboard#overview');
  const list = h.page.locator('[aria-label="Сессии"], [aria-label="Sessions"]');
  await list.getByRole('button', { name: /nav1/ }).click();
  await h.page.getByRole('region', { name: 'Substitutions in request' }).locator('[data-secret-key="SECRET_KEY"]').click({ modifiers: ['Control'] });
  await h.page.locator('[data-secret-record="SECRET_KEY"]').waitFor();
}));

test('overview: unredacted protected values, hover tooltip, sticky header, click-to-cycle, and burst SSE without AbortError', async () => withHarness(async h => {
  h.seedRoute('anthropic', 'Anthropic', 'anthropic', 'https://api.anthropic.com');
  h.seedSecret('CYCLE_KEY', 'cycle-real-secret', '', 1, true);
  h.seedActiveTransaction(tx({
    id: 't_cycle', sid: 'sess-cycle',
    body: { messages: [{ role: 'user', content: 'first cycle-real-secret' }, { role: 'assistant', content: 'reply' }, { role: 'user', content: 'second cycle-real-secret' }] },
    masked: { messages: [{ role: 'user', content: 'first $${<CYCLE_KEY>}' }, { role: 'assistant', content: 'reply' }, { role: 'user', content: 'second $${<CYCLE_KEY>}' }] },
    secrets: [{ key: 'CYCLE_KEY', alias: '$${<CYCLE_KEY>}', realValue: 'cycle-real-secret', count: 2 }]
  }));
}, async h => {
  await h.host.app.inject({ method: 'POST', url: '/api/workspace', headers: h.adminHeaders(), payload: { visible: ['anthropic'], selected: 'anthropic' } });
  await h.page.addInitScript(() => localStorage.setItem('corpgate.interface-mode', 'advanced'));
  await h.open('/dashboard#overview');
  const list = h.page.locator('[aria-label="Сессии"], [aria-label="Sessions"]');
  await list.getByRole('button', { name: /sess-cycle/ }).click();
  const panel = h.page.getByRole('region', { name: 'Substitutions in request' });
  await panel.waitFor();
  assert.equal(await panel.evaluate(el => getComputedStyle(el).position), 'sticky');
  const summaryChip = panel.locator('[data-substitution-alias="$${<CYCLE_KEY>}"]');
  await summaryChip.hover();
  const tip = h.page.getByRole('tooltip').filter({ hasText: 'cycle-real-secret' });
  await tip.waitFor();
  assert.match(await tip.innerText(), /\$\$\{<CYCLE_KEY>\} → cycle-real-secret/);
  await h.page.mouse.move(10, 10);
  await summaryChip.click();
  assert.equal(await summaryChip.locator('[data-substitution-cycle]').innerText(), '1/2');
  const inlineChips = h.page.locator('[data-session-content] [data-inline-token="$${<CYCLE_KEY>}"]');
  assert.equal(await inlineChips.nth(0).getAttribute('data-active-occurrence'), 'true');
  assert.equal(await inlineChips.nth(0).evaluate(el => el === document.activeElement), true);
  await summaryChip.click();
  assert.equal(await summaryChip.locator('[data-substitution-cycle]').innerText(), '2/2');
  assert.equal(await inlineChips.nth(1).getAttribute('data-active-occurrence'), 'true');
  assert.equal(await inlineChips.nth(1).evaluate(el => el === document.activeElement), true);
  await summaryChip.click();
  assert.equal(await summaryChip.locator('[data-substitution-cycle]').innerText(), '1/2');
  assert.equal(await inlineChips.nth(0).getAttribute('data-active-occurrence'), 'true');
  await inlineChips.nth(0).click();
  const details = h.page.locator('[data-token-details]').first();
  await details.waitFor();
  assert.match(await details.innerText(), /cycle-real-secret/);
  const maskedStream = { id: 'ev_m', type: 'stream_progress', timestamp: new Date().toISOString(), client: 'cli', details: { sessionId: 'sess-cycle', transactionId: 't_cycle', text: 'masked $${<CYCLE_KEY>}' } };
  const origStream = { id: 'ev_o', type: 'stream_progress', timestamp: new Date().toISOString(), client: 'cli', details: { sessionId: 'sess-cycle', transactionId: 't_cycle', text: 'original cycle-real-secret' } };
  h.host.server.getEventBroadcaster().broadcast(maskedStream, origStream);
  const preview = h.page.getByRole('textbox', { name: 'Live response preview' });
  await preview.waitFor();
  assert.equal(await preview.inputValue(), 'original cycle-real-secret');
  for (let i = 0; i < 6; i++) h.broadcast({ id: `burst-${i}`, type: 'request_started', timestamp: new Date().toISOString(), client: 'cli', details: { sessionId: 'sess-cycle', transactionId: `tb-${i}`, endpoint: '/anthropic/v1/messages' } });
  for (let i = 0; i < 15; i++) h.broadcast({ id: `chunk-${i}`, type: 'stream_progress', timestamp: new Date().toISOString(), client: 'cli', details: { sessionId: 'sess-cycle', transactionId: 't_cycle', text: `chunk-${i}` } });
  h.broadcast({ id: 'done-1', type: 'transaction_completed', timestamp: new Date().toISOString(), client: 'cli', details: { sessionId: 'sess-cycle', transactionId: 't_cycle', latest: false, status: 200 } });
  await preview.waitFor({ state: 'hidden' });
  assert.equal(await h.page.getByRole('alert').count(), 0);
}));

test('overview: viewport-aware click-to-scroll and HTTP 422 raw error display in Simple mode', async () => withHarness(async h => {
  h.seedRoute('anthropic', 'Anthropic', 'anthropic', 'https://api.anthropic.com');
  h.seedSecret('VP_KEY', 'vp-real-secret');
  const filler = Array.from({ length: 40 }, (_, i) => `filler-line-${i}`).join('\n');
  h.seedTransaction(tx({
    id: 't_vp', sid: 'sess-vp', status: 422,
    body: { messages: [{ role: 'user', content: 'top vp-real-secret\n' + filler }, { role: 'assistant', content: 'mid\n' + filler }, { role: 'user', content: 'bottom vp-real-secret\n' + filler }] },
    masked: { messages: [{ role: 'user', content: 'top $${<VP_KEY>}\n' + filler }, { role: 'assistant', content: 'mid\n' + filler }, { role: 'user', content: 'bottom $${<VP_KEY>}\n' + filler }] },
    res: 'Unprocessable Entity',
    secrets: [{ key: 'VP_KEY', alias: '$${<VP_KEY>}', realValue: 'vp-real-secret', count: 2 }]
  }));
}, async h => {
  await h.host.app.inject({ method: 'POST', url: '/api/workspace', headers: h.adminHeaders(), payload: { visible: ['anthropic'], selected: 'anthropic' } });
  await h.open('/dashboard#overview');
  const list = h.page.locator('[aria-label="Сессии"], [aria-label="Sessions"]');
  await list.getByRole('button', { name: /sess-vp/ }).click();
  const inspector = h.page.locator('[data-session-inspector]');
  await inspector.waitFor();
  assert.equal(await inspector.getByText('HTTP 422', { exact: true }).count(), 2);
  const responseSide = inspector.locator('[data-occurrence-side="response"]').first();
  await responseSide.getByText('Unprocessable Entity', { exact: true }).waitFor();
  assert.equal(await responseSide.getByText('Response did not undergo substitution restoration.').count(), 0);
  const panel = h.page.getByRole('region', { name: 'Substitutions in request' });
  const summaryChip = panel.locator('[data-substitution-alias="$${<VP_KEY>}"]');
  await h.page.locator('label').filter({ hasText: /^Advanced$/ }).click();
  await h.page.waitForFunction(() => localStorage.getItem('corpgate.interface-mode') === 'advanced');
  await inspector.locator('label').filter({ hasText: /^Full text$/ }).click();
  await summaryChip.click();
  assert.equal(await summaryChip.locator('[data-substitution-cycle]').innerText(), '1/2');
  await summaryChip.click();
  assert.equal(await summaryChip.locator('[data-substitution-cycle]').innerText(), '2/2');
  await h.page.evaluate(() => window.scrollTo(0, 0));
  await h.page.waitForFunction(() => window.scrollY === 0);
  await summaryChip.click();
  assert.equal(await summaryChip.locator('[data-substitution-cycle]').innerText(), '1/2');
  const scrollPastFirst = await h.page.evaluate(() => {
    const header = document.querySelector('[data-substitution-header]')?.getBoundingClientRect().bottom ?? 120;
    const first = document.querySelectorAll('[data-session-content] [data-inline-token="$${<VP_KEY>}"]')[0];
    return window.scrollY + first.getBoundingClientRect().bottom - header + 20;
  });
  await h.page.evaluate(y => window.scrollTo(0, y), scrollPastFirst);
  await summaryChip.click();
  assert.equal(await summaryChip.locator('[data-substitution-cycle]').innerText(), '2/2');
  const scrollPastAll = await h.page.evaluate(() => document.body.scrollHeight);
  await h.page.evaluate(y => window.scrollTo(0, y), scrollPastAll);
  await summaryChip.click();
  assert.equal(await summaryChip.locator('[data-substitution-cycle]').innerText(), '1/2');
}));
