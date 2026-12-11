import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { loadModels } from '../src/runtime/model.ts';
import { DdsrRegistration } from '../src/runtime/ddsr.ts';
import { StateEncoder, frame, serveStateChanges, type StateSource } from '../src/runtime/state-changes.ts';
import type { StateChange } from '../src/runtime/controller.ts';

const modelDir = join(import.meta.dirname, '../model');
const models = loadModels(modelDir);
const onOff = models.byId.get(0x0006)!;

test('the contract has stateChanges: BROADCAST, DISCARD_OLDEST, no parameters; the REST flavor is a GET', async () => {
  const posted: { path: string; body: string }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => { posted.push({ path: url, body: init.body }); return new Response('ok'); }) as any;
  const ddsr = new DdsrRegistration(modelDir, models.clusters, { broker: 'http://b', advertisedHost: 'http://h:8094', provider: 'p', requestor: 'r', idPrefix: 'matter-test' });
  try {
    await ddsr.publish([{ nodeId: '2', endpoint: 1, name: 'Plug', description: 'd', clusters: [onOff], properties: {} }]);
  } finally {
    globalThis.fetch = realFetch;
  }
  const contract = posted.find((p) => p.path === 'http://b/catalog')!.body;
  const op = contract.match(/<operations name="stateChanges"[\s\S]*?<\/operations>/)?.[0];
  assert.ok(op, 'stateChanges is in the contract');
  assert.doesNotMatch(op!, /<parameters/);
  const returnValue = op!.match(/<returnValue[^>]*>/)![0];
  assert.match(returnValue, /delivery="BROADCAST"/);
  assert.match(returnValue, /overflow="DISCARD_OLDEST"/);
  assert.match(returnValue, /upperBound="-1"/);
  assert.match(op!, /href="https:\/\/iwoms.org\/emf\/matter\/1.6.1\/clusters#\/\/onoff\/OnOffCluster"/);
  // getState and the commands did not change
  assert.match(contract, /<operations name="getState"/);
  assert.doesNotMatch(contract.match(/<operations name="getState"[\s\S]*?<\/operations>/)![0], /delivery=/);
  const impl = posted.find((p) => p.path === 'http://b/implementations')!.body;
  assert.match(impl, /implementationId="matter-test:2\/1"/);
  const flavor = impl.match(/<operationFlavors[^>]*name="matter.OnOff.stateChanges"[^>]*>/)![0];
  assert.match(flavor, /path="\/OnOff\/stateChanges"/);
  assert.match(flavor, /method="GET"/);
  assert.match(flavor, /produces="application\/xml"/);
  assert.match(impl, /name="matter.OnOff.toggle"[^>]*method="POST"|method="POST"[^>]*name="matter.OnOff.toggle"/);
});

test('a state becomes a ServiceInvocationResult with the cluster object', () => {
  const encoder = new StateEncoder(modelDir);
  const xml = encoder.result(onOff, { onOff: true, onTime: 5, startUpOnOff: 1, unknownKey: 3, clusterRevision: 6 });
  assert.match(xml, /<services:ServiceInvocationResult/);
  assert.match(xml, /<value xsi:type="services:EObjectProperty" name="result">/);
  assert.match(xml, /<value xsi:type="onoff:OnOffCluster"[^>]* onOff="true"/);
  assert.match(xml, /onTime="5"/);
  assert.match(xml, /startUpOnOff="On"/);
  assert.match(xml, /clusterRevision="6"/);
  assert.doesNotMatch(xml, /unknownKey/);
  const message = JSON.parse(encoder.message(onOff, 'matter:2/1', { onOff: false, online: true }));
  assert.equal(message.specversion, '1.0');
  assert.equal(message.type, 'org.eclipse.fennec.services.broadcast');
  assert.equal(message.datacontenttype, 'application/xml');
  assert.equal(message.dataschema, 'http://eclipse.org/fennec/services/1.0');
  assert.equal(message.subject, 'matter:2/1');
  assert.equal(message.online, true);
  assert.match(message.data, /onOff="false"/);
});

test('frames are the SSE events of rest-streams.ts', () => {
  assert.equal(frame('value', 'a\nb'), 'event: value\ndata: a\ndata: b\n\n');
  assert.equal(frame('end'), 'event: end\ndata:\n\n');
});

/** A controller without a fabric: one node 2, endpoint 1, OnOff. */
class FakeSource implements StateSource {
  listeners = new Set<(c: StateChange) => void>();
  values: Record<string, unknown> = { onOff: false, clusterRevision: 6 };
  online = true;
  onStateChange(listener: (c: StateChange) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  state(): Record<string, unknown> { return { ...this.values, online: this.online }; }
  emit(change: StateChange): void { for (const l of this.listeners) l(change); }
}

async function withServer(source: FakeSource, run: (url: string, server: Server) => Promise<void>): Promise<void> {
  const encoder = new StateEncoder(modelDir);
  const server = createServer((req, res) => serveStateChanges(req, res, {
    source, encoder, nodeId: '2', endpoint: 1, cluster: onOff, subject: 'matter:2/1', coalesceMs: 30, keepaliveMs: 100,
  }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    await run(`http://127.0.0.1:${(server.address() as any).port}/nodes/2/1/OnOff/stateChanges`, server);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

/** Reads SSE events (and comments) from a fetch body. */
async function* events(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
  const decoder = new TextDecoder();
  let pending = '';
  for await (const chunk of body as any) {
    pending += decoder.decode(chunk, { stream: true });
    let end: number;
    while ((end = pending.indexOf('\n\n')) >= 0) {
      const block = pending.slice(0, end);
      pending = pending.slice(end + 2);
      if (block.startsWith(':')) { yield { event: 'comment', data: block }; continue; }
      const event = block.match(/^event: (.*)$/m)?.[1] ?? 'message';
      const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.replace(/^data: ?/, '')).join('\n');
      yield { event, data };
    }
  }
}

test('the SSE handler sends the state at once, after a change (coalesced), and keepalives', async () => {
  const source = new FakeSource();
  await withServer(source, async (url) => {
    const controller = new AbortController();
    const response = await fetch(url, { headers: { accept: 'text/event-stream' }, signal: controller.signal });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    const it = events(response.body!);
    const first = (await it.next()).value!;
    assert.equal(first.event, 'value');
    const m1 = JSON.parse(first.data);
    assert.equal(m1.type, 'org.eclipse.fennec.services.broadcast');
    assert.match(m1.data, /onOff="false"/);
    assert.equal(m1.online, true);

    // a burst of three changes is one value
    source.values = { ...source.values, onOff: true };
    source.emit({ nodeId: '2', endpoint: 1, cluster: 'OnOff' });
    source.emit({ nodeId: '2', endpoint: 1, cluster: 'OnOff' });
    source.emit({ nodeId: '2', endpoint: 1, cluster: 'OnOff' });
    // changes of other clusters, endpoints and nodes are not sent
    source.emit({ nodeId: '2', endpoint: 1, cluster: 'LevelControl' });
    source.emit({ nodeId: '2', endpoint: 2, cluster: 'OnOff' });
    source.emit({ nodeId: '3' });
    let next = (await it.next()).value!;
    while (next.event === 'comment') next = (await it.next()).value!;
    assert.match(JSON.parse(next.data).data, /onOff="true"/);

    // offline: a node change without endpoint and cluster
    source.online = false;
    source.emit({ nodeId: '2' });
    const seen: string[] = [];
    let offline;
    for (;;) {
      const e = (await it.next()).value!;
      seen.push(e.event);
      if (e.event === 'value') { offline = JSON.parse(e.data); break; }
    }
    assert.equal(offline.online, false);
    // nothing but the one value per burst came between
    assert.ok(seen.every((e) => e === 'comment' || e === 'value'));

    // keepalive comments come while nothing changes
    const e = (await it.next()).value!;
    assert.equal(e.event, 'comment');
    assert.equal(e.data, ': keepalive');

    assert.equal(source.listeners.size, 1);
    controller.abort();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(source.listeners.size, 0, 'the listener is removed when the receiver goes');
  });
});

test('format=json sends the getState JSON', async () => {
  const source = new FakeSource();
  await withServer(source, async (url) => {
    const controller = new AbortController();
    const response = await fetch(`${url}?format=json`, { signal: controller.signal });
    const first = (await events(response.body!).next()).value!;
    assert.deepEqual(JSON.parse(first.data), { onOff: false, clusterRevision: 6, online: true });
    controller.abort();
  });
});
