import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { VaultCatalogServer } from '../src/mcp/catalog-server.js';
import { VAULT_MCP_INSTRUCTIONS } from '../src/mcp/instructions.js';

class CatalogProjectionTests {
  private secret = 'synthetic:/hidden-value/with spaces';
  private client = new Client({ name: 'catalog-test', version: '1.0.0' });
  private failure = false;
  private invalid = false;
  private inputs: Array<{ includeAutomatic?: boolean; names?: string[] } | undefined> = [];
  private provider = {
    listVariables: (input?: { includeAutomatic?: boolean; names?: string[] }) => {
      this.inputs.push(input);
      if (this.failure) throw new Error(this.secret);
      return {
        revision: 'metadata-revision',
        original: this.secret,
        traffic: { secret: this.secret },
        variables: [{
          name: 'BASE_URL', token: this.invalid ? this.secret : '$${<BASE_URL>}', source: 'fixed' as const,
          description: 'Service endpoint', realValue: this.secret, encoded: Buffer.from(this.secret).toString('base64'),
        }],
      };
    },
  };
  private server = new VaultCatalogServer(this.provider, '0.1.0-test');

  private call = (args: Record<string, unknown> = {}) => this.client.callTool({ name: 'corpgate_list_variables', arguments: args });

  private metadata = async (): Promise<void> => {
    assert.deepEqual(this.client.getServerVersion(), { name: 'corpgate', version: '0.1.0-test' });
    assert.equal(this.client.getInstructions(), VAULT_MCP_INSTRUCTIONS);
    const { tools } = await this.client.listTools();
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, 'corpgate_list_variables');
    for (const text of [this.client.getInstructions()!]) {
      for (const phrase of ['$${<NAME>}', 'outside this session', 'unknown', 'stale', 'current value', 'Renaming', 'every reuse', 'includeAutomatic: true']) {
        assert.ok(text.includes(phrase), 'Missing model instruction: ' + phrase);
      }
    }
    for (const phrase of ['$${<NAME>}', 'includeAutomatic: true', 'proxy', 'snapshot', 'values']) assert.ok(tools[0].description!.includes(phrase));
    assert.equal(tools[0].description!.includes(VAULT_MCP_INSTRUCTIONS), false);
    assert.ok(tools[0].description!.length < VAULT_MCP_INSTRUCTIONS.length / 2);
    assert.deepEqual(tools[0].annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    assert.ok(tools[0].outputSchema);
    assert.equal(this.client.getServerCapabilities()?.resources, undefined);
    assert.equal(this.client.getServerCapabilities()?.prompts, undefined);
  };

  private projection = async (): Promise<void> => {
    const result = await this.call();
    const expected = { revision: 'metadata-revision', variables: [{ name: 'BASE_URL', description: 'Service endpoint', source: 'fixed' }] };
    assert.deepEqual(result.structuredContent, expected);
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(expected) }]);
    assert.deepEqual(this.inputs.pop(), { includeAutomatic: false });
    assert.equal((await this.client.callTool({ name: 'corpgate_list_variables' })).isError, undefined);
    assert.deepEqual(this.inputs.pop(), { includeAutomatic: false });
    await this.call({ includeAutomatic: true, names: ['BASE_URL'] });
    assert.deepEqual(this.inputs.pop(), { includeAutomatic: true, names: ['BASE_URL'] });
    const serialized = JSON.stringify(result);
    for (const value of [this.secret, encodeURIComponent(this.secret), Buffer.from(this.secret).toString('base64')]) assert.equal(serialized.includes(value), false);
    assert.equal(serialized.includes('traffic'), false);
    assert.equal(serialized.includes('realValue'), false);
    assert.equal(serialized.includes('"token"'), false);
  };

  private failures = async (): Promise<void> => {
    this.failure = true;
    const failure = await this.call();
    assert.equal(failure.isError, true);
    assert.equal(JSON.stringify(failure).includes(this.secret), false);
    assert.equal(failure.structuredContent, undefined);
    this.failure = false;
    this.invalid = true;
    const invalid = await this.call();
    assert.equal(invalid.isError, true);
    assert.equal(JSON.stringify(invalid).includes(this.secret), false);
    this.invalid = false;
    assert.equal((await this.call({ includeAutomatic: 'true' })).isError, true);
    assert.equal((await this.call({ names: [5] })).isError, true);
    assert.equal((await this.client.callTool({ name: 'corpgate_get_last_context', arguments: {} })).isError, true);
    assert.equal((await this.call()).isError, undefined);
  };

  private timings = async (): Promise<void> => {
    let scenario: 'empty' | 'upstream' | 'corpgate' | 'balanced' | 'fail' = 'empty';
    const server = new VaultCatalogServer(this.provider, '0.1.0-test', undefined, undefined, {
      getTimings: (limit = 10) => {
        if (scenario === 'fail') throw new Error(this.secret);
        if (scenario === 'empty') return { calls: [], summary: { count: 0, avgMaskMs: 0, maxMaskMs: 0, avgUpstreamMs: 0, avgTotalMs: 0, bottleneck: 'none' as const } };
        const row = scenario === 'upstream'
          ? { maskMs: 2.1, upstreamMs: 850.5, unmaskMs: 1.4, measureMs: 0.5, totalMs: 854.5, requestBytes: 128, responseBytes: 256 }
          : scenario === 'corpgate'
            ? { maskMs: 42.0, upstreamMs: 5.0, unmaskMs: 12.0, measureMs: 6.0, totalMs: 65.0, requestBytes: 128, responseBytes: 256 }
            : { maskMs: 5.0, upstreamMs: 10.0, unmaskMs: 3.0, measureMs: 2.0, totalMs: 20.0, requestBytes: 128, responseBytes: 256 };
        const bottleneck = scenario === 'upstream' ? 'upstream' as const : scenario === 'corpgate' ? 'corpgate' as const : 'balanced' as const;
        return {
          calls: [{ sessionId: 'sess-1', client: 'Claude Code', status: 200, state: 'complete' as const, timestamp: '2026-12-12T00:00:00.000Z', secretCount: 2, timings: row, leakedSecret: this.secret, prompt: this.secret } as any].slice(0, limit),
          summary: { count: 1, avgMaskMs: row.maskMs, maxMaskMs: row.maskMs, avgUpstreamMs: row.upstreamMs, avgTotalMs: row.totalMs, bottleneck },
        };
      },
    });
    const client = new Client({ name: 'timings-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const listed = await client.listTools();
      assert.deepEqual(listed.tools.map(t => t.name), ['corpgate_list_variables', 'corpgate_get_timings']);
      const timingTool = listed.tools.find(t => t.name === 'corpgate_get_timings')!;
      assert.deepEqual(timingTool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      assert.deepEqual((await client.callTool({ name: 'corpgate_get_timings' })).structuredContent, { calls: [], summary: { count: 0, avgMaskMs: 0, maxMaskMs: 0, avgUpstreamMs: 0, avgTotalMs: 0, bottleneck: 'none' } });
      scenario = 'upstream';
      const upstreamRes = await client.callTool({ name: 'corpgate_get_timings', arguments: { limit: 5 } });
      assert.equal(upstreamRes.isError, undefined);
      assert.equal((upstreamRes.structuredContent as { summary: { bottleneck: string } }).summary.bottleneck, 'upstream');
      assert.equal(JSON.stringify(upstreamRes).includes(this.secret), false);
      assert.equal(JSON.stringify(upstreamRes).includes('leakedSecret'), false);
      scenario = 'corpgate';
      assert.equal(((await client.callTool({ name: 'corpgate_get_timings', arguments: { limit: 1 } })).structuredContent as { summary: { bottleneck: string } }).summary.bottleneck, 'corpgate');
      scenario = 'balanced';
      assert.equal(((await client.callTool({ name: 'corpgate_get_timings', arguments: { limit: 1 } })).structuredContent as { summary: { bottleneck: string } }).summary.bottleneck, 'balanced');
      assert.equal((await client.callTool({ name: 'corpgate_get_timings', arguments: { limit: 0 } })).isError, true);
      assert.equal((await client.callTool({ name: 'corpgate_get_timings', arguments: { limit: 51 } })).isError, true);
      scenario = 'fail';
      const errRes = await client.callTool({ name: 'corpgate_get_timings', arguments: {} });
      assert.equal(errRes.isError, true);
      assert.equal(JSON.stringify(errRes).includes(this.secret), false);
    } finally {
      await client.close();
      await server.mcp.close();
    }
  };

  public run = async (): Promise<void> => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await this.server.connect(serverTransport);
      await this.client.connect(clientTransport);
      await this.metadata();
      await this.projection();
      await this.failures();
      await this.timings();
      console.log('MCP catalog metadata, projection, timings and failure tests passed');
    } finally {
      await this.client.close();
      await this.server.mcp.close();
    }
  };
}

await new CatalogProjectionTests().run();
