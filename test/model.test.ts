import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { loadModels } from '../src/runtime/model.ts';
import { DdsrRegistration, offered } from '../src/runtime/ddsr.ts';

const modelDir = join(import.meta.dirname, '../model');
const models = loadModels(modelDir);

test('clusters are indexed by Matter id', () => {
  const onOff = models.byId.get(0x0006)!;
  assert.equal(onOff.name, 'OnOff');
  assert.equal(onOff.role, 'application');
  assert.equal(onOff.attributes.get(0)!.getName(), 'onOff');
  assert.equal(onOff.attributes.get(0xfffd)!.getName(), 'clusterRevision');
  assert.deepEqual([...onOff.commands.values()].map((c) => c.operation).sort(),
    ['off', 'offWithEffect', 'on', 'onWithRecallGlobalScene', 'onWithTimedOff', 'toggle']);
  assert.equal(models.byId.get(0x0402)!.name, 'TemperatureMeasurement');
  assert.equal(offered(models.byId.get(0x003e)!), false); // Operational Credentials is a utility cluster
});

test('contracts and implementations are built from the model', async () => {
  const posted: { path: string; body: string }[] = [];
  globalThis.fetch = (async (url: string, init: any) => { posted.push({ path: url, body: init.body }); return new Response('ok'); }) as any;
  const ddsr = new DdsrRegistration(modelDir, models.clusters, { broker: 'http://b', advertisedHost: 'http://h:8094', provider: 'matter-runtime', requestor: 'r' });
  const result = await ddsr.publish([{ nodeId: '2', endpoint: 1, name: 'Plug', description: 'd',
    clusters: [models.byId.get(3)!, models.byId.get(6)!], properties: { 'matter.nodeId': '2' } }]);
  assert.deepEqual(result.contracts, ['matter.OnOff']);
  const impl = posted.find((p) => p.path === 'http://b/implementations')!.body;
  assert.match(impl, /basePath="\/nodes\/2\/1"/);
  assert.match(impl, /path="\/OnOff\/toggle"/);
  assert.match(impl, /https:\/\/iwoms.org\/emf\/matter\/1.6.1\/clusters#\/\/onoff\/OnWithTimedOffCommand/);
  assert.doesNotMatch(impl, /clusters\.ecore#/);
});
