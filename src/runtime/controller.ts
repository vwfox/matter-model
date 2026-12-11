/**
 * The matter.js controller: takes over the fabric of the matter.js shell from its
 * store (same controller node, same credentials, same commissioned peers),
 * connects all peers and keeps a subscription to each, so matter.js holds the
 * current attribute values of every peer in its node cache.
 *
 * Reading and invoking are generic: the Ecore model gives cluster, attribute,
 * command and field ids; this module resolves them on the peer endpoint through
 * the matter.js schema of the cluster behavior (by id, never by name).
 */
import {
  ClusterId, ControllerBehavior, camelize, Environment, Logger, Minutes, NetworkClient, NodeId, ServerNode,
  type ClientNode, type Endpoint,
} from '@matter/main';
import { ManualPairingCodeCodec, QrPairingCodeCodec } from '@matter/main/types';
import { FabricAuthority } from '@matter/main/protocol';
import type { ClusterInfo, CommandInfo, Models } from './model.ts';
import { featuresById, matter, matterId } from './model.ts';

const logger = Logger.get('MatterRuntime');

/** Same label as the matter.js shell, so the fabric stays the one the shell created. */
const ADMIN_FABRIC_LABEL = 'matter.js Shell';

export interface ControllerOptions {
  storagePath: string;       // directory that holds <storeId>/ (the shell: /root/.matter)
  storeId: string;           // store and node id of the controller (the shell: shell-0)
  netInterface?: string;     // mDNS interface (eth0.60)
  bleHciId?: number;         // commissioning over BLE (HCI adapter id); without it only devices on the IP network
}

/** The networks a new device can join during commissioning. */
export interface CommissionNetworks {
  thread?: { networkName?: string; operationalDataset: string };
  wifi?: { wifiSsid: string; wifiCredentials: string };
}

/**
 * The discovery and passcode options of a pairing code: the 11 or 21 digit manual code
 * (dashes and spaces are ignored) or the QR code text "MT:...".
 */
export function pairingOptions(code: string): Record<string, unknown> {
  const text = code.trim();
  if (/^MT:/i.test(text)) {
    const [qr] = QrPairingCodeCodec.decode(text.toUpperCase());
    if (!qr) throw new Error('the QR code has no device data');
    return {
      passcode: qr.passcode, longDiscriminator: qr.discriminator,
      ...(qr.vendorId ? { vendorId: qr.vendorId } : {}), ...(qr.productId ? { productId: qr.productId } : {}),
    }; // no discoveryCapabilities: discovery runs on every installed transport
  }
  const digits = text.replace(/[\s-]/g, '');
  if (!/^\d{11}(\d{10})?$/.test(digits)) throw new Error('a pairing code has 11 or 21 digits, or is a QR code text "MT:..."');
  const manual = ManualPairingCodeCodec.decode(digits);
  return {
    passcode: manual.passcode,
    ...(manual.shortDiscriminator !== undefined ? { shortDiscriminator: manual.shortDiscriminator } : {}),
    ...(manual.discriminator !== undefined ? { longDiscriminator: manual.discriminator } : {}),
  };
}

export interface ClusterOnEndpoint {
  nodeId: string;
  endpoint: number;
  cluster: ClusterInfo;
}

/**
 * A change of the state of one cluster on one node endpoint. A change of the
 * reachability of a node has no endpoint and no cluster: it touches all of them.
 */
export interface StateChange {
  nodeId: string;
  endpoint?: number;
  cluster?: string;
}

export class MatterController {
  private node?: ServerNode;
  private readonly models: Models;
  private readonly stateListeners = new Set<(change: StateChange) => void>();
  onChange?: (where: string, value: unknown) => void;

  constructor(models: Models) {
    this.models = models;
  }

  async start(options: ControllerOptions): Promise<void> {
    const env = Environment.default;
    env.vars.set('storage.path', options.storagePath);
    if (options.netInterface) env.vars.set('mdns.networkinterface', options.netInterface);
    if (options.bleHciId !== undefined) {
      env.vars.set('ble.enable', true);
      env.vars.set('ble.hci.id', options.bleHciId);
    }
    // the BLE module (noble) installs itself on "ble.enable"; load it only when BLE is in use
    if (options.bleHciId !== undefined) await import('@matter/nodejs-ble');
    const nodeEnvironment = new Environment(options.storeId, env);
    const node = await ServerNode.create(ServerNode.RootEndpointWithoutGroupcast.with(ControllerBehavior), {
      environment: nodeEnvironment,
      id: options.storeId,
      network: { ble: false, tcp: true, autoStartCommissionedPeers: true },
      basicInformation: { productName: ADMIN_FABRIC_LABEL },
      controller: { adminFabricLabel: ADMIN_FABRIC_LABEL, ble: options.bleHciId !== undefined },
      commissioning: { enabled: false },
      subscriptions: { persistenceEnabled: false },
    } as any);
    // Loads the existing fabric of the store; it is created only when the store has none.
    const fabricAuthority = await node.env.load(FabricAuthority);
    const fabric = await fabricAuthority.defaultFabric({ adminFabricLabel: ADMIN_FABRIC_LABEL });
    logger.info(`fabric ${fabric.fabricId} (global id ${fabric.globalId}), controller node ${fabric.nodeId}`);
    this.node = node;
    await node.start();
    // The shell switches the subscriptions of its peers off; this runtime needs them.
    for (const peer of node.peers.commissioned) {
      try {
        if (!peer.stateOf(NetworkClient).autoSubscribe) await peer.setStateOf(NetworkClient, { autoSubscribe: true });
        if (peer.stateOf(NetworkClient).isDisabled) await peer.enable(); else await peer.start();
      } catch (error) {
        logger.warn(`peer ${this.nodeIdOf(peer)} did not start: ${(error as Error).message}`);
      }
      this.observe(peer);
    }
    // candidates of an attempt before a restart, kept in the store
    await this.dropCandidates();
  }

  /**
   * Finds a commissionable device by its pairing code (on the IP network and, when
   * enabled, over BLE), commissions it into the fabric of this controller, starts and
   * subscribes it. Returns the new peer.
   */
  async commission(code: string, networks: CommissionNetworks, minutes = 3): Promise<ClientNode> {
    if (!this.node) throw new Error('the controller is not started');
    const options: any = {
      ...pairingOptions(code),
      timeout: Minutes(minutes),
      autoSubscribe: true,
      regulatoryCountryCode: 'DE',
      ...(networks.thread ? { threadNetwork: networks.thread } : {}),
      ...(networks.wifi ? { wifiNetwork: networks.wifi } : {}),
    };
    const known = new Set(this.peers.map((p) => this.nodeIdOf(p)));
    try {
      const peer = await this.node.peers.commission(options);
      if (!known.has(this.nodeIdOf(peer))) this.observe(peer);
      return peer;
    } finally {
      await this.dropCandidates();
    }
  }

  /**
   * Completes a commissioning another commissioner of this fabric started (split commissioning:
   * it did PASE, the operational credentials and the network over its own Bluetooth adapter, and
   * hands off before the operational step). Connects the node over the network, sends
   * CommissioningComplete, subscribes it. Returns the new peer.
   */
  async completeCommissioning(nodeId: string, discoveryData?: unknown, sessionParameters?: unknown): Promise<ClientNode> {
    if (!this.node) throw new Error('the controller is not started');
    if (!/^\d+$/.test(nodeId)) throw new Error(`node id ${nodeId} is not a number`);
    const peer = await this.node.peers.completeCommissioning(NodeId(BigInt(nodeId)), discoveryData as any, sessionParameters as any, { autoSubscribe: true });
    this.observe(peer);
    return peer;
  }

  /** The node id the next commissioned node gets: one above the highest one known. */
  nextNodeId(): string {
    return String(this.peers.reduce((max, p) => { const n = BigInt(this.nodeIdOf(p)); return n > max ? n : max; }, 0n) + 1n);
  }

  /**
   * Removes the commissionable (not commissioned) nodes discovery left behind. A failed
   * attempt keeps its candidate, and the next attempt takes it again at once with its old
   * BLE state instead of searching anew.
   */
  private async dropCandidates(): Promise<void> {
    for (const node of [...(this.node?.peers ?? [])] as ClientNode[]) {
      if (node.lifecycle.isCommissioned) continue;
      try { await node.delete(); logger.info(`dropped commissioning candidate ${node.id}`); } catch (error) {
        logger.warn(`commissioning candidate ${node.id} not dropped: ${(error as Error).message}`);
      }
    }
  }

  async stop(): Promise<void> {
    await this.node?.close();
  }

  /** Listens to state changes (attribute values, online/offline); returns the unsubscribe. */
  onStateChange(listener: (change: StateChange) => void): () => void {
    this.stateListeners.add(listener);
    return () => { this.stateListeners.delete(listener); };
  }

  private stateChanged(change: StateChange): void {
    for (const listener of this.stateListeners) {
      try { listener(change); } catch (error) { logger.warn(`state listener failed: ${(error as Error).message}`); }
    }
  }

  nodeIdOf(peer: ClientNode): string {
    return String(peer.peerAddress?.nodeId ?? peer.id);
  }

  get peers(): ClientNode[] {
    return this.node?.peers.commissioned ?? [];
  }

  peer(nodeId: string): ClientNode | undefined {
    return this.peers.find((p) => this.nodeIdOf(p) === nodeId);
  }

  /** Endpoints of a peer known from its cache, root endpoint included. */
  endpoints(peer: ClientNode): Endpoint[] {
    const out: Endpoint[] = [];
    for (const e of peer.endpoints as Iterable<Endpoint>) out.push(e);
    return out.sort((a, b) => a.number - b.number);
  }

  /** The clusters of the model that the endpoint offers as server. */
  clusters(endpoint: Endpoint): ClusterInfo[] {
    const out: ClusterInfo[] = [];
    for (const type of Object.values(endpoint.behaviors.supported) as any[]) {
      const id = type?.schema?.id ?? type?.cluster?.id;
      const info = id !== undefined ? this.models.byId.get(Number(id)) : undefined;
      if (info) out.push(info);
    }
    return out.sort((a, b) => a.id - b.id);
  }

  private behavior(endpoint: Endpoint, cluster: ClusterInfo): any {
    const type = endpoint.behaviors.forCluster(ClusterId(cluster.id));
    if (!type) throw new Error(`endpoint ${endpoint.number} has no cluster ${cluster.name}`);
    return type;
  }

  /**
   * Current state of one cluster: every attribute of the cluster EClass that the
   * peer reported, keyed by the Ecore feature name (mapped by attribute id), in the
   * value shape of the model (see clusterState).
   */
  state(endpoint: Endpoint, cluster: ClusterInfo): Record<string, unknown> {
    const type = this.behavior(endpoint, cluster);
    return clusterState(cluster, type.schema, endpoint.stateOf(type.id) as Record<string, unknown>);
  }

  /** Invokes a command; the request fields are keyed by Ecore field name and mapped by field id. */
  async invoke(endpoint: Endpoint, cluster: ClusterInfo, command: CommandInfo, request: Record<string, unknown>): Promise<unknown> {
    const type = this.behavior(endpoint, cluster);
    const schema = [...(type.schema.commands as Iterable<any>)].find((c) => c.id === command.id && c.isRequest !== false);
    if (!schema) throw new Error(`matter.js does not know command ${cluster.name}.${command.operation}`);
    const commands = endpoint.commandsOf(type.id) as Record<string, (request?: unknown) => Promise<unknown>>;
    const invoke = commands[schema.propertyName];
    if (!invoke) throw new Error(`${cluster.name} on endpoint ${endpoint.number} does not support ${command.operation}`);
    const fields = command.fields.size ? fromJson(request, schema, command.eClass) : undefined;
    const response = await invoke.call(commands, fields);
    return response === undefined ? undefined : toJson(response, schema.responseModel, command.response);
  }

  /**
   * Reports value changes of all clusters of the model, generically per attribute,
   * and the reachability of the node.
   */
  private observe(peer: ClientNode): void {
    const nodeId = this.nodeIdOf(peer);
    try {
      peer.lifecycle.online.on(() => this.stateChanged({ nodeId }));
      peer.lifecycle.offline.on(() => this.stateChanged({ nodeId }));
    } catch (error) {
      logger.warn(`node ${nodeId}: no online/offline events: ${(error as Error).message}`);
    }
    const attach = (endpoint: Endpoint): void => {
      for (const cluster of this.clusters(endpoint)) {
        const type = endpoint.behaviors.forCluster(ClusterId(cluster.id)) as any;
        const events = endpoint.eventsOf(type.id) as Record<string, any>;
        for (const attribute of type.schema.attributes as Iterable<any>) {
          const feature = cluster.attributes.get(attribute.id);
          const observable = events[`${attribute.propertyName}$Changed`];
          if (!feature || !observable?.on) continue;
          observable.on((value: unknown) => {
            this.onChange?.(`node ${nodeId}/${endpoint.number}/${cluster.name}.${feature.getName()}`,
              toJson(value, attribute, featureType(feature)));
            this.stateChanged({ nodeId, endpoint: endpoint.number, cluster: cluster.name });
          });
        }
      }
    };
    try {
      for (const endpoint of this.endpoints(peer)) attach(endpoint);
    } catch (error) {
      logger.warn(`node ${nodeId}: no change log: ${(error as Error).message}`);
    }
  }
}

/**
 * The state of one cluster from the matter.js values of its behavior: every
 * attribute that the cluster EClass has, keyed by the Ecore feature name (mapped
 * by attribute id), as toJson writes it. getState and stateChanges (JSON and XMI)
 * use this one function, so all formats carry the same values.
 */
export function clusterState(cluster: ClusterInfo, schema: any, values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const attribute of schema.attributes as Iterable<any>) {
    const feature = cluster.attributes.get(attribute.id);
    const value = values[attribute.propertyName];
    if (!feature || value === undefined) continue;
    out[feature.getName()!] = toJson(value, attribute, featureType(feature));
  }
  return out;
}

/** The Ecore type of a feature (EClass, EEnum or EDataType), or undefined. */
function featureType(feature: any): any {
  return feature?.getEType?.() ?? undefined;
}

/** The metaclass name of an Ecore classifier: EClass, EEnum, EDataType. */
function kindOf(type: any): string | undefined {
  return type?.eClass?.().getName();
}

/** The fields of a matter.js bitmap or struct model. */
function childrenOf(schema: any): any[] {
  return [...(schema?.definingModel?.children ?? schema?.children ?? [])];
}

/**
 * The matter.js field of a bitmap for a key of the matter.js value. The key is the
 * propertyName, for feature maps the camel case title (passiveInfrared for PIR).
 */
function bitField(children: any[], key: string): any {
  return children.find((c) => c.propertyName === key)
    ?? children.find((c) => c.title && camelize(c.title) === key)
    ?? children.find((c) => c.name && camelize(c.name) === key);
}

/** The bits of a bitmap field: [first, last]; undefined when the field has no bit constraint. */
function bitRange(field: any): [number, number] | undefined {
  const c = field?.constraint;
  if (typeof c?.value === 'number') return [c.value, c.value];
  if (typeof c?.min === 'number' && typeof c?.max === 'number') return [c.min, c.max]; // "2 to 3": both bits
  return undefined;
}

/** The bits of a feature of a MatterBitmap EClass (annotation bit: "3" or "2..3"). */
function featureBits(feature: any): [number, number] | undefined {
  const bit = matter(feature, 'bit');
  const m = bit?.match(/^\s*(\d+)\s*(?:\.\.\s*(\d+))?\s*$/);
  return m ? [Number(m[1]), Number(m[2] ?? m[1])] : undefined;
}

/** A matter.js bitmap value (object of booleans and bit ranges) -> its number. */
function bitmapNumber(value: Record<string, unknown>, schema: any): number | string {
  const children = childrenOf(schema);
  let n = 0n;
  for (const [key, v] of Object.entries(value)) {
    const range = bitRange(bitField(children, key));
    if (!range || v === undefined || v === null || v === false || v === 0) continue;
    const bits = v === true ? 1n : BigInt(Number(v));
    n |= bits << BigInt(range[0]);
  }
  return n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n.toString();
}

/** A matter.js bitmap value -> the features of the MatterBitmap EClass (mapped by bit). */
function bitmapObject(value: Record<string, unknown>, schema: any, eClass: any): Record<string, unknown> {
  const children = childrenOf(schema);
  const features = eClass.getEAllStructuralFeatures().toArray() as any[];
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    const range = bitRange(bitField(children, key));
    const feature = range ? features.find((f) => featureBits(f)?.[0] === range[0]) : undefined;
    out[feature?.getName() ?? key] = v;
  }
  return out;
}

/**
 * matter.js value -> JSON in the value shape of the model:
 * - an enum value is the literal of the EEnum (the same string the XMI writes);
 *   a number that the EEnum does not know stays a number;
 * - a bitmap whose model type is a data type (Map8 .. Map64, e.g. featureMap) is
 *   that number; a bitmap whose model type is a MatterBitmap EClass is an object
 *   of its features (mapped by bit);
 * - struct fields are renamed to the Ecore feature names (by field id);
 * - bigints become strings, bytes hex strings.
 */
export function toJson(value: unknown, schema: any, type?: any): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('hex');
  if (Array.isArray(value)) {
    const item = schema?.children?.find?.((c: any) => c.tag === 'field' || c.name === 'entry') ?? schema?.children?.[0];
    return value.map((v) => toJson(v, item ?? schema, type));
  }
  const kind = kindOf(type);
  if (kind === 'EEnum' && typeof value === 'number') {
    const literal = type.getEEnumLiteral(value);
    return literal ? (literal.getLiteral() ?? literal.getName()) : value;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (schema?.effectiveMetatype === 'bitmap') {
      if (kind === 'EDataType') return bitmapNumber(record, schema);
      if (kind === 'EClass') return bitmapObject(record, schema, type);
    }
    const features = kind === 'EClass' ? featuresById(type) : undefined;
    const children = childrenOf(schema);
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(record)) {
      const child = children.find((c) => c.propertyName === key);
      const feature = child?.id !== undefined ? features?.get(child.id) : undefined;
      out[feature?.getName() ?? key] = toJson(v, child, featureType(feature));
    }
    return out;
  }
  return value;
}

/**
 * JSON keyed by Ecore feature names -> matter.js request keyed by matter.js
 * property names (by field id). Integers above 48 bits accept strings, enums
 * the EEnum literal.
 */
export function fromJson(value: unknown, schema: any, type?: any): unknown {
  if (value === null || value === undefined) return value;
  const model = schema?.definingModel ?? schema;
  if (Array.isArray(value)) return value.map((v) => fromJson(v, model?.children?.[0], type));
  // An enum value as the literal (or name) of the EEnum, as toJson writes it.
  if (typeof value === 'string' && kindOf(type) === 'EEnum') {
    const literal = type.getEEnumLiteralByLiteral(value) ?? type.getEEnumLiteral(value);
    if (literal) return literal.getValue();
  }
  if (typeof value === 'object') {
    const eClass = kindOf(type) === 'EClass' ? type : undefined;
    const children: any[] = [...(model?.children ?? [])];
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      const feature = eClass?.getEStructuralFeature?.(key);
      const id = feature ? matterId(feature) : undefined;
      const child = children.find((c) => (id !== undefined && c.id === id) || c.propertyName === key);
      out[child?.propertyName ?? key] = fromJson(v, child, featureType(feature));
    }
    return out;
  }
  const metatype = model?.effectiveMetatype;
  if (typeof value === 'string' && metatype === 'integer') {
    if ((model?.metabase?.byteSize ?? 0) > 6) return BigInt(value);
    return value.startsWith('0x') ? parseInt(value.slice(2), 16) : Number(value);
  }
  if (typeof value === 'string' && metatype === 'bytes') return Uint8Array.from(Buffer.from(value, 'hex'));
  if (typeof value === 'string' && metatype === 'boolean') return value === 'true';
  return value;
}
