// The browser kind (`bscott.browser.window`): a real Chromium on one of the Pi's machines, its pages shown live in a view
// and shared by the people and the agents. Read shows it; Use drives it. Beside these ticks the machine rule holds at
// every call: a person needs Use on the machine to drive and Read to watch, an agent Work. Data only: every facet imports
// it.

import {
	arr,
	bool,
	described,
	editor,
	type IdOf,
	int,
	lit,
	method,
	nul,
	num,
	obj,
	oneOf,
	opt,
	participant,
	type Schema,
	type Static,
	str,
	union,
	unknown,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { messages } from "./messages.ts";
import { browserPlugin } from "./plugin.ts";

// The plugin's message catalog, for translations.
export { messages } from "./messages.ts";

/** An address as people and agents type it: a URL, a host, or words to search for. */
export const Address = str({ min: 1, max: 8_000 });

/** An element of a snapshot: `e12`, or `f2e5` in the page's second frame. */
export const Ref = described(
	str({ min: 2, max: 20, pattern: "^(f[0-9]+)?e[0-9]+$" }),
	"An element's ref from snapshot.",
);

/** A tab's number, never used again once it closed. */
export const TabId = described(int({ min: 1 }), "A tab's number, from tabs.");

/** How long a command may wait, in milliseconds. */
const WAIT_MS = int({ min: 100, max: 50_000 });

/** The original wire shape, still served to version 1 holders. */
const commandsV1 = {
	state: {},
	start: {},
	goto: { url: Address },
	back: {},
	forward: {},
	reload: { fresh: opt(described(bool(), "Load everything anew, past the cache.")) },
	stop: {},
	"tab-open": { url: opt(Address) },
	"tab-select": { tab: TabId },
	"tab-close": { tab: TabId },
	dialog: {
		accept: described(bool(), "OK (true) or Cancel (false)."),
		text: opt(described(str({ max: 10_000 }), "What to type into a prompt.")),
	},
	snapshot: {},
	click: {
		ref: Ref,
		button: opt(oneOf("left", "right", "middle")),
		double: opt(bool()),
	},
	type: {
		ref: Ref,
		text: str({ max: 200_000 }),
		append: opt(described(bool(), "Keep what the field holds and type after it.")),
		submit: opt(described(bool(), "Press Enter after.")),
	},
	select: { ref: Ref, option: described(str({ max: 1_000 }), "The option's label or value.") },
	press: { key: described(str({ min: 1, max: 60 }), "A key: a, Enter, ArrowDown, Control+A.") },
	scroll: {
		dy: opt(described(num({ min: -100_000, max: 100_000 }), "Pixels down (up when negative).")),
		dx: opt(described(num({ min: -100_000, max: 100_000 }), "Pixels right (left when negative).")),
		ref: opt(Ref),
	},
	screenshot: { whole: opt(described(bool(), "The whole page (8,000 pixels at most), not only the visible part.")) },
	evaluate: {
		code: described(
			str({ min: 1, max: 200_000 }),
			"The body of an async function; `return` gives the value, as JSON.",
		),
		waitMs: opt(WAIT_MS),
	},
	console: { after: opt(described(int({ min: 0 }), "Only what came after this `next` of an earlier answer.")) },
	wait: {
		text: opt(described(str({ min: 1, max: 2_000 }), "Until the page shows this text.")),
		selector: opt(described(str({ min: 1, max: 2_000 }), "Until a CSS selector matches.")),
		url: opt(described(str({ min: 1, max: 2_000 }), "Until the address contains this.")),
		gone: opt(described(bool(), "Until it no longer holds.")),
		timeoutMs: opt(WAIT_MS),
	},
} as const;

/** What each command takes, by its name. Inspect names the tab the person picked from. */
export const COMMANDS = {
	...commandsV1,
	network: {},
	inspect: { tab: TabId, x: int({ min: 0, max: 20_000 }), y: int({ min: 0, max: 20_000 }) },
	"clear-diagnostics": {},
} as const;

/** A command's name. */
export type CommandName = keyof typeof COMMANDS;

/** One command: its name and what it takes. */
export type Command = {
	[Name in CommandName]: { readonly name: Name } & Static<ReturnType<typeof obj<(typeof COMMANDS)[Name]>>>;
}[CommandName];

// Cast: a union built from the table has the members `Command` lists; TypeScript can't follow the mapping.
function commandSchema<T extends Partial<typeof COMMANDS>>(commands: T): Schema<Extract<Command, { name: keyof T }>> {
	return union(
		Object.entries(commands).map(([name, fields]) => obj({ name: lit(name), ...fields })) as never,
	) as unknown as Schema<Extract<Command, { name: keyof T }>>;
}

export const Command = commandSchema(COMMANDS);

/** What a command answers: its value, or why not, in words an agent and a person read. */
export const CommandAnswer = union([
	obj({ ok: lit(true), value: unknown() }),
	obj({ ok: lit(false), code: str(), error: str() }),
]);

/** What a command answers (see `CommandAnswer`). */
export type CommandAnswer = Static<typeof CommandAnswer>;

/** A JavaScript dialog a page shows: nothing on it goes on until someone answers. */
export const Dialog = obj({
	type: described(str(), "alert, confirm, prompt or beforeunload."),
	message: str(),
	text: described(str(), "What a prompt suggests."),
	url: str(),
});

/** A JavaScript dialog (see `Dialog`). */
export type Dialog = Static<typeof Dialog>;

/** One tab. */
export const Tab = obj({
	id: int(),
	title: str(),
	url: str(),
	loading: bool(),
	back: bool(),
	forward: bool(),
	/** Why its page ended: it ran out of memory, or it crashed; null while it runs. */
	crashed: union([oneOf("memory", "crash"), nul()]),
	dialog: bool(),
});

/** One tab (see `Tab`). */
export type Tab = Static<typeof Tab>;

/** A browser as it is now: whether its Chromium runs (else why not), its tabs, and the active one's dialog. */
export const BrowserState = obj({
	status: oneOf("starting", "ready", "stopped"),
	problem: union([str(), nul()]),
	tabs: arr(Tab),
	active: union([int(), nul()]),
	dialog: union([Dialog, nul()]),
});

/** A browser as it is now (see `BrowserState`). */
export type BrowserState = Static<typeof BrowserState>;

/** The browser kind's one view. */
export const WindowView = browserPlugin.view("window");

/** A browser on a machine (see the file's head). */
const windowV1 = browserPlugin.thing("window", {
	version: 1,
	make: { atLeast: editor },
	state: {
		/** The machine its Chromium runs on; none only while the browser is being removed. */
		machine: union([MachineId, nul()]),
	},
	methods: {
		/**
		 * The address of the live socket, signed in once for the calling person. Its socket drives with Use here and on the
		 * machine, watches with less; refused for a person who may not even see the machine.
		 */
		attach: method(obj({}), obj({ url: str() })),
		/** Runs one command; the machine rule is checked for the caller at each. */
		command: method(obj({ command: commandSchema(commandsV1) }), CommandAnswer),
	},
	ticks: {
		read: { label: messages.message("tickRead"), gives: ["machine", "attach"], atLeast: viewer },
		use: { label: messages.message("tickUse"), gives: ["read", "command"], atLeast: participant },
	},
	input: obj({ machine: MachineId, url: opt(Address) }),
});

/** Pause is shared by everyone watching, but only a person with Use can change it. */
export const WindowKind = windowV1.evolve((edit) =>
	edit
		.args("command", obj({ command: Command }))
		.addState("paused", bool())
		.addMethod("setPaused", obj({ paused: bool() }), nul())
		.changeTick("read", { gives: ["machine", "attach", "paused"] })
		.changeTick("use", { gives: ["read", "command", "setPaused"] }),
);

/** A browser's id. */
export type WindowId = IdOf<typeof WindowKind>;

/** A browser's id as a schema (see `WindowId`). */
export const WindowId = str<WindowId>();
