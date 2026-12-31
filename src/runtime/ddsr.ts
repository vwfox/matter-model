/**
 * Registers the Matter devices with a DDSR broker (eclipse-fennec/emf.services).
 * Same scheme as zigbee-model, powerline-model and the other runtimes; everything
 * is derived from the emf.matter cluster model, nothing is written per cluster:
 *
 * - contracts: every cluster that a commissioned device offers becomes a
 *   ServiceInterface "matter.<Cluster>" (OnOffCluster -> matter.OnOff). Its
 *   client-to-server commands become ServiceOperations (ToggleCommand -> toggle);
 *   a command with fields takes one Parameter "request" whose eType is the
 *   command EClass, a command with a response command returns it. An extra
 *   operation getState returns the cluster EClass, so a consumer gets the state
 *   as a typed object; the operation stateChanges is a BROADCAST of the same
 *   class (the whole state after every change, overflow DISCARD_OLDEST);
 * - implementations: one per node and endpoint (the Matter counterpart of a
 *   Zigbee device: one addressable unit that offers several clusters), with a
 *   REST flavor pointing at this runtime's HTTP API:
 *   GET /nodes/<node>/<endpoint>/<Cluster>, POST /nodes/<node>/<endpoint>/<Cluster>/<command>,
 *   GET /nodes/<node>/<endpoint>/<Cluster>/stateChanges (Server-Sent Events, see state-changes.ts).
 *
 * Which clusters are offered is decided by the model: clusters whose package has
 * the role "application" (On/Off, measurements, ...). "utility" clusters
 * (commissioning, credentials, diagnostics, ...) manage the node itself and are
 * not offered to consumers.
 *
 * The objects are instances of services.ecore built with EMFTs and serialised by
 * EMFTs; the broker gets XMI.
 */
import {
  EResourceSetImpl, URI, XMIResourceFactory,
  type EClass, type EObject, type EPackage,
} from '@emfts/core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { documentation, type ClusterInfo } from './model.ts';
import { Bearer, fetchWithBearer } from './portal.ts';

const VERSION = '1.0.0';

export interface DdsrOptions {
  broker: string;            // REST root, e.g. http://127.0.0.1:8887/ddsr/rest
  advertisedHost: string;    // how consumers reach this runtime, e.g. http://192.168.60.106:8094
  provider: string;          // ServiceProvider name, one per runtime
  requestor: string;
  idPrefix?: string;         // implementation ids <idPrefix>:<node>/<endpoint> (default matter)
  specDir?: string;          // where types.ecore and clusters.ecore lie (default the model directory)
  /** Tokens for the broker (the portal's registry); none at a broker without sign-in. */
  bearer?: Bearer;
  /** Callers need a token of this issuer (and audience): a BearerTokenScheme on every REST flavor. */
  issuer?: string;
  audience?: string;
}

/** The operation that broadcasts the state of a cluster. */
export const STATE_CHANGES = 'stateChanges';

/** Implementation id of one node endpoint. */
export const implementationId = (nodeId: string, endpoint: number, prefix = 'matter'): string => `${prefix}:${nodeId}/${endpoint}`;

/** One node endpoint as offered over DDSR. */
export interface OfferedEndpoint {
  nodeId: string;
  endpoint: number;
  name: string;               // e.g. "GRILLPLATS Plug"
  description: string;
  clusters: ClusterInfo[];
  properties: Record<string, string>;
  /** Tag paths the implementation asks for (ServiceImplementation.tags, e.g. "haus/eg/flur"). */
  tags?: string[];
}

/** The clusters a consumer may use (role annotation of the cluster package). */
export const offered = (cluster: ClusterInfo): boolean => cluster.role === 'application';

export class DdsrRegistration {
  private readonly services: EPackage;
  private readonly clusters: EPackage;
  private readonly options: DdsrOptions;
  private readonly bearer: Bearer;
  private readonly resourceSet = new EResourceSetImpl();
  private published: string[] = [];
  /** The payload models, in the order the broker needs them (types before clusters, which refers to it). */
  private readonly payloadModels: { nsURI: string; ecore: string }[];
  /** Fingerprints the broker gave the payload models, by nsURI; empty when it takes no models. */
  private readonly fingerprints = new Map<string, string>();

  constructor(modelDir: string, clusters: EPackage, options: DdsrOptions) {
    const resource = new XMIResourceFactory().createResource(URI.createURI('services.ecore'));
    this.resourceSet.getResources().add(resource);
    (resource as any).loadFromString(readFileSync(join(modelDir, 'services.ecore'), 'utf8'));
    this.services = resource.getContents().get(0) as EPackage;
    this.clusters = clusters;
    this.options = options;
    this.bearer = options.bearer ?? new Bearer(undefined);
    this.payloadModels = ['types.ecore', 'clusters.ecore'].map((file) => {
      const ecore = readFileSync(join(options.specDir ?? modelDir, file), 'utf8');
      return { nsURI: /\snsURI="([^"]+)"/.exec(ecore)![1], ecore };
    });
  }

  private create(className: string, values: Record<string, unknown>): EObject {
    const eClass = this.services.getEClassifier(className) as EClass;
    const obj = this.services.getEFactoryInstance().create(eClass);
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined || value === null) continue;
      const feature = eClass.getEStructuralFeature(name);
      if (!feature) throw new Error(`${className} has no feature ${name}`);
      if (feature.isMany()) for (const v of value as unknown[]) (obj.eGet(feature) as any).add(v);
      else if (feature.getEType()?.eClass().getName() === 'EEnum') {
        obj.eSet(feature, (feature.getEType() as any).getEEnumLiteral(value as string)?.getInstance?.() ?? (feature.getEType() as any).getEEnumLiteral(value as string));
      } else obj.eSet(feature, value);
    }
    return obj;
  }

  /** ServiceInterface for one cluster, built from its command classes. */
  private contract(cluster: ClusterInfo): EObject {
    const operations = [...cluster.commands.values()].map((command) => this.create('ServiceOperation', {
      name: command.operation,
      description: documentation(command.eClass),
      parameters: command.fields.size
        ? [this.create('Parameter', { name: 'request', index: 0, type: command.eClass.getName(), eType: command.eClass })]
        : [],
      returnValue: command.response
        ? this.create('Parameter', { name: 'response', type: command.response.getName(), eType: command.response })
        : undefined,
    }));
    operations.push(this.create('ServiceOperation', {
      name: 'getState',
      description: `Current ${cluster.name} state of the endpoint.`,
      returnValue: this.create('Parameter', { name: 'state', type: cluster.eClass.getName(), eType: cluster.eClass }),
    }));
    // A stream every receiver shares: no arguments, unbounded, only the latest state counts.
    operations.push(this.create('ServiceOperation', {
      name: STATE_CHANGES,
      description: `Every change of the ${cluster.name} state of the endpoint (the whole state after the change). `
        + 'A receiver gets the current state when it subscribes; the reachability of the node is the CloudEvents attribute "online".',
      returnValue: this.create('Parameter', {
        name: 'state', type: cluster.eClass.getName(), eType: cluster.eClass, upperBound: -1,
        delivery: 'BROADCAST', overflow: 'DISCARD_OLDEST',
      }),
    }));
    // The contract pins the payload models its slots are typed with, so a consumer can fetch them (GET /models).
    const models = [...this.fingerprints].map(([nsURI, fingerprint]) => this.create('ModelReference', { nsURI, fingerprint }));
    return this.create('ServiceInterface', {
      name: `matter.${cluster.name}`, version: VERSION,
      description: documentation(cluster.ePackage) ?? documentation(cluster.eClass), operations,
      models: models.length ? models : undefined,
    });
  }

  private serialise(roots: EObject[]): string {
    const resource = new XMIResourceFactory().createResource(URI.createURI(`ddsr-${Date.now()}.xmi`));
    this.resourceSet.getResources().add(resource);
    for (const root of roots) resource.getContents().add(root);
    // The broker resolves packages by namespace URI, not by local file names.
    const xml = ((resource as any).saveToString() as string)
      .replaceAll(`"clusters.ecore#`, `"${this.clusters.getNsURI()}#`);
    this.resourceSet.getResources().remove(resource);
    return xml;
  }

  private async post(path: string, body: string): Promise<string> {
    const response = await fetchWithBearer(this.bearer, this.options.broker + path, {
      method: 'POST', body, headers: { 'content-type': 'application/xml', 'x-ddsr-requestor': this.options.requestor },
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${text.slice(0, 300)}`);
    return text;
  }

  /** One ServiceImplementation with a REST flavor below basePath, in a provider of its own. */
  private implementation(offer: OfferedEndpoint, interfaces: EObject[]): string {
    const id = implementationId(offer.nodeId, offer.endpoint, this.options.idPrefix);
    const operationFlavors = interfaces.flatMap((iface) => {
      const interfaceName = iface.eGet(iface.eClass().getEStructuralFeature('name')!) as string;
      const clusterPath = `/${interfaceName.replace(/^matter\./, '')}`;
      return ((iface.eGet(iface.eClass().getEStructuralFeature('operations')!) as any).toArray() as EObject[]).map((op) => {
        const opName = op.eGet(op.eClass().getEStructuralFeature('name')!) as string;
        if (opName === STATE_CHANGES) {
          // A BROADCAST over REST: GET answered with text/event-stream (WIRE_FORMAT.md, "A stream over REST").
          return this.create('RestOperationFlavor', {
            name: `${interfaceName}.${opName}`, operation: op, method: 'GET', path: `${clusterPath}/${opName}`,
            returnCodes: [200], produces: ['application/xml'],
          });
        }
        return this.create('RestOperationFlavor', {
          name: `${interfaceName}.${opName}`,
          operation: op,
          method: opName === 'getState' ? 'GET' : 'POST',
          path: opName === 'getState' ? clusterPath : `${clusterPath}/${opName}`,
          consumes: ['application/json'], produces: ['application/json'],
        });
      });
    });
    const implementation = this.create('ServiceImplementation', {
      name: offer.name, version: VERSION, description: offer.description, implementationId: id, serviceInterfaces: interfaces,
      flavors: [this.create('RestFlavor', {
        name: 'rest', kind: 'REST', host: this.options.advertisedHost, basePath: `/nodes/${offer.nodeId}/${offer.endpoint}`, operationFlavors,
        securitySchemes: this.securitySchemes(),
      })],
      properties: Object.entries({ 'ddsr.provider.lang': 'typescript', ...offer.properties })
        .map(([k, v]) => this.create('StringProperty', { name: k, value: v })),
      // Only a request: the broker's tag service gives a tag that exists and is self-assignable at once,
      // and files every other one for an administrator (emf.services docs/TAGS.md, "Tags a provider brings").
      tags: offer.tags?.length ? offer.tags : undefined,
    });
    const provider = this.create('ServiceProvider', { name: `${this.options.provider}:${offer.nodeId}/${offer.endpoint}`, version: VERSION, implementations: [implementation] });
    return this.serialise([provider, ...interfaces]);
  }

  /**
   * Puts the contracts of all offered clusters into the catalog and publishes one
   * implementation per node endpoint. Republishing replaces everything published before.
   */
  async publish(endpoints: OfferedEndpoint[]): Promise<{ contracts: string[]; implementations: number }> {
    await this.withdraw();
    // The models first: the contracts pin their fingerprints. A broker that refuses them (no /models, or a body
    // limit below the 3 MB of clusters.ecore): contracts without a pin, as before.
    if (!this.fingerprints.size) {
      for (const model of this.payloadModels) {
        const fingerprint = await this.handInModel(model.ecore).catch((err) => {
          console.error(`/models ${model.nsURI}: ${(err as Error).message}`);
          return undefined;
        });
        if (!fingerprint) { this.fingerprints.clear(); break; }
        this.fingerprints.set(model.nsURI, fingerprint);
      }
    }
    const clusters = new Map<number, ClusterInfo>();
    for (const e of endpoints) for (const c of e.clusters) if (offered(c)) clusters.set(c.id, c);
    for (const cluster of clusters.values()) await this.post('/catalog', this.serialise([this.contract(cluster)]));

    // The broker takes one implementation per call, and implementations sharing a provider
    // confuse lookup, so each endpoint is its own provider. Contract and implementation
    // travel in one document: flavors refer to operations.
    const bodies: string[] = [];
    for (const e of endpoints) {
      const interfaces = e.clusters.filter(offered).map((c) => this.contract(c));
      if (interfaces.length) bodies.push(this.implementation(e, interfaces));
    }
    for (const body of bodies) {
      await this.post('/implementations', body);
      this.published.push(body);
    }
    return { contracts: [...clusters.values()].map((c) => `matter.${c.name}`), implementations: this.published.length };
  }

  /** Behind the portal's gateway: callers bring a token of its sign-in, for this application. */
  private securitySchemes(): EObject[] | undefined {
    if (!this.options.issuer) return undefined;
    return [this.create('BearerTokenScheme', {
      name: 'portal', issuer: this.options.issuer, audiences: this.options.audience ? [this.options.audience] : undefined,
    })];
  }

  /** Calls the broker with the token (tag service and the like); a 401 fetches a new token once. */
  brokerFetch(path: string, init: RequestInit = {}): Promise<Response> {
    return fetchWithBearer(this.bearer, this.options.broker + path, init);
  }

  /** PUT /models: the broker keeps the Ecore and answers its fingerprint; undefined when it takes no models. */
  private async handInModel(ecore: string): Promise<string | undefined> {
    const response = await fetchWithBearer(this.bearer, `${this.options.broker}/models`, {
      method: 'PUT', body: ecore,
      headers: { 'content-type': 'application/xml', accept: 'text/plain', 'x-ddsr-requestor': this.options.requestor },
    });
    if (response.status === 404 || response.status === 405) return undefined;
    const text = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status} ${text.slice(0, 300)}`);
    return text.trim();
  }

  /** Withdraws what publish() registered; call before the HTTP API goes down. */
  async withdraw(): Promise<void> {
    const bodies = this.published;
    this.published = [];
    for (const body of bodies) await this.post('/implementations/withdraw', body).catch(() => {});
  }
}
