import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import Fastify from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { VaultMcpEndpoint } from '../src/mcp/endpoint.js';
import { SecretInputManager } from '../src/secret-input/manager.js';
import { SecretInputBrowser } from '../src/secret-input/browser-launcher.js';
import { SecretInputView } from '../src/secret-input/schema.js';
import { SecretInputEndpoint } from '../src/secret-input/endpoint.js';
import { CorpGateProxyServer } from '../src/proxy/server.js';
import { VaultDatabase } from '../src/vault/sqlite-db.js';
import { VaultStore } from '../src/vault/store.js';

const app = Fastify({ logger: false });
const mcpToken = randomUUID();
const launches: URL[] = [];
const saved = new Map<string, string>();
const secret = 'synthetic-http-input-private-value';
const input = new SecretInputManager({
  inspect: (_operation, names) => names.map(name => ({ name, expectedRevision: null })),
  commit: async (_operation, values) => {
    values.forEach(entry => saved.set(entry.name, entry.value));
    return { variables: values.map(entry => ({ name: entry.name, token: '$${<' + entry.name + '>}' })) };
  },
}, new SecretInputBrowser('win32', async command => { launches.push(new URL(command.env.CORPGATE_INPUT_URL!)); return true; }));
new SecretInputEndpoint(app, input).register();
const endpoint = new VaultMcpEndpoint(app, { listVariables: () => ({ revision: String(saved.size), variables: [...saved.keys()].map(name => ({ name, token: '$${<' + name + '>}' , source: 'fixed' as const })) }) }, { version: '0.2.0-test', mcpToken });
endpoint.register();
const address = await app.listen({ host: '127.0.0.1', port: 0 });
const clients: Client[] = [];
const client = async (withAuth = true) => {
  const result = new Client({ name: 'http-input-' + clients.length, version: 'test' });
  clients.push(result);
  const headers: Record<string, string> = withAuth ? { authorization: 'Bearer ' + mcpToken } : {};
  await result.connect(new StreamableHTTPClientTransport(new URL('/mcp', address), { requestInit: { headers } }));
  return result;
};
try {
  const [first, second] = await Promise.all([client(), client()]);
  assert.equal((await first.listTools()).tools.length, 5);
  const args = { operation: 'set', names: ['HTTP_ONE', 'HTTP_TWO'], idempotencyKey: randomUUID() };
  const response = await first.callTool({ name: 'corpgate_request_secret_input', arguments: args });
  const view = response.structuredContent as SecretInputView;
  assert.equal(view.state, 'awaiting_input');
  assert.equal(launches.length, 1);
  assert.equal(launches[0].origin, address);
  const targetId = view.shortId ?? view.requestId;
  assert.equal(launches[0].pathname, '/vault/set/' + targetId);
  assert.equal(view.url, address + '/vault/set/' + targetId);
  assert.equal(launches[0].href.includes(mcpToken), false);
  assert.equal(endpoint.getActiveRequestCount(), 0);
  await first.close();
  assert.deepEqual((await second.callTool({ name: 'corpgate_request_secret_input', arguments: args })).structuredContent, view);
  assert.equal(launches.length, 1);
  const browserHeaders = { origin: address, 'content-type': 'application/json', 'x-corpgate-input': '1' };
  const sessionResponse = await fetch(address + '/api/secret-input/session', { method: 'POST', headers: browserHeaders, body: JSON.stringify({ requestId: view.requestId }) });
  assert.equal(sessionResponse.status, 200);
  const session = await sessionResponse.json() as { formToken: string };
  const submitResponse = await fetch(address + '/api/secret-input/requests/' + view.requestId + '/submit', { method: 'POST', headers: { ...browserHeaders, authorization: 'Intake ' + session.formToken }, body: JSON.stringify({ submissionId: randomUUID(), values: args.names.map(name => ({ name, value: secret })) }) });
  assert.equal(submitResponse.status, 200);
  const submitted = await submitResponse.json();
  const status = await second.callTool({ name: 'corpgate_secret_input_status', arguments: { requestId: view.requestId } });
  assert.equal((status.structuredContent as SecretInputView).state, 'completed');
  const catalog = await second.callTool({ name: 'corpgate_list_variables', arguments: {} });
  assert.equal((catalog.structuredContent as { variables: unknown[] }).variables.length, 2);
  assert.equal(JSON.stringify([response, submitted, status, catalog]).includes(secret), false);
  assert.equal(JSON.stringify([response, status, catalog]).includes(session.formToken), false);
  const reconnected = await client();
  assert.deepEqual((await reconnected.callTool({ name: 'corpgate_secret_input_status', arguments: { requestId: view.requestId } })).structuredContent, status.structuredContent);
  await assert.rejects(client(false), /403|MCP access denied/);
  assert.equal(saved.get('HTTP_ONE'), secret);

  const db = new VaultDatabase(':memory:');
  const proxy = new CorpGateProxyServer(new VaultStore(db), { host: '127.0.0.1', port: 0 }, undefined, new SecretInputBrowser('win32', async () => ({ ok: false, reason: 'No browser available', code: 'ENOENT' })));
  const proxyEndpoint = new VaultMcpEndpoint(proxy.getApp(), proxy.getVault(), { version: '0.2.0-test', mcpToken });
  proxyEndpoint.register();
  const proxyAddress = await proxy.listen();
  const proxyClient = new Client({ name: 'http-proxy-mcp', version: 'test' });
  try {
    await proxyClient.connect(new StreamableHTTPClientTransport(new URL('/mcp', proxyAddress), { requestInit: { headers: { authorization: 'Bearer ' + mcpToken } } }));
    const dashRes = await proxyClient.callTool({ name: 'corpgate_open_dashboard', arguments: { tab: 'vault' } });
    const dash = dashRes.structuredContent as { url: string; launch: string; launchError?: string };
    assert.equal(dash.launch, 'unavailable');
    assert.match(dash.launchError || '', /No browser available/);
    assert.equal(dash.url.includes(proxy.getAdminToken()), false);
    const ticketUrl = new URL(dash.url);
    assert.ok(ticketUrl.searchParams.get('ticket'));
    const getNav = (targetUrl: string): Promise<{ status: number; location?: string; setCookie?: string }> => new Promise((resolve, reject) => {
      const req = httpRequest(targetUrl, {
        method: 'GET',
        headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
      }, res => {
        res.resume();
        resolve({
          status: res.statusCode || 0,
          location: typeof res.headers.location === 'string' ? res.headers.location : undefined,
          setCookie: Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'][0] : res.headers['set-cookie'],
        });
      });
      req.on('error', reject);
      req.end();
    });
    const navRes = await getNav(ticketUrl.origin + ticketUrl.pathname + ticketUrl.search);
    assert.equal(navRes.status, 302);
    assert.equal(navRes.location, '/');
    const cookie = String(navRes.setCookie || '').split(';')[0];
    assert.match(cookie, /^cg_session=/);
    assert.equal((await fetch(proxyAddress + '/api/vault', { headers: { cookie } })).status, 200);
    const replayRes = await fetch(ticketUrl.origin + ticketUrl.pathname + ticketUrl.search, { redirect: 'manual' });
    assert.equal(replayRes.status, 401);
    const secretReq = await proxyClient.callTool({ name: 'corpgate_request_secret_input', arguments: { operation: 'set', names: ['NAV_NO_TOKEN'], idempotencyKey: randomUUID() } });
    const secretView = secretReq.structuredContent as SecretInputView;
    assert.equal(secretView.launch, 'unavailable');
    assert.match(secretView.launchError || '', /No browser available/);
    const pageRes = await getNav(secretView.url);
    assert.equal(pageRes.status, 200);
    const intakeCookie = String(pageRes.setCookie || '').split(';')[0];
    assert.match(intakeCookie, /^cg_intake=/);
    const sessionRes = await fetch(proxyAddress + '/api/secret-input/session', {
      method: 'POST',
      headers: { origin: proxyAddress, 'content-type': 'application/json', 'x-corpgate-input': '1', cookie: intakeCookie },
      body: JSON.stringify({ requestId: secretView.requestId }),
    });
    assert.equal(sessionRes.status, 200);
  } finally {
    await proxyClient.close();
    await proxyEndpoint.close();
    await proxy.close();
    db.close();
  }
  console.log('Secret input actual stateless HTTP/shared SDK clients/reconnect PASS');
} finally {
  await Promise.all(clients.map(connection => connection.close()));
  await endpoint.close();
  await input.close();
  await app.close();
}
