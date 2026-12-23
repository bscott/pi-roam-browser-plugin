import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { builtInPlugin, ids, kindServer, pluginFacet, refused } from "@earendil-works/pi-roam/v1/testing";
import { type CommandAnswer, WindowKind } from "../contract.ts";
import { Helpers } from "../helpers.ts";
import server from "../server.ts";

test("only a person can pause Pi; the gate persists and covers old requests across resume", async (t) => {
	const context = BACKGROUND_CONTEXT;
	const beside = await Promise.all(
		["environments", "sign-in"].map((name) => pluginFacet(builtInPlugin(name), "server", context)),
	);
	const host = await kindServer({ name: "bscott.browser", root: process.cwd(), server }, WindowKind, context, beside);
	t.after(() => host.close());
	const session = ids.session("test-session");
	const agent = { kind: "worker" as const, session };
	const workspace = await host.workspace(session);
	const person = await host.person("Ari", workspace);
	const machine = (await host.things.placesIn(host.pi, context)).find((row) => row.kind === ThisDevice.name)?.thing;
	assert.ok(machine);
	const browser = await host.thingIn(workspace, "A", { machine });
	const other = await host.thingIn(workspace, "B", { machine });
	const guest = await host.person("Guest", workspace);
	const party = { kind: "person" as const, person: guest.person };
	await host.role(workspace, workspace, party, "viewer");
	assert.ok(!(await host.granted(guest, workspace, browser)).includes("setPaused"));
	await host.role(workspace, workspace, party, "participant");
	await host.holding(guest, workspace, browser, async (ref, ctx) => {
		// Use on this browser but not its machine.
		assert.ok(ref.setPaused);
		await refused(ref.setPaused({ paused: true }, ctx), "forbidden");
	});
	const started = Promise.withResolvers<void>();
	const pending = Promise.withResolvers<CommandAnswer>();
	let signal: AbortSignal | undefined;
	let allowClear = false;
	let secret = "private";
	const commands: string[] = [];
	t.mock.method(
		Helpers.prototype,
		"command",
		async (...[, command, ctx]: Parameters<Helpers["command"]>): Promise<CommandAnswer> => {
			commands.push(command.name);
			if (command.name === "snapshot") {
				signal = ctx.abortSignal;
				started.resolve();
				return pending.promise;
			}
			if (command.name === "clear-diagnostics") {
				if (!allowClear) return { ok: false, code: "failed", error: "not cleared" };
				secret = "";
			}
			return { ok: true, value: secret };
		},
	);
	const holders = await host.holders([person, agent], workspace, browser);
	try {
		const [human, worker] = holders.held;
		assert.ok(human?.ref.paused && human.ref.command && human.ref.setPaused);
		assert.ok(worker?.ref.paused && worker.ref.command && worker.ref.setPaused);
		assert.equal(human.ref.paused.value, false);
		const old = worker.ref.command({ command: { name: "snapshot" } }, worker.ctx);
		await started.promise;
		assert.equal(signal?.aborted, false);
		await human.ref.setPaused({ paused: true }, human.ctx);
		assert.equal(signal?.aborted, true);
		assert.equal(worker.ref.paused.value, true);
		await refused(worker.ref.setPaused({ paused: false }, worker.ctx), "forbidden");
		const consoleCommand = { command: { name: "console" as const } };
		assert.partialDeepStrictEqual(await worker.ref.command(consoleCommand, worker.ctx), {
			ok: false,
			code: "paused",
		});
		assert.deepEqual(commands, ["snapshot"]);
		assert.deepEqual(await human.ref.command(consoleCommand, human.ctx), { ok: true, value: "private" });
		await host.holding(agent, workspace, other, async (ref, ctx) => {
			assert.ok(ref.command);
			assert.equal((await ref.command(consoleCommand, ctx)).ok, true);
		});
		await refused(human.ref.setPaused({ paused: false }, human.ctx), "unavailable");
		assert.equal(worker.ref.paused.value, true);
		allowClear = true;
		await human.ref.setPaused({ paused: false }, human.ctx);
		assert.equal(worker.ref.paused.value, false);
		pending.resolve({ ok: true, value: "private" });
		assert.partialDeepStrictEqual(await old, { ok: false, code: "paused" });
		assert.deepEqual(await worker.ref.command(consoleCommand, worker.ctx), { ok: true, value: "" });
		await human.ref.setPaused({ paused: true }, human.ctx);
	} finally {
		await holders.release();
	}
	await host.reload();
	await host.holding(agent, workspace, browser, async (ref, ctx) => {
		assert.ok(ref.paused && ref.command);
		assert.equal(ref.paused.value, true);
		assert.partialDeepStrictEqual(await ref.command({ command: { name: "state" } }, ctx), {
			ok: false,
			code: "paused",
		});
	});
});
