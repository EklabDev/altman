import { expect } from 'chai';
import * as http from 'http';
import { ScriptSandbox } from '../engine/scriptSandbox';

describe('ScriptSandbox', () => {
  it('should run pre-request script and mutate environment variables', async () => {
    const script = `
      pm.environment.set('computed_token', 'token_' + (100 + 23));
      console.log('Token computed in sandbox');
    `;

    const result = await ScriptSandbox.runScript({
      scriptContent: script,
      stage: 'prerequest',
      environmentVars: {},
      collectionVars: {},
      localVars: {}
    });

    expect(result.mutatedEnvironment['computed_token']).to.equal('token_123');
    expect(result.logs.length).to.be.greaterThan(0);
    expect(result.logs[0].message).to.include('Token computed in sandbox');
  });

  it('should have jsrsasign bundled and accessible in script', async () => {
    const script = `
      // Verify jsrsasign presence and functionality
      var hex = '616263'; // hex of 'abc'
      var b64 = jsrsasign.hextob64(hex);
      pm.environment.set('b64_output', b64);

      // Verify KJUR and KEYUTIL
      var hasKJUR = typeof KJUR !== 'undefined';
      var hasKEYUTIL = typeof KEYUTIL !== 'undefined';
      pm.environment.set('hasKJUR', hasKJUR);
      pm.environment.set('hasKEYUTIL', hasKEYUTIL);
    `;

    const result = await ScriptSandbox.runScript({
      scriptContent: script,
      stage: 'prerequest',
      environmentVars: {},
      collectionVars: {},
      localVars: {}
    });

    expect(result.error).to.be.undefined;
    expect(result.mutatedEnvironment['b64_output']).to.equal('YWJj');
    expect(result.mutatedEnvironment['hasKJUR']).to.equal(true);
    expect(result.mutatedEnvironment['hasKEYUTIL']).to.equal(true);
  });

  it('should have CryptoJS available and hash values', async () => {
    const script = `
      var hash = CryptoJS.SHA256("message").toString();
      pm.environment.set('sha256_hash', hash);
    `;

    const result = await ScriptSandbox.runScript({
      scriptContent: script,
      stage: 'prerequest',
      environmentVars: {},
      collectionVars: {},
      localVars: {}
    });

    expect(result.error).to.be.undefined;
    expect(result.mutatedEnvironment['sha256_hash']).to.equal(
      'ab530a13e45914982b79f9b7e3fba994cfd1f3fb22f71cea1afbf02b460c6d1d'
    );
  });

  it('should run post-request test assertions using pm.test and pm.expect', async () => {
    const script = `
      pm.test("Status code is 200", function () {
        pm.expect(pm.response.code).to.equal(200);
      });

      pm.test("Response body contains expected key", function () {
        var jsonData = pm.response.json();
        pm.expect(jsonData.success).to.be.true;
      });

      pm.test("Failing test example", function () {
        pm.expect(pm.response.code).to.equal(404);
      });
    `;

    const result = await ScriptSandbox.runScript({
      scriptContent: script,
      stage: 'test',
      environmentVars: {},
      collectionVars: {},
      localVars: {},
      response: {
        code: 200,
        status: 'OK',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ success: true, user: 'test' }),
        responseTime: 120
      }
    });

    expect(result.testResults.length).to.equal(3);
    expect(result.testResults[0].passed).to.be.true;
    expect(result.testResults[1].passed).to.be.true;
    expect(result.testResults[2].passed).to.be.false;
    expect(result.testResults[2].error).to.include('expected 200 to equal 404');
  });

  it('should support pm.collectionVariables get and set', async () => {
    const script = `
      var existing = pm.collectionVariables.get('api_base');
      pm.collectionVariables.set('api_base', existing + '/v2');
      pm.collectionVariables.set('new_coll_var', 'coll_value_123');
    `;

    const result = await ScriptSandbox.runScript({
      scriptContent: script,
      stage: 'prerequest',
      environmentVars: {},
      collectionVars: { api_base: 'https://api.example.com' },
      localVars: {}
    });

    expect(result.mutatedCollectionVars['api_base']).to.equal('https://api.example.com/v2');
    expect(result.mutatedCollectionVars['new_coll_var']).to.equal('coll_value_123');
  });

  it('should include lodash, moment and Math in evaluation of prerequest script', async () => {
    const script = `
      // Test lodash via _ and lodash
      var arr = [1, 2, 3, 4, 5];
      var doubled = _.map(arr, function(n) { return n * 2; });
      var sum = lodash.sum(doubled);
      var user = { profile: { name: 'Altman User' } };
      var extractedName = _.get(user, 'profile.name', 'default');
      pm.environment.set('sum_val', sum);
      pm.environment.set('extracted_name', extractedName);

      // Test moment
      var formatted = moment('2026-10-28T12:00:00Z').format('YYYY-MM-DD');
      var unixTs = moment('2026-10-28T12:00:00Z').unix();
      pm.environment.set('date_formatted', formatted);
      pm.environment.set('date_unix', unixTs);

      // Test Math
      var maxVal = Math.max(10, 42, 5);
      var floorVal = Math.floor(4.99);
      var absVal = Math.abs(-123);
      pm.environment.set('math_max', maxVal);
      pm.environment.set('math_floor', floorVal);
      pm.environment.set('math_abs', absVal);

      // Test require('lodash') and require('moment')
      var reqLodash = require('lodash');
      var reqMoment = require('moment');
      pm.environment.set('require_lodash_ok', typeof reqLodash.chunk === 'function');
      pm.environment.set('require_moment_ok', typeof reqMoment === 'function');
    `;

    const result = await ScriptSandbox.runScript({
      scriptContent: script,
      stage: 'prerequest',
      environmentVars: {},
      collectionVars: {},
      localVars: {}
    });

    expect(result.error).to.be.undefined;
    expect(result.mutatedEnvironment['sum_val']).to.equal(30);
    expect(result.mutatedEnvironment['extracted_name']).to.equal('Altman User');
    expect(result.mutatedEnvironment['date_formatted']).to.equal('2026-10-28');
    expect(result.mutatedEnvironment['date_unix']).to.equal(1793188800);
    expect(result.mutatedEnvironment['math_max']).to.equal(42);
    expect(result.mutatedEnvironment['math_floor']).to.equal(4);
    expect(result.mutatedEnvironment['math_abs']).to.equal(123);
    expect(result.mutatedEnvironment['require_lodash_ok']).to.equal(true);
    expect(result.mutatedEnvironment['require_moment_ok']).to.equal(true);
  });

  it('should prevent access to sensitive Node process globals in sandbox', async () => {
    const script = `
      var procType = typeof process;
      pm.environment.set('process_type', procType);
    `;

    const result = await ScriptSandbox.runScript({
      scriptContent: script,
      stage: 'prerequest',
      environmentVars: {},
      collectionVars: {},
      localVars: {}
    });

    expect(result.mutatedEnvironment['process_type']).to.equal('undefined');
  });

  const base = { stage: 'prerequest' as const, environmentVars: {}, collectionVars: {}, localVars: {} };

  it('supports await and top-level await with timers', async () => {
    const r = await ScriptSandbox.runScript({ ...base, scriptContent: `
      await new Promise(res => setTimeout(res, 30));
      pm.environment.set('a', 'done');
    ` });
    expect(r.error).to.equal(undefined);
    expect(r.mutatedEnvironment['a']).to.equal('done');
  });

  it('exposes uuid and node:crypto', async () => {
    const r = await ScriptSandbox.runScript({ ...base, scriptContent: `
      const { v4, validate } = require('uuid');
      const c = require('node:crypto');
      pm.environment.set('ok', String(validate(v4()) && validate(uuid.v4()) && validate(crypto.randomUUID())));
      pm.environment.set('h', c.createHash('sha256').update('abc').digest('hex').slice(0, 8));
    ` });
    expect(r.error).to.equal(undefined);
    expect(r.mutatedEnvironment['ok']).to.equal('true');
    expect(r.mutatedEnvironment['h']).to.equal('ba7816bf');
  });

  it('logs async rejections as errors', async () => {
    const r = await ScriptSandbox.runScript({ ...base, scriptContent: `await Promise.reject(new Error('boom'));` });
    expect(r.error).to.equal('boom');
  });

  it('times out hung scripts', async () => {
    const r = await ScriptSandbox.runScript({ ...base, totalTimeoutMs: 100, scriptContent: `await new Promise(() => {});` });
    expect(r.error).to.include('timed out');
  });

  describe('pm.sendRequest', () => {
    let server: http.Server;
    let port: number;
    before(done => {
      server = http.createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ method: req.method, x: req.headers['x-test'] || null }));
      }).listen(0, '127.0.0.1', () => { port = (server.address() as any).port; done(); });
    });
    after(done => { server.close(done); });

    it('works with promise form', async () => {
      const r = await ScriptSandbox.runScript({ ...base, scriptContent: `
        const res = await pm.sendRequest({ url: 'http://127.0.0.1:${'$'}{port}/', method: 'POST', header: { 'X-Test': 'hi' } });
        pm.environment.set('x', res.json().x + ':' + res.code);
      `.replace('${port}', String(port)) });
      expect(r.error).to.equal(undefined);
      expect(r.mutatedEnvironment['x']).to.equal('hi:200');
    });

    it('works with callback form', async () => {
      const r = await ScriptSandbox.runScript({ ...base, scriptContent: `
        pm.sendRequest('http://127.0.0.1:${port}/', (err, res) => pm.environment.set('m', err ? 'err' : res.json().method));
      `.replace('${port}', String(port)) });
      expect(r.mutatedEnvironment['m']).to.equal('GET');
    });

    it('passes network errors to callback', async () => {
      const r = await ScriptSandbox.runScript({ ...base, scriptContent: `
        pm.sendRequest('http://127.0.0.1:1/', (err) => pm.environment.set('e', err ? 'err' : 'none'));
      ` });
      expect(r.mutatedEnvironment['e']).to.equal('err');
    });
  });
});

