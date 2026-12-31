/**
 * Loads the Matter cluster model of emf.matter (types.ecore, clusters.ecore) with
 * EMFTs and indexes it by the ids of the Matter specification.
 *
 * The model is the only source of device knowledge: a cluster is the EClass with
 * supertype MatterCluster in one subpackage per cluster, its attributes are the
 * structural features, its commands the EClasses with supertype MatterCommand.
 * Ids, direction, response and role come from the annotations with source
 * https://iwoms.org/emf/matter. Nothing in this runtime is written per cluster.
 */
import '../emfts-id-cache.ts';
import {
  EPackageRegistry, EResourceSetImpl, URI,
  type EClass, type EObject, type EPackage, type EStructuralFeature,
} from '@emfts/core';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const MATTER_ANNOTATION = 'https://iwoms.org/emf/matter';

/** A detail of the Matter annotation of a model element, or undefined. */
export function matter(element: unknown, key: string): string | undefined {
  return (element as any)?.getEAnnotation?.(MATTER_ANNOTATION)?.getDetails()?.getByKey(key) ?? undefined;
}

/** The numeric Matter id of a model element ("0x0006", "2"), or undefined. */
export function matterId(element: unknown): number | undefined {
  const id = matter(element, 'id');
  if (id === undefined) return undefined;
  const n = Number(id);
  return Number.isFinite(n) ? n : undefined;
}

export function documentation(element: unknown): string | undefined {
  return (element as any)?.getEAnnotation?.('http://www.eclipse.org/emf/2002/GenModel')?.getDetails()?.getByKey('documentation') ?? undefined;
}

export interface CommandInfo {
  id: number;
  /** Operation name: the class name without "Command", lower camel case (ToggleCommand -> toggle). */
  operation: string;
  eClass: EClass;
  /** The response command class, when the command answers with one (response annotation). */
  response?: EClass;
  /** Fields of the request by Matter field id. */
  fields: Map<number, EStructuralFeature>;
}

export interface ClusterInfo {
  id: number;
  /** Cluster name used in contracts and paths: the class name without "Cluster" (OnOffCluster -> OnOff). */
  name: string;
  /** "application" or "utility" (role annotation of the cluster package). */
  role: string;
  ePackage: EPackage;
  eClass: EClass;
  /** Attributes (EAttributes and EReferences) by Matter attribute id, global ones included. */
  attributes: Map<number, EStructuralFeature>;
  /** Client to server commands, by command id. */
  commands: Map<number, CommandInfo>;
}

export interface Models {
  types: EPackage;
  clusters: EPackage;
  /** Clusters by Matter cluster id. */
  byId: Map<number, ClusterInfo>;
  /** Clusters by name (OnOff). */
  byName: Map<string, ClusterInfo>;
}

const lowerFirst = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1);

/** Structural features of a class (all, inherited included) by their Matter id. */
export function featuresById(eClass: EClass): Map<number, EStructuralFeature> {
  const out = new Map<number, EStructuralFeature>();
  for (const f of eClass.getEAllStructuralFeatures().toArray() as EStructuralFeature[]) {
    const id = matterId(f);
    if (id !== undefined && !out.has(id)) out.set(id, f);
  }
  return out;
}

/**
 * The models: types.ecore and clusters.ecore (emf.matter, the Matter specification: CSA licence, not
 * published, so not in the image) from specDir, by default the model directory.
 */
export function loadModels(modelDir: string, specDir: string = modelDir): Models {
  for (const file of ['types.ecore', 'clusters.ecore']) {
    if (!existsSync(join(specDir, file))) {
      throw new Error(`${join(specDir, file)} is missing: copy types.ecore and clusters.ecore of emf.matter there (not part of the image, CSA licence)`);
    }
  }
  const resourceSet = new EResourceSetImpl();
  const load = (uri: string, path: string): EObject => {
    const resource = resourceSet.createResource(URI.createURI(uri));
    (resource as any).loadFromString(readFileSync(path, 'utf8'));
    return resource.getContents().get(0);
  };
  const types = load('types.ecore', join(specDir, 'types.ecore')) as EPackage;
  EPackageRegistry.INSTANCE.set(types.getNsURI()!, types);
  const clusters = load('clusters.ecore', join(specDir, 'clusters.ecore')) as EPackage;

  const matterCluster = types.getEClassifier('MatterCluster') as EClass;
  const matterCommand = types.getEClassifier('MatterCommand') as EClass;
  const byId = new Map<number, ClusterInfo>();
  const byName = new Map<string, ClusterInfo>();
  for (const ePackage of clusters.getESubpackages().toArray() as EPackage[]) {
    const classes = (ePackage.getEClassifiers().toArray() as any[]).filter((c) => c.eClass().getName() === 'EClass') as EClass[];
    const clusterClass = classes.find((c) => c.getEAllSuperTypes().contains(matterCluster));
    const id = matterId(clusterClass);
    if (!clusterClass || id === undefined) continue; // globals and other non-cluster packages
    const byClassName = new Map(classes.map((c) => [c.getName()!, c]));
    const commands = new Map<number, CommandInfo>();
    for (const c of classes) {
      if (!c.getEAllSuperTypes().contains(matterCommand) || matter(c, 'direction') !== 'toServer') continue;
      const commandId = matterId(c);
      if (commandId === undefined) continue;
      const responseName = matter(c, 'response');
      const response = responseName && responseName !== 'Y' && responseName !== 'N'
        ? byClassName.get(`${responseName}Command`) ?? byClassName.get(responseName) : undefined;
      commands.set(commandId, {
        id: commandId, operation: lowerFirst(c.getName()!.replace(/Command$/, '')), eClass: c, response, fields: featuresById(c),
      });
    }
    const info: ClusterInfo = {
      id, name: clusterClass.getName()!.replace(/Cluster$/, ''), role: matter(ePackage, 'role') ?? 'application',
      ePackage, eClass: clusterClass, attributes: featuresById(clusterClass), commands,
    };
    byId.set(id, info);
    byName.set(info.name, info);
  }
  return { types, clusters, byId, byName };
}
