/**
 * The HTTP API pieces of the runtime with a FAKE controller: no matter.js, no fabric,
 * no devices. One node (id = process id) with endpoint 1 and the OnOff cluster, whose
 * onOff value flips every FLIP_MS. For local end-to-end tests of getState and
 * stateChanges against a DDSR broker:
 *
 *   DDSR_BROKER=http://localhost:18887/ddsr/rest node --experimental-strip-types --no-warnings test/fake-runtime.ts
 *
 * Provider names are matter-test-<pid>:…, implementation ids matter-test:<pid>/1, so
 * nothing collides with the real runtime. Withdraws on SIGINT/SIGTERM.
 * Environment: DDSR_BROKER (required), HTTP_PORT (default 0 = any), FLIP_MS (default 2000).
 */
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { StateChange } from '../src/runtime/controller.ts';
import { DdsrRegistration, STATE_CHANGES, implementationId } from '../src/runtime/ddsr.ts';
import { loadModels } from '../src/runtime/model.ts';
import { StateEncoder, serveStateChanges, type StateSource } from '../src/runtime/state-changes.ts';

const modelDir = join(import.meta.dirname, '../model');
const models = loadModels(modelDir);
const onOff = models.byName.get('OnOff')!;
const nodeId = String(process.pid);
const prefix = 'matter-test';

const listeners = new Set<(c: StateChange) => void>();
const values: Record<string, unknown> = { onOff: false, globalSceneControl: true, onTime: 0, offWaitTime: 0, startUpOnOff: 0, clusterRevision: 6, featureMap: 1 };
const source: StateSource = {
  onStateChange: (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
  state: () => ({ ...values, online: true }),
};
setInterval(() => {
  values.onOff = !values.onOff;
  for (const l of listeners) l({ nodeId, endpoint: 1, cluster: 'OnOff' });
}, Number(process.env.FLIP_MS ?? 2000));

const encoder = new StateEncoder(modelDir);
const server = createServer((req, res) => {
  const parts = new URL(req.url!, 'http://x').pathname.split('/').filter(Boolean);
  if (req.method === 'GET' && parts.join('/') === `nodes/${nodeId}/1/OnOff`) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(source.state(nodeId, 1, onOff)));
  }
  if (req.method === 'GET' && parts.join('/') === `nodes/${nodeId}/1/OnOff/${STATE_CHANGES}`) {
    return serveStateChanges(req, res, { source, encoder, nodeId, endpoint: 1, cluster: onOff, subject: implementationId(nodeId, 1, prefix) });
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"error":"not found"}');
});
await new Promise<void>((r) => server.listen(Number(process.env.HTTP_PORT ?? 0), r));
const port = (server.address() as any).port;
console.log(`fake runtime: node ${nodeId}, http://localhost:${port}/nodes/${nodeId}/1/OnOff/${STATE_CHANGES}`);

const registration = new DdsrRegistration(modelDir, models.clusters, {
  broker: process.env.DDSR_BROKER!, advertisedHost: `http://localhost:${port}`,
  provider: `${prefix}-${process.pid}`, requestor: `${prefix}-${process.pid}`, idPrefix: prefix,
});
const result = await registration.publish([{
  nodeId, endpoint: 1, name: `Fake plug (${nodeId}/1)`, description: `OnOff on endpoint 1 of fake node ${nodeId}`,
  clusters: [models.byId.get(3)!, onOff], properties: { 'matter.nodeId': nodeId, 'matter.endpoint': '1' },
}]);
console.log(`registered ${implementationId(nodeId, 1, prefix)}: ${result.implementations} implementation(s), contracts ${result.contracts.join(', ')}`);

const stop = async (): Promise<void> => {
  await registration.withdraw();
  console.log('withdrawn');
  server.closeAllConnections();
  server.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
