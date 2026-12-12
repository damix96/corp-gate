import assert from 'node:assert/strict';
import { VaultDatabase } from '../src/vault/sqlite-db.js';
import { PatternEngine } from '../src/vault/pattern-engine.js';
import { EnvLikeRule } from '../src/vault/env-like-rule.js';
import { VaultStore } from '../src/vault/store.js';
import { AutoSecretStore } from '../src/vault/auto-secrets.js';
import { SecretRepresentations } from '../src/vault/secret-representations.js';
import { SlidingStreamTransformer } from '../src/proxy/sliding-buffer.js';
import { CorpGateProxyServer } from '../src/proxy/server.js';

class HotpathCaseSensitiveTests {
  private testPatternCaseSensitivity = (): void => {
    const db = new VaultDatabase(':memory:');
    const engine = new PatternEngine(db);
    const csRule = engine.addPattern('hq-cs', '\\bHQ\\\\[A-Za-z0-9]+', 'custom', null, 1)!;
    assert.equal(csRule.case_sensitive, 1);
    const csHits: string[] = [];
    engine.scanAndAutoDetect('HQ\\Alice and hq\\bob', match => csHits.push(match));
    assert.deepEqual(csHits, ['HQ\\Alice']);
    assert.equal(engine.deletePattern(csRule.id), true);

    const ciRule = engine.addPattern('hq-ci', '\\bHQ\\\\[A-Za-z0-9]+', 'custom', null, 0)!;
    assert.equal(ciRule.case_sensitive, 0);
    const ciHits: string[] = [];
    engine.scanAndAutoDetect('HQ\\Alice and hq\\bob', match => ciHits.push(match));
    assert.deepEqual(ciHits, ['HQ\\Alice', 'hq\\bob']);
    assert.equal(engine.deletePattern(ciRule.id), true);

    const envHits: string[] = [];
    engine.scanAndAutoDetect('token = "lowercase_secret_1234" and API_TOKEN = "UPPER_SECRET_5678"', match => envHits.push(match));
    assert.deepEqual(envHits, ['UPPER_SECRET_5678']);
    assert.equal(PatternEngine.isValidRegex('[a-z]+', true), true);
    assert.equal(PatternEngine.isValidRegex('[a-z', true), false);
    db.close();

    const legacyDb = new VaultDatabase(':memory:');
    legacyDb.setSetting('rule_env_like_installed', '1');
    legacyDb.setSetting('rule_env_like_no_auto_v1', '1');
    legacyDb.upsertPattern({ id: EnvLikeRule.id, name: 'env-like', pattern: 'CUSTOM_TOKEN=([A-Za-z0-9_]{8,})', type: 'env', label_template: 'CUSTOM_$1', case_sensitive: 0, enabled: 0, created_at: '2025-01-01T00:00:00Z' });
    new PatternEngine(legacyDb);
    const migrated = legacyDb.getPatterns().find(p => p.id === EnvLikeRule.id)!;
    assert.equal(migrated.case_sensitive, 1);
    assert.equal(migrated.enabled, 0);
    assert.equal(migrated.pattern, 'CUSTOM_TOKEN=([A-Za-z0-9_]{8,})');
    assert.equal(migrated.label_template, 'CUSTOM_$1');
    assert.equal(legacyDb.getSetting('rule_env_like_case_sensitive_v1', ''), '1');
    legacyDb.close();
  };

  private testVaultHotPathAndBatchTouch = (): void => {
    const db = new VaultDatabase(':memory:');
    const vault = new VaultStore(db);
    const snap0 = vault.snapshot();
    assert.equal(vault.snapshot(), snap0);

    const manual = vault.setManualSecret('MANUAL_K', 'manual-secret-val');
    const snap1 = vault.snapshot();
    assert.notEqual(snap1, snap0);
    assert.equal(vault.snapshot(), snap1);
    assert.equal(vault.findByValue('manual-secret-val')?.key, 'MANUAL_K');

    vault.toggleSecretMask('MANUAL_K');
    const snap2 = vault.snapshot();
    assert.notEqual(snap2, snap1);
    vault.toggleSecretMask('MANUAL_K');
    const snap3 = vault.snapshot();

    const auto1 = vault.registerAutoDetectedSecret('auto-secret-alpha-1', 'token');
    const auto2 = vault.registerAutoDetectedSecret('auto-secret-beta-2', 'token');
    const snap4 = vault.snapshot();
    assert.notEqual(snap4, snap3);
    assert.equal(vault.findByValue('auto-secret-alpha-1')?.key, auto1.key);

    const origVariants = SecretRepresentations.variants;
    let variantCalls = 0;
    SecretRepresentations.variants = (val: string) => { variantCalls++; return origVariants(val); };
    const origUpsertAuto = db.upsertAutoSecret;
    let dbAutoWrites = 0;
    db.upsertAutoSecret = row => { dbAutoWrites++; origUpsertAuto(row); };
    let dbAutoReads = 0;
    const origGetAuto = db.getAutoSecrets;
    db.getAutoSecrets = () => { dbAutoReads++; return origGetAuto(); };
    try {
      vault.beginAutoTouchBatch();
      const t1 = vault.registerAutoDetectedSecret('auto-secret-alpha-1', 'token');
      assert.equal(t1.hitCount, 2);
      const t2 = vault.registerAutoDetectedSecret('auto-secret-alpha-1', 'token');
      assert.equal(t2.hitCount, 3);
      const t3 = vault.registerAutoDetectedSecret('auto-secret-beta-2', 'token');
      assert.equal(t3.hitCount, 2);
      assert.equal(variantCalls, 0);
      assert.equal(dbAutoWrites, 0);
      assert.equal(dbAutoReads, 0);
      assert.equal(vault.snapshot(), snap4);
      vault.flushAutoTouchBatch();
      assert.equal(dbAutoWrites, 2);
    } finally {
      SecretRepresentations.variants = origVariants;
      db.upsertAutoSecret = origUpsertAuto;
      db.getAutoSecrets = origGetAuto;
    }

    const persisted1 = db.getAutoSecrets().find(r => r.key === auto1.key)!;
    assert.equal(persisted1.hit_count, 3);

    const matchedKeys: string[] = [];
    const masked = vault.maskOutboundText('use auto-secret-alpha-1 and ' + manual.alias, s => matchedKeys.push(s.key));
    assert.equal(masked, 'use ' + auto1.alias + ' and ' + manual.alias);
    assert.deepEqual(matchedKeys, [auto1.key]);

    vault.renameManualSecret('MANUAL_K', 'MANUAL_RENAMED');
    assert.equal(vault.findByValue('manual-secret-val')?.key, 'MANUAL_RENAMED');
    assert.notEqual(vault.snapshot(), snap4);

    assert.equal(vault.pruneExpiredAutoSecrets(Date.now() + AutoSecretStore.TTL_MS + 5000), 2);
    assert.equal(vault.findByValue('auto-secret-alpha-1'), undefined);
    db.close();
  };

  private testCompiledSlidingMatcherReuse = (): void => {
    const compiled = SlidingStreamTransformer.compile([
      { from: '$${<TOKEN_LONG>}', to: 'LONG_SECRET_VALUE' },
      { from: '$${<TOK>}', to: 'SHORT' },
    ]);
    const a = new SlidingStreamTransformer(compiled);
    const b = new SlidingStreamTransformer(compiled);
    const outA = a.push('head $${<TOK') + a.push('EN_LONG>} tail') + a.flush();
    const outB = b.push('x $${<TO') + b.push('K>} y $${<TOKEN_LONG>}') + b.flush();
    assert.equal(outA, 'head LONG_SECRET_VALUE tail');
    assert.equal(outB, 'x SHORT y LONG_SECRET_VALUE');
  };

  private testApiAndPreviewCaseSensitive = async (): Promise<void> => {
    const db = new VaultDatabase(':memory:');
    const vault = new VaultStore(db);
    const server = new CorpGateProxyServer(vault, { port: 0 });
    const app = server.getApp();
    const authHeaders = { authorization: 'Bearer ' + server.getAdminToken() };
    try {
      const created = (await app.inject({ method: 'POST', url: '/api/patterns', headers: authHeaders, payload: { name: 'cs-rule', pattern: 'CASE_[A-Z]+', type: 'custom', case_sensitive: 1 } })).json();
      assert.equal(created.success, true);
      assert.equal(created.pattern.case_sensitive, 1);

      const updated = (await app.inject({
        method: 'PUT',
        url: '/api/patterns/' + created.pattern.id,
        headers: authHeaders,
        payload: { name: 'cs-rule', pattern: 'CASE_[A-Z]+', type: 'custom', label_template: null, case_sensitive: 0, enabled: 1, baseline: created.pattern },
      })).json();
      assert.equal(updated.success, true);
      assert.equal(updated.pattern.case_sensitive, 0);

      server.getRuntimeSessions().record({ id: 'tx-cs', sessionId: 'sess-cs', timestamp: new Date().toISOString(), request: { method: 'POST', url: '/anthropic/v1/messages', headers: {}, body: { messages: [{ role: 'user', content: 'Match CASE_UPPER and case_lower' }] }, client: 'cli' }, interceptedSecrets: [] });
      const snap = new Date(Date.now() + 1000).toISOString();
      const csPreview = (await app.inject({ method: 'POST', url: '/api/pattern-preview', headers: authHeaders, payload: { pattern: 'CASE_[A-Z]+', type: 'custom', case_sensitive: true, snapshot: snap } })).json();
      assert.deepEqual(csPreview.results.map((r: { value: string }) => r.value), ['CASE_UPPER']);
      const ciPreview = (await app.inject({ method: 'POST', url: '/api/pattern-preview', headers: authHeaders, payload: { pattern: 'CASE_[A-Z]+', type: 'custom', case_sensitive: false, snapshot: snap } })).json();
      assert.deepEqual(ciPreview.results.map((r: { value: string }) => r.value), ['CASE_UPPER', 'case_lower']);
    } finally {
      await server.close();
      db.close();
    }
  };

  public run = async (): Promise<void> => {
    this.testPatternCaseSensitivity();
    this.testVaultHotPathAndBatchTouch();
    this.testCompiledSlidingMatcherReuse();
    await this.testApiAndPreviewCaseSensitive();
    console.log('PASS hotpath & case_sensitive: pattern flags, env-like migration, O(1) findByValue, batch touch, snapshot cache, compiled SlidingMatcher, preview API');
  };
}

new HotpathCaseSensitiveTests().run().catch(err => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
