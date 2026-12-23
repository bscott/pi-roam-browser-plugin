// Where each browser runs (`BrowserStore`): its machine, that machine's kind, and the address it starts at. Its tabs,
// cookies and history are not here: they stay on the machine, in the browser's own profile. It checks no caller.

import {
	bool,
	eq,
	type FacetHost,
	int,
	KindName,
	method,
	nul,
	obj,
	type PiRoamPrincipal,
	queries,
	query,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { WindowId, WindowKind } from "./contract.ts";
import { browserPlugin } from "./plugin.ts";

/** Separate from places so an existing browser needs no migration. Retired with the thing by Pi Roam. */
export const Pause = browserPlugin.thingValue(WindowKind, "pause", {
	version: 1,
	schema: obj({ paused: bool(), revision: int() }),
	empty: { paused: false, revision: 0 },
});

/** Where a browser runs. */
export const Place = obj({ machine: MachineId, machineKind: KindName, url: str() });

/** Where a browser runs (see `Place`). */
export type Place = Static<typeof Place>;

/** Every browser's place, by its thing id (see the file's head). */
export const BrowserStore = browserPlugin.local("store", {
	version: 1,
	params: {},
	members: {
		places: queries(Place, { of: obj({ browser: WindowId }) }),
		read: method(obj({ browser: WindowId }), union([Place, nul()])),
		put: method(obj({ browser: WindowId, place: Place })),
		clear: method(obj({ browser: WindowId })),
	},
});

/** A machine's id as a column, which takes no bounds: a make's input was checked against `MachineId`. */
const MachineColumn = str<MachineId>();

const Places = browserPlugin.table("places", {
	version: 1,
	columns: { browser: WindowId, machine: MachineColumn, machineKind: KindName, url: str() },
	key: ["browser"],
});

/** Serves `BrowserStore` on `host`. */
export function serveStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(BrowserStore, (_params, self) => {
		const places = self.table(Places);
		return {
			places: self.queries(
				places,
				{
					map: ({ machine, machineKind, url }) => ({ machine, machineKind, url }),
					reads: ["machine", "machineKind", "url"],
				},
				// The key.
				{ of: ({ browser }: { browser: WindowId }) => query(Places).where((row) => eq(row.browser, browser)) },
			),
			read: ({ browser }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(places, { browser });
					return row === undefined ? null : { machine: row.machine, machineKind: row.machineKind, url: row.url };
				}, ctx),
			put: ({ browser, place }, ctx) =>
				self.tx(async (tx) => {
					tx.put(places, { browser, ...place });
					return null;
				}, ctx),
			clear: ({ browser }, ctx) =>
				self.tx(async (tx) => {
					tx.delete(places, { browser });
					return null;
				}, ctx),
		};
	});
}
