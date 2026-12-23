// The page's end of a browser's live socket (`own.ts`), kept connected, a fresh address for each attempt. It holds what
// the view shows as one snapshot (`shown`, for `useSyncExternalStore`), draws the pictures into the view's canvas and
// says when each was drawn, and sends what the person does. A close that is no end (a reload of the plugin, a lost
// network, a change of the person's access) is followed by a new socket; the helper then sends all it has anew.

import {
	type ConnectionState,
	type Context,
	isChordError,
	keepConnected,
	type LoopEnvironment,
	type LoopLink,
	type SocketEvents,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { Action } from "@earendil-works/pi-roam/v1/web";
import type { BrowserState, Command, CommandAnswer } from "./contract.ts";
import {
	type Choice,
	CLOSE_FORBIDDEN,
	CLOSE_GONE,
	CLOSE_TROUBLE,
	FRAME_HEAD,
	PING_MS,
	type ServerMessage,
	type TroubleCode,
	type ViewerMessage,
} from "./own.ts";

/** What the view shows of a browser. */
export type Shown = {
	readonly connection: ConnectionState;
	readonly drives: boolean;
	readonly state: BrowserState | undefined;
	/** Why the machine can't run it. */
	readonly trouble: { readonly code: TroubleCode; readonly detail: string } | undefined;
	/** Why no socket is opened again: the browser gone, no longer the person's to see, or the refusal itself. */
	readonly over: "gone" | "forbidden" | { readonly error: unknown } | undefined;
	/** A `<select>`'s choices, open now. */
	readonly choosing: { readonly options: readonly Choice[]; readonly chosen: number } | undefined;
	readonly notice: { readonly kind: "download" | "upload"; readonly name: string } | undefined;
	readonly cursor: string;
	/** Whether a field of the page has the focus. */
	readonly editable: boolean;
	/** Where an agent clicked last, in the page's pixels; `n` tells one click from the next. */
	readonly pointer: { readonly x: number; readonly y: number; readonly n: number } | undefined;
	/** The page's size in its own pixels, as last drawn. */
	readonly size: { readonly width: number; readonly height: number } | undefined;
};

const NOTHING: Shown = {
	connection: "connecting",
	drives: false,
	state: undefined,
	trouble: undefined,
	over: undefined,
	choosing: undefined,
	notice: undefined,
	cursor: "default",
	editable: false,
	pointer: undefined,
	size: undefined,
};

/** A socket silent this long missed three of the helper's pings: it is replaced. */
const SILENCE_MS = 3 * PING_MS;

const COPY_MS = 5_000;

/** One browser's live view, connected from `start` until `stop`. */
export class BrowserSession {
	readonly #attach: (context: Context) => Promise<{ readonly url: string }>;
	readonly #runOf: () => Action["overlap"];
	readonly #listeners = new Set<() => void>();
	#shown = NOTHING;
	#loop: { stop(): void } | undefined;
	#socket: WebSocket | undefined;
	#canvas: HTMLCanvasElement | undefined;
	#drawn = 0;
	#final = false;
	#asked = 0;
	readonly #answers = new Map<number, (answer: CommandAnswer) => void>();
	readonly #copies = new Map<number, (text: string) => void>();
	/** What the server must know of this pane at each new socket. */
	#view: Extract<ViewerMessage, { type: "view" }> | undefined;
	#seen = true;
	#moving: ViewerMessage | undefined;
	#frame = 0;

	/** `attach` answers the socket's address, asked through the view's latest run at each attempt. */
	constructor(attach: (context: Context) => Promise<{ readonly url: string }>, runOf: () => Action["overlap"]) {
		this.#attach = attach;
		this.#runOf = runOf;
	}

	readonly subscribe = (changed: () => void): (() => void) => {
		this.#listeners.add(changed);
		return () => this.#listeners.delete(changed);
	};
	readonly shown = (): Shown => this.#shown;

	#show(change: Partial<Shown>): void {
		this.#shown = { ...this.#shown, ...change };
		for (const listener of this.#listeners) listener();
	}

	/** Connects, and stays connected; after `trouble` or an end, the person's Try again. */
	start(): void {
		this.#loop?.stop();
		this.#final = false;
		this.#show({ ...NOTHING, size: this.#shown.size });
		this.#loop = keepConnected({
			open: (events) => this.#open(events),
			onState: (connection) => this.#show({ connection }),
			canRetry: async () => !this.#final,
			environment: pageEnvironment(),
		});
	}

	stop(): void {
		cancelAnimationFrame(this.#frame);
		this.#loop?.stop();
		this.#loop = undefined;
	}

	/** Draws into `canvas` from now on. */
	drawInto(canvas: HTMLCanvasElement | undefined): void {
		this.#canvas = canvas;
	}

	/* What the person does */

	send(...messages: readonly ViewerMessage[]): void {
		const moving = this.#moving;
		this.#moving = undefined;
		const all = moving === undefined ? messages : [moving, ...messages];
		if (all.length > 0 && this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(all));
	}

	/** Sends `message`, a move, with the next picture of this page: only the last place counts. */
	move(message: ViewerMessage): void {
		// A wheel's turns add up; another kind of move goes first.
		if (this.#moving !== undefined && this.#moving.type !== message.type) this.send();
		const before = this.#moving;
		this.#moving =
			before?.type === "wheel" && message.type === "wheel"
				? { ...message, dx: before.dx + message.dx, dy: before.dy + message.dy }
				: message;
		if (this.#frame !== 0) return;
		this.#frame = requestAnimationFrame(() => {
			this.#frame = 0;
			this.send();
		});
	}

	/** The pane's size, now and for each new socket. */
	view(view: Extract<ViewerMessage, { type: "view" }>): void {
		const now = this.#view;
		if (
			now?.width === view.width &&
			now.height === view.height &&
			now.scale === view.scale &&
			now.touch === view.touch
		)
			return;
		this.#view = view;
		this.send(view);
	}

	seen(seen: boolean): void {
		if (this.#seen === seen) return;
		this.#seen = seen;
		this.send({ type: "seen", seen });
	}

	/** Runs `command`; its answer, or none when the connection went meanwhile. */
	command(command: Command): Promise<CommandAnswer | undefined> {
		if (this.#socket?.readyState !== WebSocket.OPEN) return Promise.resolve(undefined);
		const id = ++this.#asked;
		return new Promise((resolve) => {
			this.#answers.set(id, resolve);
			this.send({ type: "command", id, command });
		});
	}

	/** What is selected on the page (`""`: nothing, or no answer). */
	copy(): Promise<string> {
		const id = ++this.#asked;
		return new Promise((resolve) => {
			const timer = setTimeout(() => done(""), COPY_MS);
			const done = (text: string) => {
				clearTimeout(timer);
				this.#copies.delete(id);
				resolve(text);
			};
			this.#copies.set(id, done);
			this.send({ type: "copy", id });
		});
	}

	/** Chooses choice `index` of the open `<select>`; -1: none. */
	choose(index: number): void {
		this.#show({ choosing: undefined });
		this.send({ type: "select", index });
	}

	hideNotice(): void {
		this.#show({ notice: undefined });
	}

	/* What the server tells */

	#told(message: ServerMessage): void {
		switch (message.type) {
			case "hello":
				this.#show({ drives: message.drives, trouble: undefined });
				break;
			case "state": {
				const { type: _, ...state } = message;
				const moved = state.active !== this.#shown.state?.active;
				this.#show({ state, ...(moved ? { choosing: undefined, cursor: "default", editable: false } : {}) });
				break;
			}
			case "trouble":
				this.#show({ trouble: { code: message.code, detail: message.detail } });
				break;
			case "answer":
				this.#answers.get(message.id)?.(message.answer);
				this.#answers.delete(message.id);
				break;
			case "cursor":
				this.#show({ cursor: message.cursor });
				break;
			case "focus":
				this.#show({ editable: message.editable });
				break;
			case "select":
				this.#show({ choosing: { options: message.options, chosen: message.chosen } });
				break;
			case "copied":
				this.#copies.get(message.id)?.(message.text);
				break;
			case "pointer":
				this.#show({ pointer: { x: message.x, y: message.y, n: (this.#shown.pointer?.n ?? 0) + 1 } });
				break;
			case "notice":
				this.#show({ notice: { kind: message.kind, name: message.name } });
				break;
			case "ping":
				break;
		}
	}

	/** Draws one picture, unless a later one was faster, and says it was drawn: the helper sends the next then. */
	async #draw(bytes: ArrayBuffer, socket: WebSocket): Promise<void> {
		const head = new DataView(bytes, 0, FRAME_HEAD);
		const number = head.getUint32(0);
		const size = { width: head.getUint16(4), height: head.getUint16(6) };
		try {
			const picture = await createImageBitmap(new Blob([new Uint8Array(bytes, FRAME_HEAD)], { type: "image/jpeg" }));
			const canvas = this.#canvas;
			if (canvas !== undefined && number > this.#drawn && this.#socket === socket) {
				this.#drawn = number;
				if (canvas.width !== picture.width || canvas.height !== picture.height) {
					canvas.width = picture.width;
					canvas.height = picture.height;
				}
				canvas.getContext("2d")?.drawImage(picture, 0, 0);
				const { size: before } = this.#shown;
				if (before?.width !== size.width || before.height !== size.height) this.#show({ size });
			}
			picture.close();
		} finally {
			if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify([{ type: "ack", frame: number }]));
		}
	}

	/** One attempt: an address, then the socket. Closing the link ends it at once, whatever it had come to. */
	#open(events: SocketEvents): LoopLink {
		const listeners: (() => void)[] = [];
		const abort = new AbortController();
		let socket: WebSocket | undefined;
		let silence: ReturnType<typeof setTimeout> | undefined;
		const end = () => {
			if (abort.signal.aborted) return;
			abort.abort();
			clearTimeout(silence);
			if (socket !== undefined && socket.readyState <= WebSocket.OPEN) socket.close();
			if (this.#socket === socket) {
				this.#socket = undefined;
				for (const answer of this.#answers.values()) answer({ ok: false, code: "lost", error: "" });
				this.#answers.clear();
			}
			for (const listener of listeners) listener();
		};
		const heard = () => {
			events.received();
			clearTimeout(silence);
			silence = setTimeout(end, SILENCE_MS);
		};
		void this.#runOf()(async (ctx) => {
			try {
				return { url: (await this.#attach(withAbortSignal(abort.signal, ctx))).url };
			} catch (error) {
				// Refused for good; anything else (the link down, the plugin restarting) is tried again.
				if (isChordError(error) && ["forbidden", "gone", "invalid"].includes(error.code)) return { error };
				throw error;
			}
		}).then((attached) => {
			if (abort.signal.aborted) return;
			if (attached.kind !== "done") return end();
			if ("error" in attached.value) {
				this.#final = true;
				this.#show({ over: { error: attached.value.error } });
				return end();
			}
			const opened = new WebSocket(socketUrl(attached.value.url, location));
			socket = opened;
			opened.binaryType = "arraybuffer";
			opened.onopen = () => {
				if (abort.signal.aborted) return;
				this.#socket = opened;
				this.#drawn = 0;
				events.opened();
				heard();
				this.#show({ choosing: undefined });
				if (this.#view !== undefined) this.send(this.#view);
				if (!this.#seen) this.send({ type: "seen", seen: false });
			};
			opened.onmessage = ({ data }) => {
				if (abort.signal.aborted) return;
				heard();
				if (data instanceof ArrayBuffer) void this.#draw(data, opened).catch(() => {});
				else this.#told(JSON.parse(String(data)) as ServerMessage);
			};
			opened.onclose = ({ code }) => {
				if (abort.signal.aborted) return;
				if (code === CLOSE_GONE || code === CLOSE_FORBIDDEN || code === CLOSE_TROUBLE) {
					this.#final = true;
					if (code !== CLOSE_TROUBLE) this.#show({ over: code === CLOSE_GONE ? "gone" : "forbidden" });
				}
				end();
			};
		});
		return {
			onClose: (listener) => {
				if (abort.signal.aborted) listener();
				else listeners.push(listener);
			},
			close: end,
		};
	}
}

/** The socket's address for `url`: a path of the page's own origin, or a whole address. */
export function socketUrl(url: string, page: { readonly protocol: string; readonly host: string }): string {
	if (/^wss?:\/\//.test(url)) return url;
	if (/^https?:\/\//.test(url)) return url.replace(/^http/, "ws");
	return `${page.protocol === "https:" ? "wss" : "ws"}://${page.host}${url}`;
}

/** The page's clock and wakes for the connection loop. */
function pageEnvironment(): LoopEnvironment {
	return {
		now: () => Date.now(),
		after: (ms, callback) => {
			const timer = setTimeout(callback, ms);
			return () => clearTimeout(timer);
		},
		online: () => navigator.onLine,
		onWake: (listener) => {
			const over = new AbortController();
			const { signal } = over;
			window.addEventListener("online", listener, { signal });
			window.addEventListener("pageshow", (event) => event.persisted && listener(), { signal });
			document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && listener(), {
				signal,
			});
			return () => over.abort();
		},
	};
}
