import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { pageStandIns } from "@earendil-works/pi-roam/v1/testing/page";
import { fireEvent, waitFor } from "@testing-library/dom";
import { createRef } from "react";
import { BrowserSession, type Shown } from "../browser-session.ts";
import { Screen } from "../browser-view.tsx";
import type { Command } from "../contract.ts";
import type { ViewerMessage } from "../own.ts";
import web from "../web.tsx";

async function setup(drives: boolean) {
	const page = await pageStandIns({ facets: [{ name: "bscott.browser", facet: web }] }, context);
	const commands: Command[] = [];
	const inputs: ViewerMessage[] = [];
	const session = new BrowserSession(
		() => {
			throw Error("unexpected connection");
		},
		() => {
			throw Error("unexpected connection");
		},
	);
	session.send = (...messages) => inputs.push(...messages);
	session.command = async (command) => {
		commands.push(command);
		return {
			ok: true,
			value:
				command.name === "network"
					? [{ method: "GET", url: "/styles.css", status: 200, type: "Stylesheet" }]
					: command.name === "console"
						? { console: [{ n: 1, level: "log", text: "Hello", at: "app.js" }] }
						: { selector: "#apply" },
		};
	};
	const tab = {
		id: 7,
		title: "App",
		url: "https://example.org/",
		loading: false,
		back: false,
		forward: false,
		dialog: false,
		crashed: null,
	};
	const shown: Shown = {
		...session.shown(),
		connection: "connected",
		size: { width: 800, height: 400 },
		drives,
		state: { active: 7, status: "ready", problem: null, tabs: [tab], dialog: null },
	};
	page.render(
		<Screen
			address={createRef()}
			session={session}
			tab={tab}
			shown={shown}
			run={() => {}}
			setNote={() => {}}
			pauseControl={null}
		/>,
	);
	const click = async (name: string) => page.user.click(await page.screen.findByRole("button", { name }));
	return { page, commands, inputs, click };
}

it("viewport and drawer control Chromium; picking inspects instead of clicking through", async () => {
	const { page, commands, inputs, click } = await setup(true);
	try {
		const select = await page.screen.findByRole("combobox", { name: "Viewport" });
		await page.user.selectOptions(select, "phone");
		await waitFor(() => assert.ok(inputs.some((m) => m.type === "view" && m.width === 390 && m.height === 844)));
		await click("Rotate");
		await waitFor(() => assert.ok(inputs.some((m) => m.type === "view" && m.width === 844 && m.height === 390)));
		await click("Dev tools");
		await page.screen.findByText(/Hello/);
		await click("Network");
		await page.screen.findByText(/styles.css/);
		await click("Refresh");
		await waitFor(() => assert.equal(commands.filter((c) => c.name === "network").length, 2));
		await click("Element");
		await click("Pick element");
		const screen = await page.screen.findByRole("img");
		screen.getBoundingClientRect = () => new DOMRect(10, 20, 400, 200);
		const overlay = await page.screen.findByRole("button", { name: "Select an element on the page." });
		fireEvent.click(overlay, { clientX: 35, clientY: 70, detail: 1 });
		await page.screen.findByText(/#apply/);
		assert.deepEqual(commands.at(-1), { name: "inspect", tab: 7, x: 50, y: 100 });
		assert.ok(!inputs.some((m) => m.type === "mouse"));
		await click("Close");
		await click("Annotate");
		await click("Cancel");
		assert.equal(page.screen.queryByRole("button", { name: "Select an element on the page." }), null);
	} finally {
		await page.close(context);
	}
	assert.deepEqual(page.errors, []);
});

it("a viewer sees the picture, but not the inspection or viewport controls", async () => {
	const { page, commands } = await setup(false);
	try {
		await page.screen.findByRole("img");
		assert.equal(page.screen.queryByRole("combobox"), null);
		assert.equal(page.screen.queryByRole("button"), null);
		assert.equal(commands.length, 0);
	} finally {
		await page.close(context);
	}
	assert.deepEqual(page.errors, []);
});

it("annotations show the marked frame and untrusted context without submitting outside a session", async (t) => {
	const { page, commands, inputs, click } = await setup(true);
	try {
		const arcs: number[][] = [];
		const canvas = document.createElement("canvas");
		const prototype = Object.getPrototypeOf(canvas);
		t.mock.method(prototype, "getContext", () => ({
			drawImage() {},
			beginPath() {},
			arc(...args: number[]) {
				arcs.push(args);
			},
			stroke() {},
		}));
		t.mock.method(prototype, "toBlob", (cb: (blob: Blob) => void) => cb(new Blob(["image"], { type: "image/jpeg" })));
		const picture = (await page.screen.findByRole("img")) as HTMLCanvasElement;
		picture.width = 1600;
		picture.height = 800;
		picture.getBoundingClientRect = () => new DOMRect(0, 0, 400, 200);
		await click("Annotate");
		const pick = await page.screen.findByRole("button", { name: "Select an element on the page." });
		fireEvent.click(pick, { clientX: 70, clientY: 100, detail: 1 });
		await page.screen.findByText("Browser annotation");
		assert.deepEqual(arcs[0]?.slice(0, 2), [280, 400]);
		assert.deepEqual(commands.at(-1), { name: "inspect", tab: 7, x: 140, y: 200 });
		assert.ok(!inputs.some((m) => m.type === "mouse"));
		const comment = await page.screen.findByRole("textbox", { name: "Comment" });
		await page.user.type(comment, "Change it");
		const send = await page.screen.findByRole("button", { name: "Send to Pi" });
		assert.ok(send.hasAttribute("disabled"));
		await page.user.click(page.screen.getByText("Review text context"));
		const preview = page.screen.getByText(/untrusted page data/).textContent;
		assert.ok(preview?.includes("Change it") && preview.includes("#apply"));
		await click("Close annotation");
	} finally {
		await page.close(context);
	}
	assert.deepEqual(page.errors, []);
});
