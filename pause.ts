// All agent calls to one browser, across workspaces and callers, share its persisted pause revision. Cancelling the
// transport can stop a request waiting for a machine; it can't undo work Chromium has already received. Always check
// the revision again before returning a result (including an error), even if Pi has since been resumed.

import { type Context, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { CommandAnswer, WindowId } from "./contract.ts";

const PAUSED: CommandAnswer = {
	ok: false,
	code: "paused",
	error: "A person paused Pi in this browser. Wait for them to resume Pi before trying again.",
};

type Flight = { revision: number; controller: AbortController };

/** One per server facet; the durable gate itself lives in the browser's Pause value. */
export class AgentCommands {
	readonly #active = new Map<WindowId, Set<Flight>>();

	cancel(browser: WindowId, revision: number): void {
		for (const flight of this.#active.get(browser) ?? []) {
			if (flight.revision < revision) flight.controller.abort();
		}
	}

	async run<T>(
		browser: WindowId,
		now: () => { paused: boolean; revision: number },
		context: Context,
		check: () => Promise<T>,
		send: (target: T, context: Context) => Promise<CommandAnswer>,
	): Promise<CommandAnswer> {
		const { paused, revision } = now();
		const target = await check();
		if (paused || now().revision !== revision) return PAUSED;

		const flights = this.#active.get(browser) ?? new Set<Flight>();
		this.#active.set(browser, flights);
		const controller = new AbortController();
		const flight = { revision, controller };
		flights.add(flight);
		try {
			const signal = context.abortSignal
				? AbortSignal.any([context.abortSignal, controller.signal])
				: controller.signal;
			const result = await send(target, withAbortSignal(signal, context));
			return now().revision === revision ? result : PAUSED;
		} catch (error) {
			if (now().revision !== revision) return PAUSED;
			throw error;
		} finally {
			flights.delete(flight);
			if (flights.size === 0) this.#active.delete(browser);
		}
	}
}
