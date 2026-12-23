// The helpers on the machines (`helper/helper.mjs`), as the server reaches them: installed and started through a
// machine's own environment, asked over HTTP on that machine's 127.0.0.1 by the machine's own fetch, so no port of it is
// forwarded or public. Each request carries the helper's token, which only the machine account the Pi works as can read
// (`run.json`, mode 600). A host is reached anew for each use. Nothing here checks a caller: who asks did.

import {
	BACKGROUND_CONTEXT,
	type Context,
	contribute,
	type FacetHost,
	type PiRoamPrincipal,
	type Reference,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import type { Things } from "@earendil-works/pi-roam/v1/server";
import { Things as ThingsObject } from "@earendil-works/pi-roam/v1/server";
import {
	MachineConnections,
	type MachineHost,
	type MachineKeep,
	reachMachine,
} from "@earendil-works/pi-roam/v1/server/environments";
import type { Command, CommandAnswer, WindowId } from "./contract.ts";
import { HELPER_FILES, HELPER_VERSION } from "./helper.generated.ts";
import type { TroubleCode } from "./own.ts";
import { browserPlugin } from "./plugin.ts";
import type { Place } from "./store.ts";

/** Why a machine can't run a browser: `code` for the page's words, `detail` the machine's own. */
export class Trouble extends Error {
	readonly code: TroubleCode;
	readonly detail: string;
	constructor(code: TroubleCode, detail: string) {
		super(`browser: ${TROUBLE_WORDS[code]}${detail === "" ? "" : ` (${detail})`}`);
		this.code = code;
		this.detail = detail;
	}
}

/** The troubles in words for logs and agents (the page has its own, `messages.ts`). */
const TROUBLE_WORDS: Readonly<Record<TroubleCode, string>> = {
	offline: "the machine can't be reached",
	limits: "the machine can't hold a browser to a memory limit of its own, so none is started there",
	node: "the machine has no Node.js 20 or newer, which the browser's helper needs",
	helper: "the browser's helper did not start on the machine",
};

/** Where a running helper listens, and its token. */
type Run = { readonly port: number; readonly token: string; readonly version: string };

/** The helpers of every machine, for one life of the plugin's server code. */
export const HelpersRegistry = browserPlugin.registry<Helpers, Helpers | undefined>("helpers", { version: 1 });

/** Serves `HelpersRegistry` on `host` with its one contribution. */
export function serveHelpers(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(HelpersRegistry, { compose: (table) => table[0]?.value });
	contribute(host, browserPlugin.id("helpers"), (self) => {
		const keep = self.registry(MachineConnections);
		self.contribute(HelpersRegistry, new Helpers(self.get(ThingsObject, {}), () => keep.value));
	});
}

/** The helpers, reached (see the file's head). */
export class Helpers {
	readonly #things: Reference<typeof Things>;
	readonly #keep: () => MachineKeep;
	readonly #runs = new Map<MachineId, Run>();
	readonly #starts = new Map<MachineId, Promise<Run>>();

	constructor(things: Reference<typeof Things>, keep: () => MachineKeep) {
		this.#things = things;
		this.#keep = keep;
	}

	/** Runs `command` in `browser`, which starts (at `place.url`) when it doesn't run. */
	async command(
		at: { readonly workspace: WorkspaceId; readonly browser: WindowId; readonly place: Place },
		command: Command,
		context: Context,
	): Promise<CommandAnswer> {
		const start = at.place.url === "" ? {} : { start: at.place.url };
		let response: Response;
		try {
			response = await this.#ask(at, "command", { ...command, ...start }, context, REPEATED.has(command.name));
		} catch (error) {
			if (!lost(error) || context.abortSignal?.aborted) throw error;
			return { ok: false, code: "restarted", error: RESTARTED };
		}
		// The helper's answer, whose shape `CommandAnswer` is; the method's schema checks it on its way out.
		return (await response.json()) as CommandAnswer;
	}

	/** Passes a viewer's messages on, in order. */
	async input(
		at: { readonly workspace: WorkspaceId; readonly browser: WindowId; readonly place: Place },
		viewer: string,
		messages: readonly unknown[],
		context: Context,
	): Promise<void> {
		await (await this.#ask(at, "input", { viewer, messages }, context)).body?.cancel();
	}

	/** What `viewer` is shown, as the helper streams it until `context` aborts. */
	async stream(
		at: { readonly workspace: WorkspaceId; readonly browser: WindowId; readonly place: Place },
		viewer: string,
		context: Context,
	): Promise<ReadableStream<Uint8Array>> {
		const query = new URLSearchParams({ viewer, ...(at.place.url === "" ? {} : { start: at.place.url }) });
		const response = await this.#ask(at, `stream?${query}`, undefined, context, true);
		if (response.body === null) throw new Trouble("helper", "no stream");
		return response.body;
	}

	/**
	 * Ends `browser` on its machine and deletes its profile there. The browser's place in the Pi is gone by now, so the
	 * machine is reached by its kind.
	 */
	async remove(browser: WindowId, { machine, machineKind }: Place, context: Context): Promise<void> {
		// A folder is deleted by this name.
		if (!/^[A-Za-z0-9_-]{8,80}$/.test(browser)) throw new Error("browser: not a browser's id");
		const host = await this.#keep().reach(machine, machineKind, context);
		if (host === undefined) return;
		const folder = await this.#folder(host, context);
		const run = await runOf(host, folder, context);
		if (run !== undefined) {
			const { status } = await send(host, run, `/browsers/${browser}/remove`, {}, context);
			if (status === 200) return;
		}
		const removed = await host.env.remove(`${folder}/browsers/${browser}`, { recursive: true, force: true }, context);
		if (!removed.ok) throw removed.error;
	}

	/**
	 * One request to the helper that runs `browser`; a helper gone meanwhile is started again, once. A request that may
	 * have reached the one that went is sent again only where `repeat` says that doing it twice is doing it once.
	 */
	async #ask(
		{ workspace, browser, place }: { workspace: WorkspaceId; browser: WindowId; place: Place },
		path: string,
		body: unknown,
		context: Context,
		repeat = false,
	): Promise<Response> {
		const { machine } = place;
		for (let again = false; ; again = true) {
			let host: MachineHost | undefined;
			try {
				host = await reachMachine(this.#things, this.#keep(), workspace, machine, context);
			} catch (error) {
				context.abortSignal?.throwIfAborted();
				throw new Trouble("offline", wordsOf(error));
			}
			if (host === undefined) throw new Trouble("offline", "");
			const run = this.#runs.get(machine) ?? (await this.#started(machine, host));
			context.abortSignal?.throwIfAborted();
			try {
				const response = await send(host, run, `/browsers/${browser}/${path}`, body, context);
				if (response.status === 200) return response;
				await response.body?.cancel();
				// Another program took the port, or another helper runs now.
				if (again) throw new Trouble("helper", `status ${response.status}`);
			} catch (error) {
				context.abortSignal?.throwIfAborted();
				if (lost(error) && this.#runs.get(machine) === run) this.#runs.delete(machine);
				if (again || error instanceof Trouble || !(refused(error) || (repeat && lost(error)))) throw error;
			}
			if (this.#runs.get(machine) === run) this.#runs.delete(machine);
		}
	}

	/** Machine `machine`'s helper, running; one start at a time, whoever asks. */
	#started(machine: MachineId, host: MachineHost): Promise<Run> {
		let start = this.#starts.get(machine);
		if (start === undefined) {
			// No caller's context: others wait for the same start.
			start = this.#start(host, withAbortSignal(AbortSignal.timeout(START_MS), BACKGROUND_CONTEXT))
				.then((run) => {
					this.#runs.set(machine, run);
					return run;
				})
				.finally(() => this.#starts.delete(machine));
			this.#starts.set(machine, start);
		}
		return start;
	}

	async #start(host: MachineHost, context: Context): Promise<Run> {
		if (host.platform === "windows") throw new Trouble("limits", "it needs Linux with systemd");
		const folder = await this.#folder(host, context);
		const running = await runOf(host, folder, context);
		if (running?.version === HELPER_VERSION) return running;
		const home = `${folder}/helper-${HELPER_VERSION}`;
		for (const [name, text] of Object.entries(HELPER_FILES)) {
			const written = await host.env.writeFile(`${home}/${name}`, text, context);
			if (!written.ok) throw new Trouble("helper", written.error.message);
		}
		let said = "";
		const done = await host.env.exec(
			startScript(`${home}/helper.mjs`, folder),
			{
				timeout: START_MS / 1000,
				onOutput: (text) => {
					said = (said + text).slice(-1000);
				},
			},
			context,
		);
		if (!done.ok) throw new Trouble("helper", done.error.message);
		if (done.value.exitCode === NO_NODE) throw new Trouble("node", "");
		if (done.value.exitCode === NO_LIMITS) throw new Trouble("limits", said.trim().slice(-300));
		const run = await runOf(host, folder, context);
		if (run === undefined) throw new Trouble("helper", said.trim().slice(-300));
		return run;
	}

	/** This Pi's folder on `host`: its helper's, and the browsers' profiles. Another Pi there has its own. */
	async #folder(host: MachineHost, context: Context): Promise<string> {
		return `${host.home}/.local/share/bscott.browser/${await this.#things.pi({}, context)}`;
	}
}

/** The longest a helper's start may take, a slow machine's first run of Node included. */
const START_MS = 40_000;

/** What the start script exits with when it finds no Node.js to run the helper. */
const NO_NODE = 86;

/** What the helper exits with where the machine can't limit its memory (`helper.mjs`). */
const NO_LIMITS = 87;

/** `text` as one word of a POSIX shell. */
function word(text: string): string {
	return `'${text.replaceAll("'", `'\\''`)}'`;
}

/**
 * Finds a Node.js of version 20 or newer and has it start the helper. A machine's commands may run without the person's
 * shell setup, so the usual places are looked through too; the server's own Node.js last (on the server's machine).
 */
function startScript(helper: string, folder: string): string {
	return [
		`for node in "$(command -v node)" "$HOME/.local/bin/node" "$HOME/node/bin/node" /usr/local/bin/node`,
		`/usr/bin/node "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.volta/bin/node`,
		`${word(process.execPath)}; do`,
		`[ -x "$node" ] && "$node" -e 'process.exit(parseInt(process.versions.node) >= 20 ? 0 : 1)' 2>/dev/null`,
		`&& exec "$node" ${word(helper)} ensure ${word(folder)}; done; exit ${NO_NODE}`,
	].join(" ");
}

/** The helper that answers in `folder` now; none when none does. */
async function runOf(host: MachineHost, folder: string, context: Context): Promise<Run | undefined> {
	const text = await host.env.readTextFile(`${folder}/run.json`, context);
	if (!text.ok) return undefined;
	let run: Run;
	try {
		run = JSON.parse(text.value) as Run;
	} catch {
		return undefined;
	}
	if (!Number.isInteger(run.port) || typeof run.token !== "string") return undefined;
	try {
		const response = await send(host, run, "/health", undefined, context);
		if (response.status !== 200) return void (await response.body?.cancel());
		return { ...run, version: String(((await response.json()) as { version?: unknown }).version) };
	} catch {
		context.abortSignal?.throwIfAborted();
		return undefined;
	}
}

/** One request to a helper: a GET without `body`, else a POST of it as JSON. */
function send(host: MachineHost, run: Run, path: string, body: unknown, context: Context): Promise<Response> {
	return host.fetch(`http://127.0.0.1:${run.port}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: {
			authorization: `Bearer ${run.token}`,
			...(body === undefined ? {} : { "content-type": "application/json" }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
		redirect: "error",
		signal: context.abortSignal ?? null,
	});
}

/** The commands that only look or go somewhere: done twice, they are done once. */
const REPEATED: ReadonlySet<Command["name"]> = new Set([
	"state",
	"start",
	"goto",
	"reload",
	"snapshot",
	"screenshot",
	"console",
	"scroll",
	"wait",
]);

/** What a command that acts on a page answers when the helper went while it was out. */
const RESTARTED =
	"The browser restarted while this was under way. Look at the page before you try again: it may have been done.";

/** Whether nothing listened: the request reached no helper. */
function refused(error: unknown): boolean {
	return codesOf(error).includes("ECONNREFUSED");
}

/** Whether the helper went while the request was out, so nobody knows what came of it. */
function lost(error: unknown): boolean {
	return codesOf(error).some((code) => ["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"].includes(String(code)));
}

/** An error's codes: Node's fetch has its in the cause, pi-env's in the error itself. */
function codesOf(error: unknown): readonly unknown[] {
	return [error, (error as { readonly cause?: unknown } | undefined)?.cause].map(
		(one) => (one as { readonly code?: unknown } | undefined)?.code,
	);
}

/** An error's words. */
function wordsOf(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}
