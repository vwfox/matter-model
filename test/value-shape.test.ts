/**
 * One value shape in all formats: getState (JSON), stateChanges (XMI) and
 * stateChanges?format=json give the same attributes with the same values.
 * Enum attributes are the EEnum literal, featureMap (Map32) is a number,
 * MatterBitmap attributes are objects of their features.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EPackageRegistry, EResourceSetImpl, URI, XMIResourceFactory, type EObject, type EPackage } from '@emfts/core';
import { Matter } from '@matter/main/model';
import { loadModels } from '../src/runtime/model.ts';
import { clusterState, fromJson, toJson } from '../src/runtime/controller.ts';
import { StateEncoder, serveStateChanges, type StateSource } from '../src/runtime/state-changes.ts';

const modelDir = join(import.meta.dirname, '../model');
const models = loadModels(modelDir);
const occupancy = models.byName.get('OccupancySensing')!;
const occupancySchema = Matter.clusters.find((c) => c.id === occupancy.id)!;

/** matter.js values of the IKEA MYGGSPRAY motion sensor (node 1, endpoint 2), as its behavior state has them. */
const raw: Record<string, unknown> = {
  featureMap: {
    other: false, passiveInfrared: true, ultrasonic: false, physicalContact: false, activeInfrared: false,
    radar: false, rfSensing: false, vision: false, occupancyEvent: false,
  },
  clusterRevision: 5,
  occupancy: { occupied: true },
  occupancySensorType: 0,
  occupancySensorTypeBitmap: { pir: true, ultrasonic: false, physicalContact: false },
  holdTime: 30,
  holdTimeLimits: { holdTimeMin: 1, holdTimeMax: 300, holdTimeDefault: 30 },
};

test('getState JSON: enum as EEnum literal, featureMap as number, bitmaps as objects', () => {
  const state = clusterState(occupancy, occupancySchema, raw);
  assert.deepEqual(state, {
    featureMap: 2, // bit 1 = PIR (literal value of the Feature EEnum)
    clusterRevision: 5,
    occupancy: { occupied: true },
    occupancySensorType: 'PIR',
    occupancySensorTypeBitmap: { pir: true, ultrasonic: false, physicalContact: false },
    holdTime: 30,
    holdTimeLimits: { holdTimeMin: 1, holdTimeMax: 300, holdTimeDefault: 30 },
  });
  // a value that the EEnum does not know stays a number
  assert.equal(clusterState(occupancy, occupancySchema, { occupancySensorType: 9 }).occupancySensorType, 9);
});

test('featureMap of other clusters and bit ranges', () => {
  const onOff = models.byName.get('OnOff')!;
  const onOffSchema = Matter.clusters.find((c) => c.id === onOff.id)!;
  const state = clusterState(onOff, onOffSchema, {
    featureMap: { lighting: true, deadFrontBehavior: false, offOnly: false }, startUpOnOff: 2, onOff: true,
  });
  assert.equal(state.featureMap, 1);
  assert.equal(state.startUpOnOff, models.clusters.getESubpackages().toArray()
    .map((p: any) => p.getEClassifier('StartUpOnOffEnum')).find(Boolean).getEEnumLiteral(2).getLiteral());
  // WindowCovering OperationalStatus: bit ranges of a MatterBitmap EClass, mapped by bit
  const wc = models.byName.get('WindowCovering')!;
  const wcSchema = Matter.clusters.find((c) => c.id === wc.id)!;
  const ws = clusterState(wc, wcSchema, { operationalStatus: { global: 1, lift: 2, tilt: 0 } });
  assert.deepEqual(ws.operationalStatus, { global: 1, lift: 2, tilt: 0 });
  // a Map data type gets the number of the bits, ranges shifted to their first bit
  const opStatus = [...wcSchema.attributes].find((a) => a.name === 'OperationalStatus');
  const map16 = models.types.getEClassifier('Map16');
  assert.equal(toJson({ global: 1, lift: 2, tilt: 3 }, opStatus, map16), 1 | (2 << 2) | (3 << 4));
});

test('a request takes the EEnum literal', () => {
  const onOff = models.byName.get('OnOff')!;
  const onOffSchema = Matter.clusters.find((c) => c.id === onOff.id)!;
  const startUp = [...onOffSchema.attributes].find((a) => a.name === 'StartUpOnOff')!;
  const type = onOff.attributes.get(0x4003)!.getEType();
  const literal = (type as any).getEEnumLiteral(1).getLiteral();
  assert.equal(fromJson(literal, startUp, type), 1);
});

/** Loads the XMI of a ServiceInvocationResult and gives the cluster object of the EObjectProperty "result". */
function readResult(xml: string): EObject {
  const resourceSet = new EResourceSetImpl();
  const services = new XMIResourceFactory().createResource(URI.createURI('services.ecore'));
  resourceSet.getResources().add(services);
  (services as any).loadFromString(readFileSync(join(modelDir, 'services.ecore'), 'utf8'));
  const register = (p: EPackage): void => {
    EPackageRegistry.INSTANCE.set(p.getNsURI()!, p);
    for (const s of p.getESubpackages().toArray() as EPackage[]) register(s);
  };
  register(services.getContents().get(0) as EPackage);
  register(models.clusters);
  const resource = new XMIResourceFactory().createResource(URI.createURI('result.xmi'));
  resourceSet.getResources().add(resource);
  (resource as any).loadFromString(xml);
  const result = resource.getContents().get(0);
  const property = result.eGet(result.eClass().getEStructuralFeature('value')!) as EObject;
  return property.eGet(property.eClass().getEStructuralFeature('value')!) as EObject;
}

/** An EObject as JSON in the value shape of getState: set features only, enums as literal. */
function asJson(obj: EObject): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of obj.eClass().getEAllStructuralFeatures().toArray() as any[]) {
    if (!obj.eIsSet(f)) continue;
    const v = obj.eGet(f) as any;
    const kind = f.getEType().eClass().getName();
    out[f.getName()] = kind === 'EClass' ? asJson(v) : kind === 'EEnum' ? v.getLiteral() : typeof v === 'bigint' ? Number(v) : v;
  }
  return out;
}

test('getState, stateChanges XMI and stateChanges?format=json give the same attributes and values', async () => {
  const state = clusterState(occupancy, occupancySchema, raw);
  const source: StateSource = { onStateChange: () => () => {}, state: () => ({ ...state, online: true }) };
  const encoder = new StateEncoder(modelDir);
  const server = createServer((req, res) => serveStateChanges(req, res, {
    source, encoder, nodeId: '1', endpoint: 2, cluster: occupancy, subject: 'matter:1/2', keepaliveMs: 60000,
  }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as any).port}/nodes/1/2/OccupancySensing/stateChanges`;
  const first = async (u: string): Promise<string> => {
    const controller = new AbortController();
    const response = await fetch(u, { signal: controller.signal });
    const reader = response.body!.getReader();
    let text = '';
    while (!text.includes('\n\n')) text += new TextDecoder().decode((await reader.read()).value);
    controller.abort();
    return text.slice(0, text.indexOf('\n\n')).split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(6)).join('\n');
  };
  try {
    const json = JSON.parse(await first(`${url}?format=json`));
    assert.deepEqual(json, { ...state, online: true });

    const message = JSON.parse(await first(url));
    assert.equal(message.online, true);
    assert.match(message.data, /occupancySensorType="PIR"/);
    assert.match(message.data, /featureMap="2"/);
    const xmi = asJson(readResult(message.data));
    assert.deepEqual(xmi, state);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
