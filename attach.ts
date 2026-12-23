// The live socket (`own.ts`): one page's view of a browser. Signed in by the single-use address `attach` answered, it is
// the person's for its whole life: it holds the browser as them and follows their access to the browser's machine. With
// Use on both it drives; with less it watches, and nothing it sends but its picture acknowledgements goes on. Losing
// sight of either closes it for good; a change between driving and watching, or access that can't be followed any more,
// closes it so the page attaches again and both are read anew. From the moment a close begins nothing it sends counts.
//
// It relays between the page and the helper on the machine: the helper's stream to the socket, the page's messages in
// batches, one request at a time, so they arrive in order.

import {
	type Ctx,
	checkValue,
	contribute,
	type FacetHost,
	isChordError,
	type PiRoamPrincipal,
	type Reference,
	type Static,
	uuidv7,
	WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { type MachineAccess, type MachineId, type MachineRow, Machines } from "@earendil-works/pi-roam/v1/environments";
import { abortWhenLost, Http, type HttpRequest, type WebSocketHandle } from "@earendil-works/pi-roam/v1/server";
import { type CommandAnswer, WindowId, WindowKind } from "./contract.ts";
import { type Helpers, HelpersRegistry, Trouble } from "./helpers.ts";
import {
	ATTACH_PATH,
	CLOSE_ACCESS,
	CLOSE_FORBIDDEN,
	CLOSE_GONE,
	CLOSE_RESTART,
	CLOSE_TROUBLE,
	CommandMessage,
	DriveMessage,
	type ServerMessage,
	WatchMessage,
} from "./own.ts";
import { browserPlugin } from "./plugin.ts";
import { BrowserStore, type Place } from "./store.ts";

/** The most a socket may hold unsent: a page that reads none of it is cut off (it attaches again). */
const BACKLOG_MAX = 16 * 1024 * 1024;

/** The most messages that wait for the helper: past it the oldest are pointless, and the socket is cut off. */
const WAITING_MAX = 5_000;

/** Serves the live socket on `host`. */
export function serveAttach(host: FacetHost<PiRoamPrincipal>): void {
	contribute(host, browserPlugin.id("attach"), (self) => {
		const helpers = self.registry(HelpersRegistry);
		self.contribute(Http, {
			sockets: {
				[`${ATTACH_PATH}/:workspace/:browser`]: (socket, request, ctx) =>
					attach(socket, request, helpers.value, ctx),
			},
		});
	});
}

async function attach(
	socket: WebSocketHandle,
	request: HttpRequest,
	helpers: Helpers | undefined,
	ctx: Ctx,
): Promise<void> {
	const { workspace: asked, browser: named } = request.params;
	// The address is the page's: each part checked against its schema.
	if (
		asked === undefined ||
		named === undefined ||
		checkValue(WorkspaceId, asked) !== undefined ||
		checkValue(WindowId, named) !== undefined ||
		ctx.principal?.kind !== "person"
	) {
		return socket.close(CLOSE_GONE, "gone");
	}
	if (helpers === undefined) return socket.close(CLOSE_RESTART, "restart");
	const workspace = asked as WorkspaceId;
	const browser = named as WindowId;

	// What the page sends while its access is read waits here: nothing of it counts before.
	const early: string[] = [];
	const wait = (data: unknown) => void early.push(String(data));
	socket.on("message", wait);

	let window: Reference<typeof WindowKind.contract> | undefined;
	let machines: Reference<typeof Machines> | undefined;
	const over = new AbortController();
	socket.once("close", () => over.abort());
	try {
		window = await ctx.get(WindowKind.contract, { workspace, thing: browser });
		machines = await ctx.get(Machines, { workspace });
	} catch (error) {
		window?.release();
		if (!isChordError(error) || error.code !== "forbidden") throw error;
		return socket.close(CLOSE_FORBIDDEN, "forbidden");
	}
	const held = window;
	const rule = machines;
	over.signal.addEventListener("abort", () => {
		held.release();
		rule.release();
	});
	if (over.signal.aborted) return;
	const place = await (await ctx.get(BrowserStore, {})).read({ browser }, ctx);
	if (place === null || held.attach === undefined) return socket.close(CLOSE_GONE, "gone");

	// One follow of the machine rule for the socket's life: the access now, then each change of it.
	const watch = await rule.machines.watch(ctx);
	over.signal.addEventListener("abort", () => void watch.stop());
	const access = accessOf(watch.value.rows, place.machine);
	if (access === "none") return socket.close(CLOSE_FORBIDDEN, "forbidden");
	const drives = access === "use" && held.command !== undefined;
	watch.start(async (call) => {
		if (call.kind === "failed") return socket.close(CLOSE_ACCESS, "access");
		const now = accessOf(call.value.rows, place.machine);
		if (now === "none") socket.close(CLOSE_FORBIDDEN, "forbidden");
		else if (now !== access) socket.close(CLOSE_ACCESS, "access");
	});
	void watch.closed.then((ended) => {
		if (ended.kind !== "stopped") socket.close(CLOSE_ACCESS, "access");
	});
	closeWhenLost(held, "attach", socket, CLOSE_FORBIDDEN, over.signal, ctx);
	if (drives) closeWhenLost(held, "command", socket, CLOSE_ACCESS, over.signal, ctx);
	// Given meanwhile: the page attaches again and drives.
	else if (access === "use") void whenGiven(held, socket, over.signal, ctx);

	if (over.signal.aborted) return;
	const relay = new Relay(socket, helpers, { workspace, browser, place }, drives, over.signal, ctx);
	socket.off("message", wait);
	socket.on("message", (data: unknown) => relay.received(String(data)));
	for (const text of early) relay.received(text);
	await relay.run();
}

/** Closes `socket` with `code` once `held` no longer has `member` (its tick withheld, the browser gone). */
function closeWhenLost(
	held: Reference<typeof WindowKind.contract>,
	member: "attach" | "command",
	socket: WebSocketHandle,
	code: number,
	over: AbortSignal,
	ctx: Ctx,
): void {
	const lost = new AbortController();
	lost.signal.addEventListener("abort", () => socket.close(code, "lost"), { once: true });
	abortWhenLost(held, member, lost, withAbortSignal(over, ctx));
}

/** Closes `socket` for a new attach once `held` gives driving. */
async function whenGiven(
	held: Reference<typeof WindowKind.contract>,
	socket: WebSocketHandle,
	over: AbortSignal,
	ctx: Ctx,
): Promise<void> {
	const watch = await held.state.watch(ctx).catch(() => undefined);
	if (watch === undefined) return;
	if (over.aborted) return void watch.stop();
	over.addEventListener("abort", () => void watch.stop());
	watch.start(async () => {
		if (held.command !== undefined) socket.close(CLOSE_ACCESS, "access");
	});
}

/** The person's access to `machine`, as `rows` say (none without a row). */
function accessOf(rows: readonly Static<typeof MachineRow>[], machine: MachineId): MachineAccess {
	return rows.find((row) => row.machine === machine)?.access ?? "none";
}

/** One socket and the helper's stream behind it. */
class Relay {
	readonly #socket: WebSocketHandle;
	readonly #helpers: Helpers;
	readonly #at: { readonly workspace: WorkspaceId; readonly browser: WindowId; readonly place: Place };
	readonly #drives: boolean;
	readonly #ctx: Ctx;
	readonly #viewer: string = uuidv7();
	readonly #over: AbortSignal;
	#waiting: unknown[] = [];
	#sending = false;
	#streaming = false;

	constructor(
		socket: WebSocketHandle,
		helpers: Helpers,
		at: { readonly workspace: WorkspaceId; readonly browser: WindowId; readonly place: Place },
		drives: boolean,
		over: AbortSignal,
		ctx: Ctx,
	) {
		this.#socket = socket;
		this.#helpers = helpers;
		this.#at = at;
		this.#drives = drives;
		this.#over = over;
		this.#ctx = ctx;
	}

	/** Relays the helper's stream until either side ends. */
	async run(): Promise<void> {
		const context = withAbortSignal(this.#over, this.#ctx);
		this.#tell({ type: "hello", drives: this.#drives });
		try {
			const stream = await this.#helpers.stream(this.#at, this.#viewer, context);
			this.#streaming = true;
			this.#pump();
			let left: Uint8Array = new Uint8Array(0);
			for await (const chunk of stream) {
				let bytes = left.length === 0 ? chunk : Buffer.concat([left, chunk]);
				for (;;) {
					if (bytes.length < 5) break;
					const size = new DataView(bytes.buffer, bytes.byteOffset).getUint32(1);
					if (bytes.length < 5 + size) break;
					this.#pass(bytes[0]!, bytes.subarray(5, 5 + size));
					bytes = bytes.subarray(5 + size);
				}
				// A copy: what is left must not keep the chunk.
				left = bytes.slice();
			}
			// The helper ended: its browser was removed, or it stopped.
			this.#socket.close(CLOSE_RESTART, "restart");
		} catch (error) {
			if (this.#over.aborted) return;
			if (error instanceof Trouble) {
				this.#tell({ type: "trouble", code: error.code, detail: error.detail });
				this.#socket.close(error.code === "offline" ? CLOSE_RESTART : CLOSE_TROUBLE, error.code);
			} else this.#socket.close(CLOSE_RESTART, "restart");
		}
	}

	/** One record of the helper's stream: a ping, a message, a picture. */
	#pass(kind: number, bytes: Uint8Array): void {
		if (this.#socket.readyState !== this.#socket.OPEN) return;
		if (this.#socket.bufferedAmount > BACKLOG_MAX) this.#socket.terminate();
		else if (kind === 0) this.#tell({ type: "ping" });
		else if (kind === 1) this.#socket.send(Buffer.from(bytes).toString("utf8"));
		else if (kind === 2) this.#socket.send(bytes, { binary: true });
	}

	#tell(message: ServerMessage): void {
		if (this.#socket.readyState === this.#socket.OPEN) this.#socket.send(JSON.stringify(message));
	}

	/** What the page sent: each message checked, and passed on only if this person may. */
	received(text: string): void {
		if (this.#socket.readyState !== this.#socket.OPEN) return;
		let messages: unknown;
		try {
			messages = JSON.parse(text);
		} catch {
			return;
		}
		if (!Array.isArray(messages)) return;
		for (const message of messages) {
			if (checkValue(WatchMessage, message) === undefined) this.#waiting.push(message);
			else if (!this.#drives) continue;
			else if (checkValue(DriveMessage, message) === undefined) this.#queue(message as Static<typeof DriveMessage>);
			else if (checkValue(CommandMessage, message) === undefined) {
				void this.#command(message as Static<typeof CommandMessage>);
			}
		}
		if (this.#waiting.length > WAITING_MAX) this.#socket.terminate();
		else this.#pump();
	}

	/** Queues `message`; a move takes the place of the move just before it: only where the pointer is now counts. */
	#queue(message: Static<typeof DriveMessage>): void {
		const last = this.#waiting.at(-1) as Static<typeof DriveMessage> | undefined;
		const moves =
			(message.type === "mouse" && last?.type === "mouse") || (message.type === "touch" && last?.type === "touch");
		if (moves && message.action === "move" && last.action === "move") this.#waiting.pop();
		this.#waiting.push(message);
	}

	/** Sends what waits, one request at a time. */
	#pump(): void {
		if (this.#sending || !this.#streaming || this.#waiting.length === 0) return;
		this.#sending = true;
		const messages = this.#waiting;
		this.#waiting = [];
		this.#helpers.input(this.#at, this.#viewer, messages, withAbortSignal(this.#over, this.#ctx)).then(
			() => {
				this.#sending = false;
				this.#pump();
			},
			() => {
				if (!this.#over.aborted) this.#socket.close(CLOSE_RESTART, "restart");
			},
		);
	}

	/** A command goes beside the input: one that waits (a page stopped by its dialog) must not hold up the answer to it. */
	async #command({ id, command }: Static<typeof CommandMessage>): Promise<void> {
		let answer: CommandAnswer;
		try {
			answer = await this.#helpers.command(this.#at, command, withAbortSignal(this.#over, this.#ctx));
		} catch (error) {
			if (this.#over.aborted) return;
			answer = { ok: false, code: error instanceof Trouble ? error.code : "failed", error: String(error) };
		}
		this.#tell({ type: "answer", id, answer });
	}
}
