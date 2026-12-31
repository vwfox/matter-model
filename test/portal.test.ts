import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DdsrRegistration } from '../src/runtime/ddsr.ts';
import { loadModels } from '../src/runtime/model.ts';
import { Bearer, portalFromEnv } from '../src/runtime/portal.ts';

const modelDir = join(import.meta.dirname, '../model');
const models = loadModels(modelDir);

test('without DDSR_TOKEN_URI there is no portal access', () => {
  assert.equal(portalFromEnv({}), undefined);
});

test('the portal access reads its secret from the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'portal-'));
  writeFileSync(join(dir, 'secret'), 'geheim\n');
  const access = portalFromEnv({
    DDSR_TOKEN_URI: 'http://portal/token', DDSR_CLIENT_ID: 'app-matter-controller', DDSR_SECRET_FILE: join(dir, 'secret'),
    DDSR_ISSUER: 'http://portal/realm', DDSR_AUDIENCE: 'matter-controller',
  });
  assert.equal(access?.secret, 'geheim');
  assert.equal(access?.audience, 'matter-controller');
  assert.throws(() => portalFromEnv({ DDSR_TOKEN_URI: 'http://portal/token', DDSR_CLIENT_ID: 'x', DDSR_SECRET_FILE: join(dir, 'none') }), /no secret/);
});

test('in the portal: a token for the broker, a new one after 401, and the scheme in the implementation', async () => {
  const calls: { url: string; auth?: string; body?: string }[] = [];
  let tokens = 0;
  let refuseOnce = true;
  const fake = (async (url: string, init: any = {}) => {
    const auth = init.headers?.authorization;
    calls.push({ url, auth, body: init.body });
    if (url === 'http://portal/token') {
      tokens++;
      return Response.json({ access_token: `t${tokens}`, expires_in: 300 });
    }
    if (url === 'http://broker/models') return new Response('fp', { status: 200 });
    if (url === 'http://broker/implementations' && refuseOnce) {
      refuseOnce = false;
      return new Response('expired', { status: 401 });
    }
    return new Response('ok');
  }) as any;
  const original = globalThis.fetch;
  globalThis.fetch = fake;
  try {
    const access = { tokenUri: 'http://portal/token', clientId: 'app-matter-controller', secret: 'geheim', issuer: 'http://portal/realm', audience: 'matter-controller' };
    const registration = new DdsrRegistration(modelDir, models.clusters, {
      broker: 'http://broker', advertisedHost: 'http://portal/api/matter-controller/api', provider: 'app-matter-controller', requestor: 'app-matter-controller',
      bearer: new Bearer(access, fake), issuer: access.issuer, audience: access.audience,
    });
    await registration.publish([{
      nodeId: '1', endpoint: 1, name: 'Plug (1/1)', description: 'OnOff', clusters: [models.byId.get(0x0006)!], properties: {},
    }]);
    const broker = calls.filter((c) => c.url.startsWith('http://broker/'));
    assert.ok(broker.every((c) => c.auth?.startsWith('Bearer t')), 'every call to the broker carries a token');
    assert.equal(tokens, 2, 'the 401 fetched a second token');
    const implementation = calls.filter((c) => c.url === 'http://broker/implementations').at(-1)!;
    assert.equal(implementation.auth, 'Bearer t2');
    assert.match(implementation.body!, /BearerTokenScheme/);
    assert.match(implementation.body!, /issuer="http:\/\/portal\/realm"/);
    assert.match(implementation.body!, /audiences="matter-controller"/);
    assert.match(implementation.body!, /host="http:\/\/portal\/api\/matter-controller\/api"/);
    assert.match(implementation.body!, /name="app-matter-controller:1\/1"/);
    const tags = await registration.brokerFetch('/tags/requests');
    assert.equal(tags.status, 200);
    assert.equal(calls.at(-1)!.auth, 'Bearer t2');
  } finally {
    globalThis.fetch = original;
  }
});

test('without the specification models the runtime says what to copy where', () => {
  const empty = mkdtempSync(join(tmpdir(), 'spec-'));
  assert.throws(() => loadModels(modelDir, empty), /types\.ecore is missing: copy types\.ecore and clusters\.ecore/);
  assert.ok(loadModels(modelDir, modelDir).byId.size > 0);
});
