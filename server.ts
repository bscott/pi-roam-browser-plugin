// The browser kind on the server: where each browser runs, its commands, the address of its live socket, and what a make
// and a removal do. The things layer admits; the machine rule is asked here at every call, as a machine is another thing:
// a person needs Use on it, an agent Work.

import {
	ChordError,
	type Context,
	type Ctx,
	callerKeyOf,
	defineFacet,
	forbidden,
	invalid,
	method,
	obj,
	type PiRoamPrincipal,
	reportWarning,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { callerOf, Things, thingServer } from "@earendil-works/pi-roam/v1/server";
import {
	checkMachine,
	machineAccess,
	machineAnswer,
	machineDenial,
} from "@earendil-works/pi-roam/v1/server/environments";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { serveAttach } from "./attach.ts";
import { WindowId, WindowKind } from "./contract.ts";
import { type Helpers, HelpersRegistry, serveHelpers, Trouble } from "./helpers.ts";
import { messages } from "./messages.ts";
import { attachPath } from "./own.ts";
import { AgentCommands } from "./pause.ts";
import { browserPlugin } from "./plugin.ts";
import { BrowserStore, Pause, type Place, serveStore } from "./store.ts";

/** Ends removed browsers on their machines, for the kind's `deleted` (which has only a context). */
const Remover = browserPlugin.local("remover", {
	version: 1,
	params: {},
	members: { remove: method(obj({ browser: WindowId })) },
});

export default defineFacet((host) => {
	serveStore(host);
	serveHelpers(host);
	serveAttach(host);
	host.serve(Remover, (_params, self) => {
		const helpers = self.registry(HelpersRegistry);
		const store = self.get(BrowserStore, {});
		return {
			remove: async ({ browser }, ctx) => {
				const place = await store.read({ browser }, ctx);
				if (place === null) return null;
				try {
					await live(helpers.value).remove(browser, place, ctx);
				} catch (error) {
					// The machine is away or gone: the browser goes from the Pi all the same, its profile stays there.
					reportWarning(`browser: ${browser}'s profile stays on its machine: ${String(error)}`, ctx);
				}
				await store.clear({ browser }, ctx);
				return null;
			},
		};
	});
	const agents = new AgentCommands();
	thingServer(host, WindowKind, {
		values: [Pause],
		accepts: { 1: { methods: { command: { args: (old) => old } } } },
		implement: ({ thing, workspace, caller, self }) => {
			const pause = Pause.at(self, thing);
			const store = self.get(BrowserStore, {});
			const things = self.get(Things, {});
			const signIns = self.get(SignIns, {});
			const helpers = self.registry(HelpersRegistry);
			const rows = self.liveQuery(store.places.of, { browser: thing }, { first: 1 });
			const placeNow = async (ctx: Ctx<PiRoamPrincipal>): Promise<Place> => {
				const place = await store.read({ browser: thing }, ctx);
				if (place === null)
					throw invalid("args", `browser: ${thing} is gone`, { message: messages.message("gone") });
				return place;
			};
			const usable = async (ctx: Ctx<PiRoamPrincipal>): Promise<Place> => {
				const place = await placeNow(ctx);
				checkMachine(place.machine, caller, await machineAnswer(things, workspace, place.machine, caller, ctx));
				ctx.abortSignal?.throwIfAborted();
				return place;
			};
			return {
				machine: () => self.derive([rows], ([{ rows }]) => rows[0]?.machine ?? null),
				paused: () => self.derive([pause.value], ([value]) => value.paused),
				setPaused: async ({ paused }, ctx) => {
					if (caller.kind !== "person" || ctx.principal?.kind !== "person") {
						throw forbidden("browser: only a person can pause or resume Pi");
					}
					const before = pause.value.value;
					const place = await usable(ctx);
					if (!paused) {
						if (!before.paused) return null;
						// Stay closed if the helper is missing or can't discard every tab's private diagnostics.
						const cleared = await live(helpers.value).command(
							{ workspace, browser: thing, place },
							{ name: "clear-diagnostics" },
							ctx,
						);
						if (!cleared.ok)
							throw new ChordError({ code: "unavailable", message: "browser: diagnostics not cleared" });
					}
					await pause.update((current) => {
						// A new pause, even while another person's resume was clearing logs, always wins.
						if (!paused && current.revision !== before.revision) return current;
						return { paused, revision: current.revision + 1 };
					}, ctx);
					if (paused) agents.cancel(thing, pause.value.value.revision);
					return null;
				},
				attach: async (_args, ctx) => {
					const { machine } = await placeNow(ctx);
					const answer = await machineAnswer(things, workspace, machine, caller, ctx);
					// Seeing the machine is enough: the socket then only watches (`attach.ts`).
					if (machineAccess(caller, answer) === "none") {
						const denial = machineDenial(machine, caller, answer)!;
						throw forbidden(denial.text, { message: denial.message });
					}
					// The calling sign-in: a socket carries no bearer token.
					const signedIn = ctx.principal;
					if (signedIn?.kind !== "person" || signedIn.signIn === undefined) {
						throw forbidden("browser: the live view needs a person's sign-in", {
							message: messages.message("noSignIn"),
						});
					}
					return signIns.urlToken({ signIn: signedIn.signIn, path: attachPath(workspace, thing) }, ctx);
				},
				command: async ({ command }, ctx) => {
					const send = async (place: Place, context: Context) => {
						try {
							return await live(helpers.value).command({ workspace, browser: thing, place }, command, context);
						} catch (error) {
							if (!(error instanceof Trouble)) throw error;
							return { ok: false as const, code: error.code, error: error.message };
						}
					};
					if (caller.kind === "agent")
						return agents.run(
							thing,
							() => pause.value.value,
							ctx,
							() => usable(ctx),
							send,
						);
					return send(await usable(ctx), ctx);
				},
			};
		},
		/** Whoever makes a browser on a machine may use that machine there. */
		making: async ({ thing, workspace, input, by }, ctx) => {
			const things = await ctx.get(Things, {});
			const maker = callerOf(by);
			checkMachine(input.machine, maker, await machineAnswer(things, workspace, input.machine, maker, ctx));
			const answer = await things.answerOf(
				{ workspace, thing: input.machine, callerKey: callerKeyOf({ kind: "server" }) },
				ctx,
			);
			if (answer === null || answer.implements !== Machine.name) {
				throw invalid("args", `browser: ${input.machine} is no machine here`, {
					message: messages.message("noMachine"),
				});
			}
			const place: Place = { machine: input.machine, machineKind: answer.kind, url: input.url ?? "" };
			await (await ctx.get(BrowserStore, {})).put({ browser: thing, place }, ctx);
		},
		/** Its Chromium ends and its profile goes: cookies, history, everything signed in there. */
		deleted: async (thing, ctx) => {
			await (await ctx.get(Remover, {})).remove({ browser: thing }, ctx);
		},
	});
});

/** The helpers, else the refusal of a call made while the plugin restarts: tried again a moment later. */
function live(helpers: Helpers | undefined): Helpers {
	if (helpers !== undefined) return helpers;
	throw new ChordError({
		code: "unavailable",
		message: "browser: the browser plugin restarts; try again",
		details: { message: messages.message("restarting") },
	});
}
