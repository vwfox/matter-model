/**
 * Matter runtime: takes over the fabric of the matter.js shell (same store, same
 * controller credentials), keeps all commissioned nodes connected and subscribed
 * and serves them over a small HTTP API; registers them with DDSR.
 *
 *   GET  /health                                           liveness and peer count
 *   GET  /nodes                                            all nodes: name, online, endpoints and their clusters
 *   GET  /nodes/<node>                                     one node with the state of all its clusters
 *   GET  /nodes/<node>/<endpoint>                          state of all clusters of one endpoint
 *   GET  /nodes/<node>/<endpoint>/<Cluster>                state of one cluster (DDSR getState)
 *   GET  /nodes/<node>/<endpoint>/<Cluster>/stateChanges   every change of that state as Server-Sent Events
 *                                                          (DDSR BROADCAST stateChanges, see state-changes.ts)
 *   POST /nodes/<node>/<endpoint>/<Cluster>/<command>      invoke a command; JSON body = the command fields,
 *                                                          or {"request": {...}} as DDSR consumers send it
 *   POST /nodes/<node>/commissioning-window                open an enhanced commissioning window for another
 *                                                          admin (multi-admin), body {"seconds": 900}; returns
 *                                                          manual and QR pairing code
 *   GET  /                                                 the page to commission devices (ui.ts)
 *   POST /commission                                       commission a new device: body {"code": "<11 digits or MT:...>",
 *                                                          "wifiSsid"?, "wifiPassword"?}; 202, it runs in the background
 *   GET  /commission                                       state of the last commissioning (idle, running, done, failed)
 *   GET  /commission/next-node-id                          the node id for a split commissioning
 *   POST /commission/complete                              split commissioning: another commissioner of this fabric (a laptop
 *                                                          with its Bluetooth adapter) did the first part and hands off; body
 *                                                          {"nodeId", "discoveryData"?, "sessionParameters"?, "tags"?}; answers
 *                                                          when the node is connected and CommissioningComplete is sent
 *   GET  /nodes/<node>/tags                                the DDSR tags of the node and its endpoints: asked for, and what
 *                                                          the broker's tag service made of them (carried, requested)
 *   PUT  /nodes/<node>/tags, PUT /nodes/<node>/<ep>/tags   set the tags of a node (all endpoints) or the extra tags of one
 *                                                          endpoint, body {"tags": ["haus/eg/flur"]}; registers again
 *
 * Responses for one node carry the header X-DDSR-Online (true|false), getState answers also
 * the field "online": values come from the node cache and stay readable while the node is offline.
 *
 * <node> is the Matter node id, <Cluster> the cluster name of the model (OnOff,
 * TemperatureMeasurement), <command> the operation name (toggle, on, off).
 *
 * The matter.js store has a lock, but the lock does not work across containers:
 * the matter.js shell must not run while this runtime runs.
 *
 * Environment:
 *   MATTER_STORAGE   storage directory of the shell     (default /root/.matter)
 *   MATTER_STORE_ID  store / controller node id         (default shell-0)
 *   MATTER_NET_IF    mDNS interface                     (default eth0.60)
 *   MATTER_LOG_LEVEL matter.js log level                (default info)
 *   MODEL_DIR        model directory                    (default ../../model)
 *   MATTER_SPEC_DIR  where types.ecore and clusters.ecore of emf.matter lie (default MODEL_DIR; not in the image, CSA licence)
 *   HTTP_PORT        default 8094
 *   DDSR_BROKER      broker REST root; when set, the devices are registered there
 *   DDSR_ADVERTISE   base URL consumers use to reach this API (default http://<first non-local IPv4>:HTTP_PORT)
 *   DDSR_TOKEN_URI … in the portal: the token of the application's own client, see portal.ts
 *   BLE_HCI          HCI adapter id for commissioning over BLE (the shell: 1); unset: no BLE, only devices on the IP network
 *   DDSR_TAGS_FILE   the tags of the nodes (default <dir of MATTER_STORAGE>/ddsr-tags.json, on the Pi /opt/matter-shell)
 *   THREAD_DATASET   Thread operational dataset (hex) for new Thread devices; default: the one the shell stored
 *                          (<MATTER_STORAGE>/<MATTER_STORE_ID>/Node.ThreadOperationalDataset, set with
 *                          "config thread-credentials")
 */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { Logger, Seconds, type ClientNode, type Endpoint } from '@matter/main';
import { MatterController, pairingOptions, type CommissionNetworks } from './controller.ts';
import { Bearer, portalFromEnv } from './portal.ts';
import { DdsrRegistration, STATE_CHANGES, implementationId, offered, type OfferedEndpoint } from './ddsr.ts';
import { loadModels, type ClusterInfo } from './model.ts';
import { StateEncoder, serveStateChanges, type StateSource } from './state-changes.ts';
import { COMMISSION_PAGE } from './ui.ts';
import { TagStore, tagPaths } from './tags.ts';

const root = new URL('../..', import.meta.url).pathname;
// an empty value (a package setting left blank) counts as unset
const env = (key: string, fallback: string): string => process.env[key] || fallback;
const modelDir = env('MODEL_DIR', join(root, 'model'));
const port = Number(env('HTTP_PORT', '8094'));
Logger.level = env('MATTER_LOG_LEVEL', 'info');

let started = Date.now();
// the Matter specification's models are not in the image: MATTER_SPEC_DIR names where they lie
const specDir = env('MATTER_SPEC_DIR', modelDir);
const models = loadModels(modelDir, specDir);

// in the portal: the application's own client names the provider and signs the calls to the broker
const access = portalFromEnv();
const providerName = access?.clientId ?? 'matter-runtime';
/** A call to the broker, with the token in the portal. */
const brokerFetch = (path: string): Promise<Response> => registration
  ? registration.brokerFetch(path)
  : fetch(`${process.env.DDSR_BROKER}${path}`);
console.log(`model loaded in ${Date.now() - started} ms: ${models.byId.size} clusters`);

const controller = new MatterController(models);
controller.onChange = (where, value) => console.log(`${where} = ${JSON.stringify(value)}`);
started = Date.now();
const storagePath = env('MATTER_STORAGE', '/root/.matter');
const storeId = env('MATTER_STORE_ID', 'shell-0');
const bleHci = process.env.BLE_HCI || undefined;
const tagStore = new TagStore(env('DDSR_TAGS_FILE', join(dirname(storagePath), 'ddsr-tags.json')));
await controller.start({
  storagePath, storeId,
  // set but empty: no interface of its own (all of them)
  netInterface: (process.env.MATTER_NET_IF ?? 'eth0.60') || undefined,
  bleHciId: bleHci !== undefined && bleHci !== '' ? Number(bleHci) : undefined,
});
console.log(`controller started in ${Date.now() - started} ms: ${controller.peers.length} commissioned nodes`);

/** Values of the root endpoint's BasicInformation cluster (by model name). */
function basicInformation(peer: ClientNode): Record<string, unknown> {
  const rootEndpoint = controller.endpoints(peer).find((e) => e.number === 0);
  const cluster = models.byName.get('BasicInformation');
  if (!rootEndpoint || !cluster) return {};
  try { return controller.state(rootEndpoint, cluster); } catch { return {}; }
}

function nodeName(peer: ClientNode): string {
  const info = basicInformation(peer);
  return String(info.nodeLabel || info.productName || info.productLabel || `node ${controller.nodeIdOf(peer)}`);
}

function summary(peer: ClientNode): Record<string, unknown> {
  const info = basicInformation(peer);
  return {
    nodeId: controller.nodeIdOf(peer),
    name: nodeName(peer),
    vendorName: info.vendorName, productName: info.productName, serialNumber: info.serialNumber,
    online: peer.lifecycle.isOnline,
    tags: tagStore.get(controller.nodeIdOf(peer)),
    endpoints: Object.fromEntries(controller.endpoints(peer).map((e) => [e.number, controller.clusters(e).map((c) => c.name)])),
  };
}

function endpointState(endpoint: Endpoint): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const cluster of controller.clusters(endpoint)) {
    try { out[cluster.name] = controller.state(endpoint, cluster); } catch (e) { out[cluster.name] = { error: (e as Error).message }; }
  }
  return out;
}

function findEndpoint(nodeId: string, endpointNumber: string): { peer: ClientNode; endpoint: Endpoint } {
  const peer = controller.peer(nodeId);
  if (!peer) throw new HttpError(404, `unknown node ${nodeId}`);
  const endpoint = controller.endpoints(peer).find((e) => String(e.number) === endpointNumber);
  if (!endpoint) throw new HttpError(404, `node ${nodeId} has no endpoint ${endpointNumber}`);
  return { peer, endpoint };
}

function findCluster(endpoint: Endpoint, name: string): ClusterInfo {
  const cluster = controller.clusters(endpoint).find((c) => c.name === name);
  if (!cluster) throw new HttpError(404, `endpoint ${endpoint.number} has no cluster ${name}`);
  return cluster;
}

/** stateChanges reads the same state as getState, and hears the controller's changes. */
const stateEncoder = new StateEncoder(modelDir);
const stateSource: StateSource = {
  onStateChange: (listener) => controller.onStateChange(listener),
  state: (nodeId, endpointNumber, cluster) => {
    const { peer, endpoint } = findEndpoint(nodeId, String(endpointNumber));
    return { ...controller.state(endpoint, findCluster(endpoint, cluster.name)), online: peer.lifecycle.isOnline };
  },
};

/** A value the shell stored in its store (a file per key, JSON). */
function storeValue(key: string): unknown {
  try { return JSON.parse(readFileSync(join(storagePath, storeId, key), 'utf8')); } catch { return undefined; }
}

/** The Thread network for new Thread devices: the environment, else the dataset the shell stored. */
function threadNetwork(): CommissionNetworks['thread'] {
  const dataset = process.env.THREAD_DATASET || storeValue('Node.ThreadOperationalDataset');
  if (typeof dataset !== 'string' || !dataset) return undefined;
  const name = storeValue('Node.ThreadName');
  return { operationalDataset: dataset, ...(typeof name === 'string' && name ? { networkName: name } : {}) };
}

/** The last commissioning; one at a time. */
interface Commissioning {
  state: 'idle' | 'running' | 'done' | 'failed';
  started?: string; ended?: string; message?: string; nodeId?: string; name?: string;
}
let commissioning: Commissioning = { state: 'idle' };

function startCommissioning(body: any): Commissioning {
  if (commissioning.state === 'running') throw new HttpError(409, 'a commissioning is already running');
  const code = String(body?.code ?? '').trim();
  if (!code) throw new HttpError(400, 'the pairing code is missing');
  const wifiSsid = String(body?.wifiSsid ?? '').trim();
  const networks: CommissionNetworks = {
    thread: threadNetwork(),
    ...(wifiSsid ? { wifi: { wifiSsid, wifiCredentials: String(body?.wifiPassword ?? '') } } : {}),
  };
  let tags: string[];
  try { pairingOptions(code); tags = tagPaths(body?.tags); } catch (error) { throw new HttpError(400, (error as Error).message); }
  commissioning = {
    state: 'running', started: new Date().toISOString(),
    message: `searching the device${bleHci ? ' (IP network and Bluetooth)' : ' (IP network only, Bluetooth is off)'} …`,
  };
  console.log(`commissioning: start (${networks.thread ? 'Thread dataset' : 'no Thread dataset'}${networks.wifi ? ', WiFi' : ''}, BLE ${bleHci ?? 'off'})`);
  const run = commissioning;
  controller.commission(code, networks)
    .then((peer) => {
      run.state = 'done'; run.ended = new Date().toISOString();
      run.nodeId = controller.nodeIdOf(peer); run.name = nodeName(peer);
      run.message = `commissioned as node ${run.nodeId}; it is registered with DDSR when its endpoints are known`;
      if (tags.length) tagStore.set(run.nodeId, tags);
      console.log(`commissioning: node ${run.nodeId} (${run.name}) commissioned`);
      publishDdsr();
    })
    .catch((error) => {
      run.state = 'failed'; run.ended = new Date().toISOString();
      run.message = (error as Error).message;
      console.warn(`commissioning failed: ${run.message}`);
    });
  return commissioning;
}

/** What the broker's tag service made of the tags of one node: per endpoint carried (with origin) and requested. */
async function tagStatus(nodeId: string): Promise<Record<string, unknown>> {
  const peer = controller.peer(nodeId);
  if (!peer) throw new HttpError(404, `unknown node ${nodeId}`);
  const broker = process.env.DDSR_BROKER;
  const requests = broker ? await brokerFetch('/tags/requests').then((r) => (r.ok ? r.text() : '')).catch(() => '') : '';
  const endpoints: Record<string, unknown> = {};
  for (const endpoint of controller.endpoints(peer)) {
    const clusters = controller.clusters(endpoint).filter(offered);
    if (!clusters.length) continue;
    // the tag service keys an implementation by provider and contract; all contracts of the endpoint carry the same tags
    const key = `${providerName}:${nodeId}/${endpoint.number}/matter.${clusters[0].name}`;
    let carried: { path: string; origin: string }[] | undefined;
    if (broker) {
      const xml = await brokerFetch(`/tags/of?kind=implementation&key=${encodeURIComponent(key)}`).then((r) => (r.ok ? r.text() : '')).catch(() => '');
      if (xml) carried = [...xml.matchAll(/<tags\b([^>]*)\/?>/g)].map((m) => ({
        path: /\spath="([^"]*)"/.exec(m[1])?.[1] ?? '', origin: /\sorigin="([^"]*)"/.exec(m[1])?.[1] ?? 'SOURCE',
      })).filter((t) => t.path);
    }
    const requested = [...requests.matchAll(/<requests\b([^>]*)>([\s\S]*?)<\/requests>/g)]
      .filter((m) => m[2].includes(`key="${key}"`)).map((m) => /\spath="([^"]*)"/.exec(m[1])?.[1] ?? '').filter(Boolean);
    endpoints[endpoint.number] = {
      own: tagStore.get(`${nodeId}/${endpoint.number}`), asked: tagStore.ofEndpoint(nodeId, endpoint.number),
      carried, requested: [...new Set(requested)], key,
    };
  }
  return { nodeId, tags: tagStore.get(nodeId), endpoints, broker: !!broker };
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const server = createServer(async (req, res) => {
  // Browsers (e.g. the DDSR UI) call this API from another origin.
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET, POST, PUT, OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type');
  res.setHeader('access-control-expose-headers', 'x-ddsr-online');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  const reply = (status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 1));
  };
  try {
    const parts = decodeURIComponent(new URL(req.url!, 'http://x').pathname).split('/').filter(Boolean);
    let body: any = {};
    if (req.method === 'POST' || req.method === 'PUT') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString() || '{}') : {};
    }
    if (req.method === 'GET' && parts.length === 0) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(COMMISSION_PAGE);
      return;
    }
    if (parts[0] === 'commission' && parts[1] === 'next-node-id' && req.method === 'GET') {
      return reply(200, { nodeId: controller.nextNodeId() });
    }
    if (parts[0] === 'commission' && parts[1] === 'complete' && req.method === 'POST') {
      if (commissioning.state === 'running') throw new HttpError(409, 'a commissioning is already running');
      const nodeId = String(body?.nodeId ?? '');
      let tags: string[];
      try { tags = tagPaths(body?.tags); } catch (error) { throw new HttpError(400, (error as Error).message); }
      commissioning = { state: 'running', started: new Date().toISOString(), message: `completing node ${nodeId} (split commissioning) …` };
      const run = commissioning;
      console.log(`commissioning: complete node ${nodeId} (split, handed off by ${req.socket.remoteAddress})`);
      try {
        const peer = await controller.completeCommissioning(nodeId, body?.discoveryData, body?.sessionParameters);
        run.state = 'done'; run.ended = new Date().toISOString(); run.nodeId = controller.nodeIdOf(peer); run.name = nodeName(peer);
        run.message = `commissioned as node ${run.nodeId} (split commissioning)`;
        if (tags.length) tagStore.set(run.nodeId, tags);
        console.log(`commissioning: node ${run.nodeId} (${run.name}) completed`);
        publishDdsr();
        return reply(200, run);
      } catch (error) {
        run.state = 'failed'; run.ended = new Date().toISOString(); run.message = (error as Error).message;
        console.warn(`commissioning (split) failed: ${run.message}`);
        throw new HttpError(500, run.message);
      }
    }
    if (parts[0] === 'commission' && parts.length === 1) {
      if (req.method === 'GET') return reply(200, { ...commissioning, ble: !!bleHci, thread: !!threadNetwork() });
      if (req.method === 'POST') return reply(202, startCommissioning(body));
    }
    if (req.method === 'GET' && parts[0] === 'health') {
      return reply(200, { ok: true, nodes: controller.peers.length, online: controller.peers.filter((p) => p.lifecycle.isOnline).length });
    }
    if (parts[0] !== 'nodes') return reply(404, { error: 'not found' });
    // Reachability of the node, for consumers that show cached values (X-DDSR-Online: true|false).
    const addressed = parts[1] ? controller.peer(parts[1]) : undefined;
    if (addressed) res.setHeader('x-ddsr-online', String(addressed.lifecycle.isOnline));
    if (req.method === 'GET' && parts.length === 1) return reply(200, controller.peers.map(summary));
    if (req.method === 'GET' && parts.length === 2) {
      const peer = controller.peer(parts[1]);
      if (!peer) throw new HttpError(404, `unknown node ${parts[1]}`);
      return reply(200, { ...summary(peer), state: Object.fromEntries(controller.endpoints(peer).map((e) => [e.number, endpointState(e)])) });
    }
    if (parts[parts.length - 1] === 'tags' && (parts.length === 3 || parts.length === 4)) {
      const nodeId = parts[1];
      if (!controller.peer(nodeId)) throw new HttpError(404, `unknown node ${nodeId}`);
      if (parts.length === 4) findEndpoint(nodeId, parts[2]);
      if (req.method === 'GET' && parts.length === 3) return reply(200, await tagStatus(nodeId));
      if (req.method === 'PUT') {
        let tags: string[];
        try { tags = tagPaths(body?.tags); } catch (error) { throw new HttpError(400, (error as Error).message); }
        tagStore.set(parts.length === 3 ? nodeId : `${nodeId}/${parts[2]}`, tags);
        console.log(`tags of ${parts.slice(1, -1).join('/')}: ${tags.join(', ') || '(none)'}`);
        publishDdsr();
        return reply(200, { tags });
      }
    }
    if (req.method === 'POST' && parts.length === 3 && parts[2] === 'commissioning-window') {
      const peer = controller.peer(parts[1]);
      if (!peer) throw new HttpError(404, `unknown node ${parts[1]}`);
      const seconds = Math.max(180, Math.min(900, Math.round(Number(body?.seconds ?? 900))));
      const window = await peer.openEnhancedCommissioningWindow(Seconds(seconds));
      console.log(`node ${parts[1]}: commissioning window open for ${seconds} s`);
      return reply(200, {
        manualPairingCode: window.manualPairingCode, qrPairingCode: window.qrPairingCode,
        discriminator: window.discriminator, vendorId: window.vendorId, productId: window.productId, seconds,
      });
    }
    const { endpoint } = findEndpoint(parts[1], parts[2]);
    if (req.method === 'GET' && parts.length === 3) return reply(200, endpointState(endpoint));
    const cluster = findCluster(endpoint, parts[3]);
    // getState: the cluster state plus the reachability of the node, like other runtimes' "online".
    if (req.method === 'GET' && parts.length === 4) return reply(200, { ...controller.state(endpoint, cluster), online: addressed!.lifecycle.isOnline });
    if (req.method === 'GET' && parts.length === 5 && parts[4] === STATE_CHANGES) {
      return serveStateChanges(req, res, {
        source: stateSource, encoder: stateEncoder, nodeId: parts[1], endpoint: endpoint.number, cluster,
        subject: implementationId(parts[1], endpoint.number),
      });
    }
    if (req.method === 'POST' && parts.length === 5) {
      const command = [...cluster.commands.values()].find((c) => c.operation === parts[4]);
      if (!command) throw new HttpError(404, `${cluster.name} has no command ${parts[4]}`);
      // DDSR consumers send the parameter "request"; the UI sends it as a JSON string.
      let request = body?.request ?? body;
      if (typeof request === 'string') request = request.trim() ? JSON.parse(request) : {};
      const response = await controller.invoke(endpoint, cluster, command, request ?? {});
      return reply(200, { ok: true, response, state: controller.state(endpoint, cluster) });
    }
    reply(404, { error: 'not found' });
  } catch (error) {
    reply(error instanceof HttpError ? error.status : 500, { error: (error as Error).message });
  }
});
server.listen(port, () => console.log(`HTTP API on port ${port}`));

// DDSR: register once the API answers; withdraw before it goes down.
let registration: DdsrRegistration | null = null;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let publishing: Promise<void> = Promise.resolve();
let lastPublished = '';
if (process.env.DDSR_BROKER) {
  if (access) console.log(`DDSR: registering as client ${access.clientId} at ${process.env.DDSR_BROKER}`);
  const ip = Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address ?? 'localhost';
  registration = new DdsrRegistration(modelDir, models.clusters, {
    broker: process.env.DDSR_BROKER, advertisedHost: env('DDSR_ADVERTISE', `http://${ip}:${port}`),
    provider: providerName, requestor: providerName, specDir,
    bearer: new Bearer(access), issuer: access?.issuer, audience: access?.audience,
  });
}

/** Endpoints with at least one offered cluster; their names come from BasicInformation. */
function offeredEndpoints(): OfferedEndpoint[] {
  const out: OfferedEndpoint[] = [];
  for (const peer of controller.peers) {
    const info = basicInformation(peer);
    const nodeId = controller.nodeIdOf(peer);
    for (const endpoint of controller.endpoints(peer)) {
      const clusters = controller.clusters(endpoint).filter(offered);
      if (!clusters.length) continue;
      out.push({
        nodeId, endpoint: endpoint.number,
        name: `${nodeName(peer)} (${nodeId}/${endpoint.number})`,
        description: `${clusters.map((c) => c.name).join(', ')} on endpoint ${endpoint.number} of Matter node ${nodeId}`,
        clusters,
        tags: tagStore.ofEndpoint(nodeId, endpoint.number),
        properties: Object.fromEntries(Object.entries({
          'matter.nodeId': nodeId, 'matter.endpoint': String(endpoint.number),
          'matter.vendorName': info.vendorName, 'matter.productName': info.productName, 'matter.serialNumber': info.serialNumber,
        }).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [k, String(v)])),
      });
    }
  }
  return out;
}

// Publishes what is known; called again when the set of endpoints changed (a node
// came online for the first time after a restart). Runs are queued, the broker may
// come up later: retry until it takes them.
function publishDdsr(force = false): void {
  if (!registration) return;
  const endpoints = offeredEndpoints();
  const key = JSON.stringify(endpoints.map((e) => [e.nodeId, e.endpoint, e.name, e.clusters.map((c) => c.id), e.tags]));
  if (!force && key === lastPublished) return;
  lastPublished = key;
  clearTimeout(retryTimer);
  publishing = publishing.then(() => registration!.publish(endpoints)
    .then((r) => console.log(`DDSR: ${r.implementations} implementations registered, contracts ${r.contracts.join(', ')}`))
    .catch((e) => {
      console.warn(`DDSR registration failed, retrying in 30 s: ${(e as Error).message}`);
      lastPublished = '';
      retryTimer = setTimeout(() => publishDdsr(true), 30000);
    }));
}
publishDdsr(true);
// Endpoint structure and names come from the node cache, which a connect may complete later.
setInterval(() => publishDdsr(), 60000).unref();

const shutdown = async (): Promise<void> => {
  await registration?.withdraw().catch(() => {});
  server.close();
  await controller.stop().catch(() => {});
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
