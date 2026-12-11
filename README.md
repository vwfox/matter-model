# matter-model

Matter runtime for DDSR. It takes over the fabric of the matter.js shell (store
`/opt/matter-shell/.matter/shell-0` on the Pi 3, same controller credentials and
commissioned nodes), keeps all nodes connected and subscribed, serves them over
HTTP (port 8094) and registers them with the DDSR broker.

## Model

`model/clusters.ecore` and `model/types.ecore` are copied unchanged from
Mark Hoffmann's emf.matter (github.com/maho7791/emf.matter, branch snapshot,
commit e3faad0d1303ebde8f03eb79ca018881c9095673):
`org.iwoms.emf.matter.clusters/model/clusters.ecore` and
`org.iwoms.emf.matter.types/model/types.ecore`. They are generated from the
Matter 1.6.1 specification: internal use only (CSA licence), do not publish.
`model/services.ecore` is the DDSR model of the broker of 2026-11-15
(emf.services origin/snapshot `org.eclipse.fennec.services.model/model/services.ecore`,
identical with the model in the broker jar `broker-0.1.0.202611152113-SNAPSHOT`;
it has `Parameter.delivery` and `Parameter.overflow`).

The runtime has no code per cluster. Cluster, attribute, command and field ids
come from the annotations `https://iwoms.org/emf/matter`; matter.js resolves them
on the device. Contracts: one ServiceInterface `matter.<Cluster>` per cluster with
role `application` that a device offers; commands with direction `toServer` are
the operations (parameter `request`, eType = command EClass, only when the
command has fields), `getState` returns the cluster EClass. One implementation
per node and endpoint.

## stateChanges (DDSR BROADCAST)

Every cluster contract `matter.<Cluster>` has the operation `stateChanges`: no
parameters, return value `state` of the cluster EClass with `delivery="BROADCAST"`,
`overflow="DISCARD_OLDEST"`, `upperBound="-1"`. The value is the whole cluster state
after a change. REST flavor: `GET /nodes/<node>/<endpoint>/<Cluster>/stateChanges`,
answered with `Content-Type: text/event-stream` (emf.services docs/WIRE_FORMAT.md,
"A stream over REST"; the same frames as `rest-streams.ts` of the DDSR TS client):

    event: value
    data: {"specversion":"1.0","id":"…","source":"/provider/matter.OnOff","type":"org.eclipse.fennec.services.broadcast","datacontenttype":"application/xml","dataschema":"http://eclipse.org/fennec/services/1.0","subject":"matter:2/1","time":"…","online":true,"data":"<?xml …?>\n<services:ServiceInvocationResult …><value xsi:type=\"services:EObjectProperty\" name=\"result\"><value xsi:type=\"onoff:OnOffCluster\" onOff=\"true\" …/></value></services:ServiceInvocationResult>\n"}

- one `value` event per value: a CloudEvent in structured mode (one JSON line), type
  `org.eclipse.fennec.services.broadcast`, data = `ServiceInvocationResult` (XMI) that
  contains the cluster object in the `EObjectProperty` "result";
- the reachability of the node is the CloudEvents extension attribute `online`;
- the receiver gets the current state when it connects, then the state after each
  change of an attribute of that cluster and after the node goes online or offline;
  changes within 50 ms are one value;
- a receiver that does not read keeps only the latest state (DISCARD_OLDEST);
- `: keepalive` comment every 10 s; the stream has no `end`, the receiver closes it;
- `?format=json` gives the getState JSON as data instead (not DDSR, for curl).

Value shape (the same in getState JSON, stateChanges XMI and `?format=json`; `test/value-shape.test.ts`):
an enum attribute is the EEnum literal (`occupancySensorType: "PIR"`, XMI `occupancySensorType="PIR"`; a
value that the EEnum does not know stays a number in JSON and is the `UnknownEnumValue` literal in XMI);
`featureMap` is a number, because the model types it `types:Map32` (Long); the bit of a feature is the
value of the cluster's `Feature` EEnum (PIR = bit 1 -> `featureMap: 2`); a bitmap whose model type is a
`MatterBitmap` EClass (`occupancy`, `occupancySensorTypeBitmap`) is an object of its features, mapped
by the `bit` annotation. Command requests take the EEnum literal (the number still works).

A consumer must know the payload model (clusters.ecore, root package and the cluster
subpackages) to read the value; without it the value is empty.

    curl -N 'http://<host>:8094/nodes/2/1/OnOff/stateChanges?format=json'

Local test without fabric and devices: `DDSR_BROKER=http://localhost:18887/ddsr/rest
node --experimental-strip-types --no-warnings test/fake-runtime.ts` (fake node, ids
`matter-test:<pid>/1`, withdraws on Ctrl-C).

Loading `clusters.ecore` takes about 26 s on the Pi 3 (1 s on a laptop).

Multi-admin: `POST /nodes/<node>/commissioning-window` with `{"seconds": 180..900}`
opens an enhanced commissioning window and returns manual and QR pairing code.

## Commissioning page

`http://<host>:8094/` is a page to commission a new device without the shell: enter the
11-digit pairing code (or the QR code text `MT:...`), optional WiFi name and password for a
WiFi device. The runtime keeps running and the other nodes stay online. The API behind it:

- `POST /commission` with `{"code": "...", "wifiSsid"?: "...", "wifiPassword"?: "..."}`: 202, the
  commissioning runs in the background (one at a time, 409 else; up to 3 minutes for the search);
- `GET /commission`: `state` (idle, running, done, failed), `message`, `nodeId`, and whether
  Bluetooth (`ble`) and a Thread dataset (`thread`) are available.

A new node is observed at once and registered with DDSR when its endpoints are known.
New Thread devices get the dataset the shell stored (`config thread-credentials`), or
`THREAD_DATASET`. Bluetooth needs `BLE_HCI=<adapter id>` (the shell uses 1) and the container
capabilities `NET_ADMIN` and `NET_RAW`; without it only devices that are already on the IP
network can be found (e.g. a device another app shares). The page also opens a commissioning
window for another app ("Share", the multi-admin call above).

## DDSR tags

Each implementation asks for the tags of its node at registration (`ServiceImplementation.tags`,
emf.services docs/TAGS.md "Tags a provider brings"). The tags are set on the page (one field per
node, and a field when commissioning) or with `PUT /nodes/<node>/tags` `{"tags": ["haus/eg/flur"]}`;
`PUT /nodes/<node>/<endpoint>/tags` adds tags for one endpoint only. A change registers again.
They are kept in `ddsr-tags.json` beside the matter.js store (on the Pi `/opt/matter-shell/ddsr-tags.json`,
`DDSR_TAGS_FILE` names another file). The broker gives a tag at once only when it exists and is
self-assignable; every other tag is filed as a request for an administrator (`GET /tags/requests`,
`PUT /tags/request?path=&kind=&key=`). `GET /nodes/<node>/tags` shows per endpoint what was asked for,
what the broker carries (with origin) and what is requested.

Do not use the variable names `MATTER_BLE_*` or `MATTER_THREAD_*` for the runtime: matter.js reads
every `MATTER_*` variable into its own configuration (e.g. `MATTER_BLE_HCI` collides with `ble.hci.id`).

## Run

    npm test
    deploy/deploy.sh            # copies to pi:/opt/matter-model and builds image matter-runtime

The matter.js store lock does not work across containers: the shell and this
runtime must not run at the same time (`/usr/local/bin/matter-shell` stops the
runtime while the shell runs).
