/**
 * The DDSR operation stateChanges of every cluster contract: a BROADCAST of the
 * whole cluster state of one node endpoint, served over REST as Server-Sent Events
 * in the wire format of emf.services (docs/WIRE_FORMAT.md, "A stream over REST",
 * the same frames as rest-streams.ts of the DDSR TypeScript client):
 *
 *   event: value
 *   data: {"specversion":"1.0","id":"…","source":"/provider/matter.OnOff","type":"org.eclipse.fennec.services.broadcast",
 *          "datacontenttype":"application/xml","dataschema":"http://eclipse.org/fennec/services/1.0",
 *          "subject":"matter:2/1","time":"…","online":true,"data":"<?xml …?><services:ServiceInvocationResult …>"}
 *
 * The data of a value event is one CloudEvent in structured mode (one line of JSON);
 * its data is a ServiceInvocationResult (XMI) whose EObjectProperty "result" contains
 * the cluster object (e.g. onoff:OnOffCluster) with the current attribute values.
 * The reachability of the node travels as the CloudEvents extension attribute
 * "online" (the cluster EClass has no feature for it).
 *
 * Every open connection is one receiver. A receiver gets the current state when it
 * connects and then the whole state after each change; bursts are coalesced. When
 * the connection does not take data (the socket buffer is full), only the latest
 * state is kept: DISCARD_OLDEST with a buffer of one value. A ": keepalive" comment
 * goes out every 10 s. The stream has no end: the receiver closes it.
 *
 * With the query parameter format=json the data of a value event is the getState
 * JSON instead (plain JSON, not DDSR; for curl and debugging).
 */
import {
  EResourceSetImpl, URI, XMIResourceFactory,
  type EClass, type EObject, type EPackage, type EStructuralFeature,
} from '@emfts/core';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { StateChange } from './controller.ts';
import type { ClusterInfo } from './model.ts';

export const CE_TYPE_BROADCAST = 'org.eclipse.fennec.services.broadcast';
export const STREAM_MEDIA_TYPE = 'text/event-stream';

/** What the SSE handler needs from the runtime (the MatterController in main.ts, a fake in tests). */
export interface StateSource {
  onStateChange(listener: (change: StateChange) => void): () => void;
  /** The getState answer: the cluster state plus "online". Throws when the endpoint or cluster is gone. */
  state(nodeId: string, endpoint: number, cluster: ClusterInfo): Record<string, unknown>;
}

/** One SSE event: its name and its data, one "data:" line per line (as rest-streams.ts frame()). */
export function frame(event: string, data?: string): string {
  if (!data) return `event: ${event}\ndata:\n\n`;
  const lines = data.replace(/\r\n?/g, '\n').split('\n');
  return `event: ${event}\n${lines.map((line) => `data: ${line}`).join('\n')}\n\n`;
}

const jsonText = (value: unknown): string => JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v));

/**
 * Writes a cluster state (the JSON of getState, keyed by Ecore feature names) as a
 * ServiceInvocationResult document whose value is the cluster object.
 */
export class StateEncoder {
  private readonly services: EPackage;
  private readonly resourceSet = new EResourceSetImpl();

  constructor(modelDir: string) {
    const resource = new XMIResourceFactory().createResource(URI.createURI('services.ecore'));
    this.resourceSet.getResources().add(resource);
    (resource as any).loadFromString(readFileSync(join(modelDir, 'services.ecore'), 'utf8'));
    this.services = resource.getContents().get(0) as EPackage;
  }

  get servicesNsURI(): string {
    return this.services.getNsURI()!;
  }

  private createService(className: string): EObject {
    return this.services.getEFactoryInstance().create(this.services.getEClassifier(className) as EClass);
  }

  /** The cluster object for a state; values that do not fit the model are left out. */
  clusterObject(cluster: ClusterInfo, state: Record<string, unknown>): EObject {
    return toEObject(cluster.eClass, state);
  }

  /** The ServiceInvocationResult (XMI) that holds the cluster object. */
  result(cluster: ClusterInfo, state: Record<string, unknown>): string {
    const result = this.createService('ServiceInvocationResult');
    const property = this.createService('EObjectProperty');
    property.eSet(property.eClass().getEStructuralFeature('name')!, 'result');
    property.eSet(property.eClass().getEStructuralFeature('value')!, this.clusterObject(cluster, state));
    result.eSet(result.eClass().getEStructuralFeature('value')!, property);
    const resource = new XMIResourceFactory().createResource(URI.createURI(`state-${randomUUID()}.xmi`));
    this.resourceSet.getResources().add(resource);
    resource.getContents().add(result);
    const xml = (resource as any).saveToString() as string;
    this.resourceSet.getResources().remove(resource);
    return xml;
  }

  /** The CloudEvent (structured mode, one line of JSON) of one value of the broadcast. */
  message(cluster: ClusterInfo, subject: string, state: Record<string, unknown>): string {
    const { online, ...values } = state;
    const message: Record<string, unknown> = {
      specversion: '1.0', id: randomUUID(), source: `/provider/matter.${cluster.name}`, type: CE_TYPE_BROADCAST,
      datacontenttype: 'application/xml', dataschema: this.servicesNsURI, subject, time: new Date().toISOString(),
    };
    if (typeof online === 'boolean') message.online = online;
    message.data = this.result(cluster, values);
    return JSON.stringify(message);
  }
}

/** JSON (Ecore feature names) -> instance of eClass; unknown keys and unfit values are skipped. */
function toEObject(eClass: EClass, json: Record<string, unknown>): EObject {
  const obj = eClass.getEPackage()!.getEFactoryInstance().create(eClass);
  for (const [key, value] of Object.entries(json ?? {})) {
    const feature = eClass.getEStructuralFeature(key);
    if (!feature || value === undefined || value === null || feature.isDerived?.() || !feature.isChangeable?.()) continue;
    try {
      if (feature.isMany()) {
        if (!Array.isArray(value)) continue;
        const list = obj.eGet(feature) as any;
        for (const item of value) {
          const converted = convert(feature, item);
          if (converted !== undefined) list.add(converted);
        }
      } else {
        const converted = convert(feature, value);
        if (converted !== undefined) obj.eSet(feature, converted);
      }
    } catch {
      // a value the model cannot hold: left out, the rest of the state still travels
    }
  }
  return obj;
}

function convert(feature: EStructuralFeature, value: unknown): unknown {
  const type = feature.getEType() as any;
  const kind = type?.eClass?.().getName();
  if (kind === 'EClass') {
    return typeof value === 'object' && value !== null && !Array.isArray(value) && !type.isAbstract?.()
      ? toEObject(type as EClass, value as Record<string, unknown>) : undefined;
  }
  if (kind === 'EEnum') {
    const literals = type.getELiterals().toArray() as any[];
    // JSON gives the literal; a number is a value that the EEnum does not know (or an old client):
    // it becomes the literal with that value, else the UnknownEnumValue literal of the model.
    const literal = typeof value === 'number'
      ? literals.find((l) => l.getValue() === value) ?? literals.find((l) => l.getName() === 'UnknownEnumValue')
      : literals.find((l) => l.getLiteral() === value || l.getName() === value);
    return literal ?? undefined;
  }
  const instance = String(type?.getInstanceClassName?.() ?? '');
  if (/Boolean|boolean/.test(instance)) return typeof value === 'boolean' ? value : value === 'true';
  if (/BigInteger|BigDecimal/.test(instance)) return String(value);
  if (/Integer|Long|Short|Byte|int|long|short|byte/.test(instance)) {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  if (/Double|Float|double|float/.test(instance)) {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  if (typeof value === 'object') return undefined;
  return typeof value === 'string' ? value : String(value);
}

export interface StateChangesOptions {
  source: StateSource;
  encoder: StateEncoder;
  nodeId: string;
  endpoint: number;
  cluster: ClusterInfo;
  /** CloudEvent subject: the implementation id. */
  subject: string;
  /** Wait after a change before the state is sent, so a burst becomes one value (default 50 ms). */
  coalesceMs?: number;
  /** Interval of the ": keepalive" comment (default 10 s). */
  keepaliveMs?: number;
}

/** Serves GET …/<Cluster>/stateChanges as SSE until the receiver closes the connection. */
export function serveStateChanges(req: IncomingMessage, res: ServerResponse, options: StateChangesOptions): void {
  const { source, encoder, nodeId, endpoint, cluster, subject } = options;
  const json = new URL(req.url ?? '/', 'http://x').searchParams.get('format') === 'json';
  let closed = false;
  let blocked = false;     // the socket does not take data now
  let dirty = false;       // a newer state is waiting
  let timer: ReturnType<typeof setTimeout> | undefined;

  const send = (): void => {
    timer = undefined;
    if (closed) return;
    if (blocked) { dirty = true; return; }
    dirty = false;
    let event: string;
    try {
      const state = source.state(nodeId, endpoint, cluster);
      event = frame('value', json ? jsonText(state) : encoder.message(cluster, subject, state));
    } catch (error) {
      // The endpoint or cluster is gone (or the state cannot be read): skip this value, the stream stays open.
      console.warn(`stateChanges ${subject} ${cluster.name}: ${(error as Error).message}`);
      return;
    }
    if (!res.write(event)) blocked = true;
  };
  const schedule = (): void => {
    if (closed || timer) return;
    timer = setTimeout(send, options.coalesceMs ?? 50);
  };

  res.writeHead(200, {
    'content-type': json ? `${STREAM_MEDIA_TYPE}; charset=utf-8` : STREAM_MEDIA_TYPE,
    'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no',
  });
  res.flushHeaders();
  const unsubscribe = source.onStateChange((change) => {
    if (change.nodeId !== nodeId) return;
    if (change.endpoint !== undefined && change.endpoint !== endpoint) return;
    if (change.cluster !== undefined && change.cluster !== cluster.name) return;
    schedule();
  });
  const keepalive = setInterval(() => { if (!closed && !blocked) res.write(': keepalive\n\n'); }, options.keepaliveMs ?? 10000);
  res.on('drain', () => {
    blocked = false;
    if (dirty) send();
  });
  const close = (): void => {
    if (closed) return;
    closed = true;
    unsubscribe();
    clearInterval(keepalive);
    clearTimeout(timer);
  };
  res.on('close', close);
  res.on('error', close);
  // The current state at once: a receiver does not need getState first.
  send();
}
