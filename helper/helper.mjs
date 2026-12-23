// The Browser plugin's helper: one small program per Pi on the machine whose browser is shown. It runs Chromium
// (headless, its sandbox on, a kept profile per browser) and speaks DevTools with it over a pipe, so no debugging port
// is ever open. The Pi's server reaches the helper alone, over HTTP on 127.0.0.1, with the token in `run.json`.
//
//   node helper.mjs ensure <folder>   starts the helper of <folder> unless this version of it runs; says when it is ready
//   node helper.mjs serve <folder>    runs it (started by `ensure`)
//
// Memory: a page may ask for all a machine has, and the kernel's answer to that can take the machine's link to the Pi with
// it. So the helper and every Chromium run in scopes of their own, never in the service the start came from: one slice
// holds them all, with one hard limit for everything together, and each Chromium has a smaller one of its own inside it.
// The limits are read back from the kernel, at the start and while a browser runs. Where they can't be had (no systemd
// for this account), nothing is started.
//
// Every request needs the token, names 127.0.0.1 as its host, and comes from no web page (no `Origin`): the pages in this
// very browser can reach 127.0.0.1 too. All state is here (tabs, viewers, who drives), so the Pi's server only relays.
// Needs Node 20 or newer and nothing else.

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
	accessSync,
	chmodSync,
	constants,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer, request } from "node:http";
import { homedir, totalmem } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pageScript } from "./page-script.js";

const FILE = fileURLToPath(import.meta.url);
/** This version of the helper: another one running is asked to stop first. */
const VERSION = createHash("sha256")
	.update(readFileSync(FILE))
	.update(readFileSync(new URL("./page-script.js", import.meta.url)))
	.digest("hex")
	.slice(0, 16);
/** How long nobody looks and nothing is asked before the helper stops; its tabs open again at the next use. */
const IDLE_MS = Number(process.env.BSCOTT_BROWSER_IDLE_MS) || 60 * 60 * 1000;
const PING_MS = 15_000;
const BODY_MAX = 4 * 1024 * 1024;
/** Frames a viewer may have unseen: more would only show the past. */
const FRAMES_AHEAD = 3;
const PIXELS_MAX = 4_000_000;
/** A page that moves (this many pictures in this long) is shown at one pixel a point; once it is still, sharp again. */
const MOVING = { frames: 4, withinMs: 400 };
const STILL_MS = 350;
/** How long after a change the open tabs are kept, and how long a start may take to bring the last ones back. */
const KEEP_MS = 500;
const RESTORED_MS = 15_000;
/**
 * The slice of everything the helpers of this account run: its limit is for all browsers together. Tests name their own,
 * so they neither count nor limit the browsers people use here.
 */
const SLICE = `${/^[a-z]+$/.exec(process.env.BSCOTT_BROWSER_SLICE ?? "")?.[0] ?? "bscottbrowser"}.slice`;
/** What `ensure` and `serve` end with where the limits can't be had. */
const NO_LIMITS = 87;
/** Text longer than this goes in through the page's own editing: DevTools' `insertText` needs gigabytes for a long one. */
const LONG_TEXT = 200;
const WORLD = "bscott.browser";
const BINDING = "__pbTell";
const KEPT = 300;

const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

/** A refusal in words an agent or a person reads. */
class Refusal extends Error {
	constructor(code, message) {
		super(message);
		this.code = code;
	}
}

/* ───────────── Chromium ───────────── */

/** This account's systemd, as its programs find it. */
const RUNTIME = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`;
const CGROUPS = "/sys/fs/cgroup";

/** The limits in bytes: `all` for every browser of this account together, `one` for each. */
function limits() {
	const has = totalmem();
	const asked = Number(process.env.BSCOTT_BROWSER_MEMORY_MB) * 1024 ** 2;
	// Two fifths of the machine at most, whoever asks for more.
	const most = Math.min(Math.round(has * 0.4), 6 * 1024 ** 3);
	const all = asked > 0 ? Math.min(asked, most) : most;
	return { all, one: Math.round(all * 0.6), helper: Math.min(512 * 1024 ** 2, Math.round(all / 4)) };
}

function runs(program, args) {
	const done = spawnSync(program, args, {
		env: { ...process.env, XDG_RUNTIME_DIR: RUNTIME },
		timeout: 10_000,
		stdio: "ignore",
	});
	return done.status === 0;
}

/** The words of a `systemd-run` that gives `command` a scope in the slice, `bytes` its limit. */
const scoped = (bytes, keepOthers, command) => [
	"--user",
	"--scope",
	"--collect",
	"--quiet",
	`--slice=${SLICE}`,
	"-p",
	`MemoryMax=${bytes}`,
	"-p",
	"MemorySwapMax=0",
	// Only the process that ate too much ends, not everything beside it. Known for scopes since systemd 253.
	...(keepOthers ? ["-p", "OOMPolicy=continue"] : []),
	"--",
	...command,
];

/** The group of process `pid`, as a folder; undefined where groups are not the kernel's second version. */
function groupOf(pid) {
	try {
		const path = /^0::(\/.*)$/m.exec(readFileSync(`/proc/${pid}/cgroup`, "utf8"))?.[1];
		return path === undefined ? undefined : join(CGROUPS, path);
	} catch {
		return undefined;
	}
}

/** Whether `group` is a scope in the slice, with the kernel holding both to a limit no larger than `limits`'. */
function limited(group, most) {
	if (group === undefined || !group.endsWith(".scope") || basename(dirname(group)) !== SLICE) return false;
	const max = (folder, name) => {
		try {
			const text = readFileSync(join(folder, name), "utf8").trim();
			return text === "max" ? Number.POSITIVE_INFINITY : Number(text);
		} catch {
			return Number.POSITIVE_INFINITY;
		}
	};
	// The kernel rounds to pages.
	return max(group, "memory.max") <= most + 4096 && max(dirname(group), "memory.max") <= limits().all + 4096;
}

/** How many processes of `group` the kernel ended for want of memory. */
function endedIn(group) {
	try {
		return Number(/^oom_kill (\d+)$/m.exec(readFileSync(join(group, "memory.events"), "utf8"))?.[1] ?? 0);
	} catch {
		return 0;
	}
}

/** The Chromium to run: the one named, one in the plugin's own folder, or the machine's. */
function findChromium() {
	const found = (path) => {
		try {
			accessSync(path, constants.X_OK);
			return statSync(path).isFile();
		} catch {
			return false;
		}
	};
	const named = process.env.BSCOTT_BROWSER_CHROMIUM;
	if (named !== undefined && named !== "") return found(named) ? named : undefined;
	const own = join(homedir(), ".local", "share", "bscott.browser", "chromium");
	const places = ["chrome", "chrome-linux64/chrome", "chrome-linux/chrome"].map((path) => join(own, path));
	for (const folder of (process.env.PATH ?? "").split(delimiter)) {
		if (folder === "") continue;
		for (const name of ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser"])
			places.push(join(folder, name));
	}
	places.push("/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/usr/bin/chromium");
	return places.find(found);
}

/** DevTools over Chromium's pipe: messages end with a NUL. */
class DevTools {
	#next = 0;
	#waiting = new Map();
	#left = [];
	#out;
	closed = false;
	constructor(out, input, onEvent) {
		this.#out = out;
		out.on("error", () => {});
		input.on("data", (chunk) => {
			let from = 0;
			for (let end = chunk.indexOf(0); end >= 0; end = chunk.indexOf(0, from)) {
				const message = JSON.parse(Buffer.concat([...this.#left, chunk.subarray(from, end)]).toString("utf8"));
				this.#left = [];
				from = end + 1;
				if (message.id === undefined) {
					onEvent(message);
					continue;
				}
				const waiting = this.#waiting.get(message.id);
				this.#waiting.delete(message.id);
				if (message.error === undefined) waiting?.resolve(message.result);
				else waiting?.reject(new Error(`${waiting.method}: ${message.error.message}`));
			}
			if (from < chunk.length) this.#left.push(chunk.subarray(from));
		});
	}
	send(method, params = {}, sessionId) {
		if (this.closed) {
			const stopped = Promise.reject(new Error(`${method}: Chromium stopped`));
			// Most callers don't wait for an answer: a refusal nobody hears must not end the helper.
			stopped.catch(() => {});
			return stopped;
		}
		const id = ++this.#next;
		const answer = new Promise((resolve, reject) => this.#waiting.set(id, { resolve, reject, method }));
		answer.catch(() => {});
		this.#out.write(`${JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) })}\0`);
		return answer;
	}
	end() {
		this.closed = true;
		for (const { reject, method } of this.#waiting.values()) reject(new Error(`${method}: Chromium stopped`));
		this.#waiting.clear();
	}
}

/** What the address bar's text means: an address, or words to search for. */
export function addressOf(typed) {
	const text = typed.trim();
	if (text === "") return "about:blank";
	if (/^(https?|file|about|chrome|view-source|data|blob):/i.test(text)) return text;
	if (/^(localhost|\[[0-9a-f:]+\]|\d{1,3}(\.\d{1,3}){3})(:\d+)?([/?#]|$)/i.test(text)) return `http://${text}`;
	if (/^[^\s/?#:]+(:\d+)([/?#]|$)/.test(text) && !text.includes(".")) return `http://${text}`;
	if (!/\s/.test(text) && /^[^\s/?#:]+\.[^\s/?#:.]{2,}(:\d+)?([/?#]|$)/.test(text)) return `https://${text}`;
	if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/\s/.test(text))
		throw new Refusal("address", `This browser doesn't open ${text.split(":")[0]}: addresses.`);
	return `https://duckduckgo.com/?q=${encodeURIComponent(text)}`;
}

/** The address a browser starts at, as its maker typed it; blank where it is none this browser opens. */
function startOf(typed) {
	try {
		return addressOf(typed);
	} catch {
		return "about:blank";
	}
}

/** One tab: its DevTools session, its frames in other processes, what its console and requests said. */
class Tab {
	title = "";
	url = "about:blank";
	loading = false;
	back = false;
	forward = false;
	/** Why its page ended: `memory`, `crash`; null while it runs. */
	crashed = null;
	starved = false;
	dialog = undefined;
	console = [];
	failed = [];
	said = 0;
	/** The latest requests in order, and those still in flight (including any that fell off the list). */
	network = [];
	requests = new Map();
	/** Settles once its session is set up. */
	prepared = undefined;
	/** The sessions of its frames that run in processes of their own, by session: their target's id. */
	frames = new Map();
	constructor(id, target, session) {
		this.id = id;
		this.target = target;
		this.session = session;
	}
	note(list, entry) {
		list.push({ n: ++this.said, ...entry });
		if (list.length > KEPT) list.shift();
	}
	get row() {
		const { id, title, url, loading, back, forward, crashed } = this;
		return { id, title, url, loading, back, forward, crashed, dialog: this.dialog !== undefined };
	}
}

/** One browser: its Chromium while it runs, its tabs, and everyone watching. */
class Browser {
	#folder;
	#starting;
	#process;
	#devtools;
	#tabs = new Map();
	#lastTab = 0;
	#active;
	#cast;
	#latest;
	#frame = 0;
	#viewers = new Map();
	#driver;
	#view = { width: 1280, height: 800, scale: 1, touch: false };
	#problem;
	#choosing;
	#lastPress = { at: 0, background: false };
	#told = "";
	/** Its Chromium's group and the slice's, and how many processes the kernel had ended in each for want of memory. */
	#group;
	#ended = 0;
	#slice = dirname(groupOf(process.pid) ?? "/");
	#endedAll = 0;
	/** How far the page is zoomed out or in (a page not made for phones, on one): input is in the page's own pixels. */
	#zoom = 1;
	usedAt = Date.now();

	constructor(folder) {
		this.#folder = folder;
		mkdirSync(folder, { recursive: true, mode: 0o700 });
	}

	get watched() {
		return this.#viewers.size > 0;
	}

	/* Its life */

	start(url) {
		this.usedAt = Date.now();
		if (this.#devtools !== undefined && !this.#devtools.closed) return this.#starting ?? Promise.resolve();
		this.#starting ??= this.#launchFree(url).finally(() => {
			this.#starting = undefined;
			this.#tell();
		});
		this.#tell();
		return this.#starting;
	}

	/** Starts Chromium; again while the one before (its helper was killed) still lets go of the profile. */
	async #launchFree(url) {
		for (let tries = 0; ; tries++) {
			try {
				return await this.#launch(url);
			} catch (error) {
				if (error.code !== "busy" || tries === 20) throw error;
				await later(250);
			}
		}
	}

	async #launch(url) {
		this.#problem = undefined;
		const binary = findChromium();
		if (binary === undefined) {
			this.#problem = { code: "missing" };
			throw new Refusal("missing", "This machine has no Chromium or Google Chrome.");
		}
		const profile = join(this.#folder, "profile");
		mkdirSync(profile, { recursive: true, mode: 0o700 });
		const { one } = limits();
		const command = [
			"env",
			// Chromium leaves its scope, and the limit with it, through the account's bus: it gets none.
			"-u",
			"XDG_RUNTIME_DIR",
			"DBUS_SESSION_BUS_ADDRESS=disabled:",
			binary,
			"--headless=new",
			"--remote-debugging-pipe",
			`--user-data-dir=${profile}`,
			"--no-first-run",
			"--no-default-browser-check",
			"--password-store=basic",
			"--mute-audio",
			"--disable-breakpad",
			"--disable-sync",
			"--disable-background-networking",
			"--disable-component-update",
			"--disable-features=Translate,MediaRouter,OptimizationHints,DialMediaRouteProvider",
			"--hide-crash-restore-bubble",
			// Pictures as sharp as a screen of two pixels a point can show; each page's own scale is set below.
			"--force-device-scale-factor=2",
			"--window-size=1300,960",
			"about:blank",
		];
		const child = spawn("systemd-run", scoped(one, KEEPS_OTHERS, command), {
			stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
			env: { ...process.env, XDG_RUNTIME_DIR: RUNTIME },
		});
		let stderr = "";
		child.stderr.on("data", (chunk) => {
			stderr = (stderr + chunk).slice(-8000);
		});
		const devtools = new DevTools(child.stdio[3], child.stdio[4], (message) => this.#event(message));
		this.#process = child;
		this.#ended = 0;
		this.#devtools = devtools;
		const ended = new Promise((resolve) => {
			const end = () => {
				devtools.end();
				resolve();
			};
			child.once("error", end);
			child.once("exit", end);
		});
		void ended.then(() => {
			if (this.#process !== child) return;
			this.#process = undefined;
			this.#tabs.clear();
			this.#active = this.#cast = this.#latest = this.#choosing = undefined;
			clearInterval(watch);
			// Its own group went with it: what the slice counted since the last look says it.
			const starved = endedIn(this.#slice) > this.#endedAll;
			this.#problem ??= { code: this.#closing ? "closed" : starved ? "memory" : problemIn(stderr) };
			clearTimeout(this.#keepTimer);
			this.#keepTimer = undefined;
			// Pages that took all its memory are not opened again by themselves.
			if (this.#problem.code === "memory") rmSync(join(this.#folder, "tabs.json"), { force: true });
			this.#tell();
		});
		// In its scope, held to its limit, now and as long as it runs: else it ends at once.
		const held = () => {
			this.#group = groupOf(child.pid);
			this.#endedAll = endedIn(this.#slice);
			if (limited(this.#group, one)) return true;
			if (devtools.closed) return false;
			this.#problem = { code: "limits" };
			child.kill("SIGKILL");
			return false;
		};
		const watch = setInterval(held, 3000);
		try {
			await Promise.race([
				devtools.send("Browser.getVersion"),
				later(30_000).then(() => Promise.reject(new Error("Chromium did not answer in time"))),
			]);
			if (!held()) throw new Error(PROBLEMS.limits);
			await devtools.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true });
			await devtools.send("Target.setDiscoverTargets", { discover: true });
			await devtools.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
		} catch (error) {
			child.kill("SIGKILL");
			await ended;
			clearInterval(watch);
			if (this.#problem?.code !== "limits") this.#problem = { code: problemIn(stderr) };
			throw new Refusal(this.#problem.code, PROBLEMS[this.#problem.code] ?? String(error.message));
		}
		// The tab Chromium opened by itself; then the ones of last time, or the address asked for.
		this.#keepsFrom = Date.now() + RESTORED_MS;
		for (let tries = 0; this.#tabs.size === 0 && tries < 100; tries++) await later(20);
		const kept = this.#read();
		const urls = url !== undefined && kept.urls.length === 0 ? [startOf(url)] : kept.urls;
		for (const [index, address] of urls.entries()) {
			if (index === 0 && this.#tabs.size > 0) this.#navigate([...this.#tabs.values()][0], address);
			else await devtools.send("Target.createTarget", { url: address, background: true });
		}
		const wanted = [...this.#tabs.values()][kept.active] ?? [...this.#tabs.values()][0];
		if (wanted !== undefined) await this.#activate(wanted);
	}

	#closing = false;
	/** Ends Chromium as closing its window would, so its profile is whole; its tabs are kept for the next start. */
	async close() {
		const child = this.#process;
		if (child === undefined) return;
		clearTimeout(this.#keepTimer);
		this.#keepTimer = undefined;
		this.#keep();
		this.#closing = true;
		const ended = new Promise((resolve) => child.once("exit", resolve));
		this.#devtools.send("Browser.close");
		await Promise.race([ended, later(5000).then(() => child.kill("SIGKILL"))]);
		await ended;
		this.#closing = false;
	}

	async remove() {
		await this.close();
		for (const viewer of this.#viewers.values()) viewer.response.end();
		rmSync(this.#folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}

	#read() {
		try {
			const { urls, active } = JSON.parse(readFileSync(join(this.#folder, "tabs.json"), "utf8"));
			return { urls: urls.filter((url) => typeof url === "string").slice(0, 30), active: Number(active) || 0 };
		} catch {
			return { urls: [], active: 0 };
		}
	}
	/** Until when tabs still opening (a start brings the last ones back one by one) don't replace the ones kept. */
	#keepsFrom = Number.POSITIVE_INFINITY;
	#keepTimer;
	#kept = "";
	#keep() {
		const all = [...this.#tabs.values()];
		const tabs = all.filter(({ url }) => /^(https?|file):/.test(url));
		if (tabs.length < all.length && Date.now() < this.#keepsFrom) return;
		const active = Math.max(0, tabs.indexOf(this.#active));
		const text = JSON.stringify({ urls: tabs.map(({ url }) => url), active });
		if (text === this.#kept) return;
		writePrivate(join(this.#folder, "tabs.json"), text);
		this.#kept = text;
	}
	/** Keeps the tabs a moment after a change of them: a machine that restarts, or a kill, gives no chance to do it then. */
	#keepSoon() {
		if (this.#keepTimer !== undefined || this.#process === undefined || this.#closing || this.#tabs.size === 0)
			return;
		this.#keepTimer = setTimeout(() => {
			this.#keepTimer = undefined;
			if (this.#process === undefined || this.#closing || this.#tabs.size === 0) return;
			try {
				this.#keep();
			} catch {
				// A full disk: the browser goes on, its tabs are kept at a later change.
			}
		}, KEEP_MS);
	}

	/* What Chromium tells */

	#tabOf(session) {
		for (const tab of this.#tabs.values()) if (tab.session === session || tab.frames.has(session)) return tab;
		return undefined;
	}

	#event({ method, params, sessionId }) {
		const devtools = this.#devtools;
		if (method === "Target.attachedToTarget") {
			const { sessionId: session, targetInfo } = params;
			if (targetInfo.type === "page") this.#adopt(session, targetInfo);
			else if (targetInfo.type === "iframe") this.#tabOf(sessionId)?.frames.set(session, targetInfo.targetId);
			if (targetInfo.type === "page" || targetInfo.type === "iframe") {
				const prepared = this.#prepare(session);
				const tab = this.#tabOf(session);
				if (tab?.session === session) tab.prepared = prepared;
			}
			devtools.send("Runtime.runIfWaitingForDebugger", {}, session);
			return;
		}
		if (method === "Target.detachedFromTarget") {
			for (const tab of this.#tabs.values()) {
				tab.frames.delete(params.sessionId);
				if (tab.session === params.sessionId) this.#gone(tab);
			}
			return;
		}
		if (method === "Target.targetInfoChanged") {
			// The page's own word for it comes first (`title`); this one names what has none: a PDF, an error page.
			for (const tab of this.#tabs.values())
				if (tab.target === params.targetInfo.targetId && tab.title === "") tab.title = params.targetInfo.title;
			return this.#tell();
		}
		if (method === "Target.targetCrashed") {
			for (const tab of this.#tabs.values()) {
				if (tab.target !== params.targetId || !/oom/i.test(params.status)) continue;
				if (tab.crashed) tab.crashed = "memory";
				else tab.starved = true;
			}
			return this.#tell();
		}
		if (method === "Browser.downloadWillBegin") return this.#notice("download", params.suggestedFilename);
		const tab = this.#tabOf(sessionId);
		if (tab === undefined) return;
		const own = tab.session === sessionId;
		switch (method) {
			case "Page.screencastFrame": {
				devtools.send("Page.screencastFrameAck", { sessionId: params.sessionId }, sessionId);
				if (tab !== this.#active) return;
				const { deviceWidth, deviceHeight, pageScaleFactor } = params.metadata;
				this.#zoom = pageScaleFactor || 1;
				this.#latest = frameBytes(++this.#frame, deviceWidth, deviceHeight, Buffer.from(params.data, "base64"));
				for (const viewer of this.#viewers.values()) this.#show(viewer);
				this.#pace();
				return;
			}
			case "Page.frameStartedLoading":
				if (own && params.frameId === tab.target) tab.loading = true;
				return this.#tell();
			case "Page.frameStoppedLoading":
				if (own && params.frameId === tab.target) {
					tab.loading = false;
					// The page as it is now, should its last change have gone unseen.
					if (tab === this.#cast) this.#recast(this.#moving);
				}
				return this.#tell();
			case "Page.frameNavigated":
				if (!own || params.frame.parentId !== undefined) return;
				tab.url = params.frame.unreachableUrl ?? `${params.frame.url}${params.frame.urlFragment ?? ""}`;
				tab.loader = params.frame.loaderId;
				tab.crashed = null;
				tab.title = "";
				if (this.#choosing?.tab === tab) this.#choosing = undefined;
				return void this.#history(tab);
			case "Page.navigatedWithinDocument":
				if (!own || params.frameId !== tab.target) return;
				tab.url = params.url;
				return void this.#history(tab);
			case "Page.javascriptDialogOpening":
				tab.dialog = {
					type: params.type,
					message: params.message.slice(0, 4000),
					text: params.defaultPrompt ?? "",
					url: params.url,
				};
				return this.#tell();
			case "Page.javascriptDialogClosed":
				tab.dialog = undefined;
				return this.#tell();
			case "Page.fileChooserOpened":
				return this.#notice("upload", "");
			case "Inspector.targetCrashed": {
				// The kernel ended it for memory, or it hit its own engine's bound.
				const ended = endedIn(this.#group ?? "/");
				tab.crashed = ended > this.#ended || tab.starved ? "memory" : "crash";
				tab.starved = false;
				this.#ended = ended;
				tab.loading = false;
				return this.#tell();
			}
			case "Runtime.consoleAPICalled":
				return tab.note(tab.console, {
					level: params.type,
					text: params.args.map(shownValue).join(" ").slice(0, 2000),
					at: placeOf(params.stackTrace?.callFrames[0]),
				});
			case "Runtime.exceptionThrown": {
				const { exceptionDetails: thrown } = params;
				return tab.note(tab.console, {
					level: "uncaught",
					text: (thrown.exception?.description ?? thrown.text).slice(0, 2000),
					at: placeOf(thrown),
				});
			}
			case "Log.entryAdded":
				// Failed requests are told apart below.
				if (params.entry.source === "network" || params.entry.level === "verbose") return;
				return tab.note(tab.console, {
					level: params.entry.level,
					text: params.entry.text.slice(0, 2000),
					at: params.entry.url ?? "",
				});
			case "Network.requestWillBeSent": {
				// Chromium reuses the id for each hop. A redirect is the previous request's only response event.
				const { requestId, request, redirectResponse } = params;
				if (redirectResponse !== undefined) {
					const previous = tab.requests.get(requestId);
					if (previous === undefined) return;
					previous.status = redirectResponse.status;
				}
				const entry = {
					method: request.method.slice(0, 32),
					// A data URL carries the body itself.
					url: /^data:/i.test(request.url) ? "data:…" : request.url.slice(0, 500),
					status: null,
					type: params.type ?? "Other",
				};
				tab.network.push(entry);
				if (tab.network.length > KEPT) tab.network.shift();
				tab.requests.set(requestId, entry);
				if (tab.requests.size > 2000) tab.requests.delete(tab.requests.keys().next().value);
				return;
			}
			case "Network.responseReceived": {
				const asked = tab.requests.get(params.requestId);
				if (asked === undefined) return;
				asked.status = params.response.status;
				asked.type = params.type ?? asked.type;
				if (asked.status < 400 || params.response.url.endsWith("/favicon.ico")) return;
				const { url, method, status } = asked;
				return tab.note(tab.failed, { url, method, status, error: "" });
			}
			case "Network.loadingFinished":
				tab.requests.delete(params.requestId);
				return;
			case "Network.loadingFailed": {
				const asked = tab.requests.get(params.requestId);
				tab.requests.delete(params.requestId);
				if (asked === undefined) return;
				asked.error = (params.blockedReason ?? params.errorText).slice(0, 200);
				if (params.canceled) return;
				const { url, method, error } = asked;
				return tab.note(tab.failed, { url, method, status: 0, error });
			}
			case "Runtime.bindingCalled":
				if (params.name === BINDING) this.#pageTold(tab, sessionId, params);
				return;
		}
	}

	/** What the script in the page told (`page-script.js`); a page can't call it, its worlds are apart. */
	#pageTold(tab, session, { payload, executionContextId }) {
		const message = JSON.parse(payload);
		if (message.kind === "title") {
			if (session !== tab.session) return;
			tab.title = message.title;
			return this.#tell();
		}
		if (tab !== this.#active) return;
		if (message.kind === "select") {
			this.#choosing = { tab, session, context: executionContextId };
			this.#send(this.#viewers.get(this.#driver), {
				type: "select",
				options: message.options,
				chosen: message.chosen,
			});
		} else if (message.kind === "cursor")
			for (const viewer of this.#viewers.values()) this.#send(viewer, { type: "cursor", cursor: message.cursor });
		else if (message.kind === "focus")
			for (const viewer of this.#viewers.values()) this.#send(viewer, { type: "focus", editable: message.editable });
	}

	/** A page Chromium opened, by us or by a page: a tab. */
	#adopt(session, { targetId, url }) {
		const tab = new Tab(++this.#lastTab, targetId, session);
		if (url !== "") tab.url = url;
		this.#tabs.set(tab.id, tab);
		const byPage = this.#starting === undefined && !this.#opening;
		if (byPage && !(this.#lastPress.background && Date.now() - this.#lastPress.at < 2000)) void this.#activate(tab);
		this.#tell();
	}
	#opening = false;

	/** Sets a new session up before its page runs a line of its own; settles once Chromium did it all. */
	#prepare(session) {
		const sent = [];
		const send = (method, params) => sent.push(this.#devtools.send(method, params, session));
		send("Page.enable");
		send("Runtime.enable");
		send("Log.enable");
		send("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 });
		send("Page.setInterceptFileChooserDialog", { enabled: true });
		// No `Emulation.setFocusEmulationEnabled`: set while a tab's first page loads, it crashes Chromium 159's page.
		send("Runtime.addBinding", { name: BINDING, executionContextName: WORLD });
		send("Page.addScriptToEvaluateOnNewDocument", { source: INJECTED, worldName: WORLD, runImmediately: true });
		send("Target.setAutoAttach", {
			autoAttach: true,
			waitForDebuggerOnStart: true,
			flatten: true,
			filter: [{ type: "iframe", exclude: false }, { exclude: true }],
		});
		const tab = this.#tabOf(session);
		if (tab?.session === session) sent.push(this.#fit(tab));
		return Promise.allSettled(sent);
	}

	#gone(tab) {
		this.#tabs.delete(tab.id);
		if (this.#cast === tab) this.#cast = undefined;
		if (tab !== this.#active) return this.#tell();
		this.#active = undefined;
		const next = [...this.#tabs.values()].at(-1);
		if (next !== undefined) void this.#activate(next);
		else if (!this.#closing && !this.#devtools.closed)
			this.#devtools.send("Target.createTarget", { url: "about:blank" });
		this.#tell();
	}

	async #history(tab) {
		this.#tell();
		try {
			const { currentIndex, entries } = await this.#devtools.send("Page.getNavigationHistory", {}, tab.session);
			tab.back = canGoBack(currentIndex, entries);
			tab.forward = currentIndex < entries.length - 1;
		} catch {
			// The tab closed meanwhile.
		}
		this.#tell();
	}

	/* Showing */

	async #activate(tab) {
		if (this.#active !== tab) {
			this.#active = tab;
			this.#latest = this.#choosing = undefined;
			this.#zoom = 1;
			this.#tell();
		}
		await this.#devtools.send("Page.bringToFront", {}, tab.session).catch(() => {});
		this.#recast();
	}

	/** A tab drawn as large as the pane of whoever drives. */
	#fit(tab) {
		const { width, height, scale, touch } = this.#view;
		const send = (method, params) => this.#devtools.send(method, params, tab.session);
		const apply = () => {
			send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: touch });
			send("Emulation.setTouchEmulationEnabled", { enabled: touch, maxTouchPoints: touch ? 5 : 1 });
		};
		apply();
		// Chromium scrolls only inside the window's real area, whatever is emulated; and a window sized later takes the
		// page's size back, so the page's goes again after it.
		return this.#devtools
			.send("Browser.getWindowForTarget", { targetId: tab.target })
			.then(({ windowId }) =>
				this.#devtools.send("Browser.setWindowBounds", {
					windowId,
					bounds: { width: width + 40, height: height + 180 },
				}),
			)
			.then(() => {
				if (this.#view.width === width && this.#view.height === height && this.#view.touch === touch) apply();
			})
			.catch(() => {});
	}

	/** Pictures of the active tab while someone looks, of no other. */
	#recast(moving = false) {
		const tab = [...this.#viewers.values()].some(({ seen }) => seen) ? this.#active : undefined;
		if (this.#cast !== undefined && this.#cast !== tab && this.#tabs.has(this.#cast.id))
			this.#devtools.send("Page.stopScreencast", {}, this.#cast.session);
		this.#cast = tab;
		this.#moving = moving;
		this.#times = [];
		clearTimeout(this.#still);
		if (tab === undefined) return;
		if (moving) this.#still = setTimeout(() => this.#recast(), STILL_MS);
		this.#ask(tab);
		this.#insist(tab);
	}

	/** Asks for pictures of `tab`: Chromium sends one at once, at the size asked now, then one at each change. */
	#ask(tab) {
		const { width, height, scale } = this.#view;
		const moving = this.#moving;
		const by = moving ? 1 : scale;
		this.#devtools.send(
			"Page.startScreencast",
			{
				format: "jpeg",
				quality: moving ? 60 : 75,
				maxWidth: Math.round(width * by),
				maxHeight: Math.round(height * by),
			},
			tab.session,
		);
	}
	/**
	 * Chromium takes the request also while a page is not ready to be drawn, and then sends nothing until the page
	 * changes: asked again until a picture came.
	 */
	#insist(tab) {
		clearTimeout(this.#asking);
		const before = this.#frame;
		const waits = [120, 250, 500, 1000];
		const look = (turn) => {
			this.#asking = setTimeout(
				() => {
					if (this.#cast !== tab || this.#frame !== before || this.#devtools.closed) return;
					this.#ask(tab);
					look(turn + 1);
				},
				waits[Math.min(turn, waits.length - 1)],
			);
		};
		look(0);
	}
	#asking;
	#moving = false;
	#times = [];
	#still;

	/** Notes a picture that came: many in a row are a page that moves (see `MOVING`). */
	#pace() {
		if (this.#view.scale === 1) return;
		if (this.#moving) {
			clearTimeout(this.#still);
			this.#still = setTimeout(() => this.#recast(), STILL_MS);
			return;
		}
		const now = Date.now();
		this.#times.push(now);
		if (this.#times.length < MOVING.frames) return;
		if (now - this.#times.shift() < MOVING.withinMs) this.#recast(true);
	}

	/** The newest picture to `viewer`, unless it has it, looks away, or has not shown the last ones yet. */
	#show(viewer) {
		if (this.#latest === undefined || !viewer.seen || viewer.blocked) return;
		if (viewer.sent === this.#frame || viewer.unseen.length >= FRAMES_AHEAD) return;
		viewer.sent = this.#frame;
		viewer.unseen.push(this.#frame);
		viewer.blocked = !viewer.response.write(record(2, this.#latest));
	}

	#send(viewer, message) {
		if (viewer === undefined) return;
		if (viewer.response.writableLength > 16 * 1024 * 1024) return void viewer.response.destroy();
		viewer.response.write(record(1, Buffer.from(JSON.stringify(message))));
	}

	state() {
		const running = this.#devtools !== undefined && !this.#devtools.closed;
		return {
			status: this.#starting !== undefined ? "starting" : running ? "ready" : "stopped",
			problem: this.#problem?.code ?? null,
			tabs: [...this.#tabs.values()].map((tab) => tab.row),
			active: this.#active?.id ?? null,
			dialog: this.#active?.dialog ?? null,
		};
	}

	/** Everyone's state, once per turn and only when it changed. */
	#telling = false;
	#tell() {
		this.#keepSoon();
		if (this.#telling) return;
		this.#telling = true;
		setImmediate(() => {
			this.#telling = false;
			const state = this.state();
			const text = JSON.stringify(state);
			if (text === this.#told) return;
			this.#told = text;
			for (const viewer of this.#viewers.values()) this.#send(viewer, { type: "state", ...state });
		});
	}
	#notice(kind, name) {
		for (const viewer of this.#viewers.values())
			this.#send(viewer, { type: "notice", kind, name: String(name).slice(0, 200) });
	}

	/** A viewer: what it is sent goes into `response` until either side ends it. */
	watch(id, response) {
		this.#viewers.get(id)?.response.end();
		const viewer = { id, response, seen: true, blocked: false, sent: 0, unseen: [], view: undefined };
		this.#viewers.set(id, viewer);
		this.usedAt = Date.now();
		const ping = setInterval(() => response.write(record(0, Buffer.alloc(0))), PING_MS);
		response.on("drain", () => {
			viewer.blocked = false;
			this.#show(viewer);
		});
		response.on("close", () => {
			clearInterval(ping);
			this.usedAt = Date.now();
			if (this.#viewers.get(id) !== viewer) return;
			this.#viewers.delete(id);
			if (this.#driver === id) this.#driver = undefined;
			if (!this.watched) this.#recast();
		});
		this.#send(viewer, { type: "state", ...this.state() });
		this.#recast();
		this.#show(viewer);
	}

	/* What people do */

	/** Takes `messages` of viewer `id` in order. Nothing waits for Chromium: a page stopped by a dialog answers no key. */
	input(id, messages) {
		this.usedAt = Date.now();
		const viewer = this.#viewers.get(id);
		if (viewer === undefined) return;
		for (const message of messages) {
			switch (message.type) {
				case "ack":
					viewer.unseen = viewer.unseen.filter((frame) => frame > message.frame);
					this.#show(viewer);
					break;
				case "seen":
					viewer.seen = message.seen;
					this.#recast();
					break;
				case "view":
					viewer.view = message;
					if (this.#driver === undefined || this.#driver === id) this.#drive(viewer);
					break;
				default:
					if (this.#driver !== id) this.#drive(viewer);
					this.#act(viewer, message);
			}
		}
	}

	/** `viewer` drives now: the page is as large as its pane. */
	#drive(viewer) {
		// A pane that only watches never sizes the page (its `view` is not relayed).
		if (viewer.view === undefined) return;
		this.#driver = viewer.id;
		const width = Math.round(clamp(viewer.view.width, 240, 3840));
		const height = Math.round(clamp(viewer.view.height, 160, 2400));
		const scale = clamp(Math.min(viewer.view.scale, Math.sqrt(PIXELS_MAX / (width * height))), 1, 2);
		const view = { width, height, scale: Math.round(scale * 100) / 100, touch: viewer.view.touch };
		const now = this.#view;
		if (
			now.width === view.width &&
			now.height === view.height &&
			now.scale === view.scale &&
			now.touch === view.touch
		)
			return;
		this.#view = view;
		if (this.#devtools === undefined || this.#devtools.closed) return;
		for (const tab of this.#tabs.values()) {
			const fitted = this.#fit(tab);
			if (tab === this.#active) void fitted.then(() => this.#recast());
		}
	}

	/** What came while `work` runs, in order: a key typed after a long paste must not overtake it. */
	#later;
	#hold(work) {
		const waiting = [];
		this.#later = waiting;
		void work()
			.catch(() => {})
			.then(() => {
				this.#later = undefined;
				for (const [index, [viewer, message]] of waiting.entries()) {
					this.#act(viewer, message);
					// Another long paste among them: the rest waits for that one.
					if (this.#later !== undefined) return void this.#later.push(...waiting.slice(index + 1));
				}
			});
	}

	/** Types `text` where the focus is, in whichever frame, as one edit the page can undo. */
	async #insert(tab, text) {
		for (const frame of await this.#framesOf(tab)) {
			if (await this.#within(tab, this.#inFrame(frame, `insert(${JSON.stringify(text)})`))) return;
		}
		await this.#devtools.send("Input.insertText", { text: text.slice(0, 10_000) }, tab.session);
	}

	#act(viewer, message) {
		if (this.#later !== undefined) return void this.#later.push([viewer, message]);
		const tab = this.#active;
		if (tab === undefined || this.#devtools.closed) return;
		const send = (method, params) => this.#devtools.send(method, params, tab.session);
		const { modifiers = 0 } = message;
		const zoom = this.#zoom;
		switch (message.type) {
			case "mouse": {
				const { action, button, buttons, clicks } = message;
				const [x, y] = [message.x / zoom, message.y / zoom];
				if (action === "down")
					this.#lastPress = { at: Date.now(), background: button === "middle" || (modifiers & 6) !== 0 };
				const type = { move: "mouseMoved", down: "mousePressed", up: "mouseReleased" }[action];
				send("Input.dispatchMouseEvent", { type, x, y, button, buttons, clickCount: clicks, modifiers });
				return;
			}
			case "wheel":
				send("Input.dispatchMouseEvent", {
					type: "mouseWheel",
					x: message.x / zoom,
					y: message.y / zoom,
					deltaX: message.dx,
					deltaY: message.dy,
					modifiers,
				});
				return;
			case "touch": {
				const type = { start: "touchStart", move: "touchMove", end: "touchEnd", cancel: "touchCancel" }[
					message.action
				];
				if (message.action === "start") this.#lastPress = { at: Date.now(), background: false };
				const touchPoints = message.points.map(({ id, x, y }) => ({ id, x: x / zoom, y: y / zoom }));
				send("Input.dispatchTouchEvent", { type, touchPoints, modifiers });
				return;
			}
			case "key":
				return this.#key(tab, message);
			case "text":
				if (message.text.length <= LONG_TEXT) send("Input.insertText", { text: message.text });
				else this.#hold(() => this.#insert(tab, message.text));
				return;
			case "copy":
				void this.#selection(tab).then((text) => this.#send(viewer, { type: "copied", id: message.id, text }));
				return;
			case "select": {
				const choosing = this.#choosing;
				this.#choosing = undefined;
				if (choosing === undefined || message.index < 0) return;
				this.#devtools.send(
					"Runtime.evaluate",
					{
						expression: `__pb.pickOpened(${Number(message.index)})`,
						contextId: choosing.context,
						userGesture: true,
					},
					choosing.session,
				);
				return;
			}
		}
	}

	#key(tab, { action, key, code, keyCode, location = 0, repeat = false, modifiers = 0 }) {
		const send = (params) => this.#devtools.send("Input.dispatchKeyEvent", params, tab.session);
		const base = {
			key,
			code,
			modifiers,
			windowsVirtualKeyCode: keyCode,
			nativeVirtualKeyCode: keyCode,
			location: location === 3 ? 0 : location,
			isKeypad: location === 3,
		};
		if (action === "up") return void send({ type: "keyUp", ...base });
		// Ctrl, Alt or Cmd held: a shortcut, no text.
		const text = key === "Enter" ? "\r" : [...key].length === 1 && (modifiers & 7) === 0 ? key : undefined;
		send({
			type: text === undefined ? "rawKeyDown" : "keyDown",
			...base,
			autoRepeat: repeat,
			...(text === undefined ? {} : { text, unmodifiedText: text }),
		});
	}

	/* Reading and acting on the page, for the tools */

	/** `work`, unless a dialog stops the page or it takes longer than `ms`. */
	async #within(tab, work, ms = 15_000) {
		let timer;
		let look;
		const stopped = new Promise((_, reject) => {
			timer = setTimeout(
				() => reject(new Refusal("slow", `The page did not answer within ${Math.round(ms / 1000)} s.`)),
				ms,
			);
			const check = () => {
				if (tab.dialog !== undefined)
					reject(
						new Refusal(
							"dialog",
							`The page shows a ${tab.dialog.type} dialog: ${JSON.stringify(tab.dialog.message)}. Answer it first (dialog).`,
						),
					);
				else if (tab.crashed === "memory")
					reject(new Refusal("memory", "The page ran out of memory and was stopped. Reload it, or go elsewhere."));
				else if (tab.crashed) reject(new Refusal("crashed", "The page crashed. Reload it."));
				else if (!this.#tabs.has(tab.id)) reject(new Refusal("gone", "The tab closed."));
			};
			look = setInterval(check, 50);
			check();
		});
		try {
			return await Promise.race([work, stopped]);
		} finally {
			clearTimeout(timer);
			clearInterval(look);
		}
	}

	/** Every frame of `tab`: its id, its parent's, the session it answers in; the page itself first. */
	async #framesOf(tab) {
		const frames = [];
		const add = (session, { frame, childFrames = [] }) => {
			frames.push({
				id: frame.id,
				parent: frame.parentId,
				session,
				root: frames.every((one) => one.session !== session),
			});
			for (const child of childFrames) add(session, child);
		};
		for (const session of [tab.session, ...tab.frames.keys()]) {
			try {
				add(session, (await this.#devtools.send("Page.getFrameTree", {}, session)).frameTree);
			} catch {
				// A frame that went meanwhile.
			}
		}
		return frames.slice(0, 40);
	}

	/** `call` (of `__pb`) in `frame`, in the helper's own world there. */
	async #inFrame(frame, call, userGesture = true) {
		const { executionContextId } = await this.#devtools.send(
			"Page.createIsolatedWorld",
			{ frameId: frame.id, worldName: WORLD },
			frame.session,
		);
		const { result, exceptionDetails } = await this.#devtools.send(
			"Runtime.evaluate",
			{
				expression: `${INJECTED};__pb.${call}`,
				contextId: executionContextId,
				returnByValue: true,
				userGesture,
			},
			frame.session,
		);
		if (exceptionDetails !== undefined)
			throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
		return result.value;
	}

	async #selection(tab) {
		try {
			for (const frame of await this.#framesOf(tab)) {
				const text = await this.#within(tab, this.#inFrame(frame, "selection()"), 2000);
				if (text !== "") return text.slice(0, 1_000_000);
			}
		} catch {
			// Nothing to copy from a page that doesn't answer.
		}
		return "";
	}

	/** The frame and element a ref names: `e12` on the page, `f2e5` in its second frame. */
	async #refOf(tab, ref) {
		const [, frame = "0", element] = /^(?:f(\d+))?(e\d+)$/.exec(ref) ?? [];
		if (element === undefined) throw new Refusal("ref", `${ref} is no ref: take one from a snapshot, as e12.`);
		const known = Number(frame) === 0 ? (await this.#framesOf(tab))[0] : tab.refs?.[Number(frame)];
		if (known === undefined) throw new Refusal("ref", `${ref} is not on the page any more: take a new snapshot.`);
		return { frame: known, element };
	}

	/** Where `frame`'s corner is on the page, in the page's pixels. */
	async #cornerOf(tab, frame) {
		const frames = await this.#framesOf(tab);
		let x = 0;
		let y = 0;
		for (let at = frame; at.parent !== undefined || at.session !== tab.session; ) {
			const parent = frames.find((one) => one.id === at.parent) ?? frames[0];
			const { backendNodeId } = await this.#devtools.send("DOM.getFrameOwner", { frameId: at.id }, parent.session);
			const { model } = await this.#devtools.send("DOM.getBoxModel", { backendNodeId }, parent.session);
			x += model.content[0];
			y += model.content[1];
			// That box is measured from the corner of the parent's process: go on from the frame at its root.
			at = frames.find((one) => one.session === parent.session && one.root) ?? frames[0];
		}
		return { x, y };
	}

	async #pointAt(tab, ref) {
		const { frame, element } = await this.#refOf(tab, ref);
		const place = await this.#within(tab, this.#inFrame(frame, `place(${JSON.stringify(element)})`));
		if (place.error !== undefined) throw refusedAt(ref, place);
		const corner = await this.#within(tab, this.#cornerOf(tab, frame));
		return { x: place.x + corner.x, y: place.y + corner.y };
	}

	/** Waits out what an action set off, a navigation above all; answers where the browser is then. */
	async #settled(ms = 10_000) {
		await later(150);
		const until = Date.now() + ms;
		while (this.#active?.loading && this.#active.dialog === undefined && Date.now() < until) await later(50);
		const tab = this.#active;
		if (tab === undefined) return { tab: null, url: "", title: "", loading: false, dialog: null };
		return { tab: tab.id, url: tab.url, title: tab.title, loading: tab.loading, dialog: tab.dialog ?? null };
	}

	async #navigate(tab, url) {
		const before = tab.url;
		// A page that ended starts anew with this one.
		tab.crashed = null;
		tab.loading = true;
		tab.url = url;
		this.#tell();
		// A page process started before the tab was set up would tell nothing of its page.
		await tab.prepared;
		const { errorText, loaderId } = await this.#devtools.send("Page.navigate", { url }, tab.session);
		if (errorText !== undefined) {
			tab.loading = false;
			// A download, an empty answer: still on the page before.
			if (tab.url === url && errorText === "net::ERR_ABORTED") tab.url = before;
		}
		// None: the same document, only another fragment. Else until the new one is in place of the old.
		if (loaderId !== undefined && errorText === undefined) {
			for (let tries = 0; tab.loader !== loaderId && this.#tabs.has(tab.id) && tries < 600; tries++) await later(25);
		}
		void this.#history(tab);
		return errorText;
	}

	#tabNamed(id) {
		const tab = this.#tabs.get(id);
		if (tab === undefined) throw new Refusal("tab", `There is no tab ${id}.`);
		return tab;
	}

	/** One command, of the toolbar or a tool. Reading state and clearing diagnostics needn't start Chromium. */
	async command({ name, ...args }) {
		if (name === "state") return this.state();
		if (name === "clear-diagnostics") {
			// Keep each console's cursor monotonic. Forget unfinished requests too, so a late failure can't reappear.
			for (const tab of this.#tabs.values()) {
				tab.console = [];
				tab.failed = [];
				tab.network = [];
				tab.requests.clear();
			}
			return {};
		}
		await this.start(name === "goto" ? undefined : args.start);
		const tab = this.#active;
		if (tab === undefined) throw new Refusal("tab", "The browser has no tab yet.");
		const page = (method, params) => this.#devtools.send(method, params, tab.session);
		switch (name) {
			case "start":
				return this.state();
			case "goto": {
				const url = addressOf(args.url);
				const error = await this.#within(tab, this.#navigate(tab, url), 60_000);
				return { ...(await this.#settled(15_000)), error: error ?? null };
			}
			case "back":
			case "forward": {
				const { currentIndex, entries } = await page("Page.getNavigationHistory");
				const entry = entries[currentIndex + (name === "back" ? -1 : 1)];
				if (entry !== undefined && (name === "forward" || canGoBack(currentIndex, entries)))
					await page("Page.navigateToHistoryEntry", { entryId: entry.id });
				return this.#settled();
			}
			case "reload":
				if (tab.crashed !== null) await this.#navigate(tab, tab.url);
				else await page("Page.reload", { ignoreCache: args.fresh === true });
				return this.#settled();
			case "stop":
				await page("Page.stopLoading");
				return this.#settled(0);
			case "tab-open": {
				const url = args.url === undefined ? "about:blank" : addressOf(args.url);
				this.#opening = true;
				try {
					const { targetId } = await this.#devtools.send("Target.createTarget", { url });
					const opened = [...this.#tabs.values()].find(({ target }) => target === targetId);
					if (opened !== undefined) await this.#activate(opened);
				} finally {
					this.#opening = false;
				}
				return this.#settled();
			}
			case "tab-select":
				await this.#activate(this.#tabNamed(args.tab));
				return this.#settled(0);
			case "tab-close": {
				const closing = this.#tabNamed(args.tab);
				await this.#devtools.send("Target.closeTarget", { targetId: closing.target });
				for (let tries = 0; this.#tabs.has(closing.id) && closing.dialog === undefined && tries < 40; tries++)
					await later(25);
				for (let tries = 0; this.#active === undefined && tries < 40; tries++) await later(25);
				return this.#settled(0);
			}
			case "dialog":
				if (tab.dialog === undefined) throw new Refusal("nodialog", "The page shows no dialog.");
				await page("Page.handleJavaScriptDialog", {
					accept: args.accept,
					...(args.text === undefined ? {} : { promptText: args.text }),
				});
				return this.#settled();
			case "snapshot":
				return this.#snapshot(tab);
			case "click": {
				const { x, y } = args.ref === undefined ? args : await this.#pointAt(tab, args.ref);
				const button = args.button ?? "left";
				const clicks = args.double === true ? 2 : 1;
				this.#lastPress = { at: Date.now(), background: false };
				for (const viewer of this.#viewers.values())
					this.#send(viewer, { type: "pointer", x: x * this.#zoom, y: y * this.#zoom });
				page("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
				for (let click = 1; click <= clicks; click++) {
					page("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons: 1, clickCount: click });
					page("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount: click });
				}
				return this.#settled();
			}
			case "type": {
				const { frame, element } = await this.#refOf(tab, args.ref);
				const call = `focus(${JSON.stringify(element)},${JSON.stringify(args.text)},${args.append !== true})`;
				const focused = await this.#within(tab, this.#inFrame(frame, call));
				if (focused.error !== undefined) throw refusedAt(args.ref, focused);
				if (!focused.done) {
					if (args.text.length > LONG_TEXT) await this.#insert(tab, args.text);
					else if (args.text !== "") await this.#within(tab, page("Input.insertText", { text: args.text }));
					else if (args.append !== true) this.#press(tab, "Backspace");
				}
				if (args.submit === true) this.#press(tab, "Enter");
				return this.#settled();
			}
			case "select": {
				const { frame, element } = await this.#refOf(tab, args.ref);
				const chosen = await this.#within(
					tab,
					this.#inFrame(frame, `choose(${JSON.stringify(element)},${JSON.stringify(args.option)})`),
				);
				if (chosen.error !== undefined) throw refusedAt(args.ref, chosen);
				return this.#settled();
			}
			case "press":
				this.#press(tab, args.key);
				return this.#settled();
			case "scroll": {
				const { width, height } = this.#view;
				const { x, y } =
					args.ref === undefined
						? { x: width / 2 / this.#zoom, y: height / 2 / this.#zoom }
						: await this.#pointAt(tab, args.ref);
				page("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: args.dx ?? 0, deltaY: args.dy ?? 0 });
				await later(300);
				const { cssVisualViewport: at, cssContentSize: size } = await this.#within(
					tab,
					page("Page.getLayoutMetrics"),
				);
				return { y: Math.round(at.pageY), height: Math.round(at.clientHeight), of: Math.round(size.height) };
			}
			case "screenshot":
				return this.#screenshot(tab, args.whole === true);
			case "evaluate": {
				const work = page("Runtime.evaluate", {
					expression: `(async () => {${args.code}\n})()`,
					awaitPromise: true,
					returnByValue: true,
					userGesture: true,
				});
				const { result, exceptionDetails } = await this.#within(tab, work, args.waitMs ?? 15_000);
				if (exceptionDetails !== undefined) {
					return {
						ok: false,
						error: (exceptionDetails.exception?.description ?? exceptionDetails.text).slice(0, 4000),
					};
				}
				const json = JSON.stringify(result.value ?? null);
				if (json.length > 400_000)
					throw new Refusal("large", "The value is larger than 400,000 characters of JSON: return less.");
				return { ok: true, value: JSON.parse(json) };
			}
			case "network":
				return tab.network;
			case "inspect": {
				if (args.tab !== tab.id) throw new Refusal("tab", "The active tab changed. Pick an element again.");
				if (!Number.isFinite(args.x) || !Number.isFinite(args.y)) throw new Refusal("point", "Invalid point.");
				const frame = { id: tab.target, session: tab.session };
				const call = `inspect(${args.x / this.#zoom},${args.y / this.#zoom})`;
				const result = await this.#within(tab, this.#inFrame(frame, call, false));
				if (tab !== this.#active) throw new Refusal("tab", "The active tab changed. Pick an element again.");
				if (result === null) throw new Refusal("point", "There is no element at this point.");
				return result;
			}
			case "console": {
				const after = args.after ?? 0;
				return {
					console: tab.console.filter(({ n }) => n > after),
					failed: tab.failed.filter(({ n }) => n > after),
					next: tab.said,
				};
			}
			case "wait":
				return this.#wait(tab, args);
		}
		throw new Refusal("command", `There is no command ${name}.`);
	}

	#press(tab, pressed) {
		const parts = pressed === "+" ? ["+"] : pressed.split(/\+(?=.)/);
		const key = parts.pop();
		const held = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, shift: 8 };
		const modifiers = parts.reduce((sum, name) => {
			const bit = held[name.toLowerCase()];
			if (bit === undefined) throw new Refusal("key", `${name} is no modifier: Control, Shift, Alt or Meta.`);
			return sum | bit;
		}, 0);
		const known = KEYS[key.toLowerCase()];
		if (known === undefined && [...key].length !== 1)
			throw new Refusal("key", `${key} is no key: a character, or a name as Enter, Tab, Escape, ArrowDown.`);
		const upper = key.toUpperCase();
		const [name, code, keyCode] = known ?? [
			(modifiers & 8) !== 0 ? upper : key,
			/^[A-Z]$/.test(upper) ? `Key${upper}` : /^\d$/.test(key) ? `Digit${key}` : "",
			/^[A-Z0-9]$/.test(upper) ? upper.charCodeAt(0) : 0,
		];
		this.#key(tab, { action: "down", key: name, code, keyCode, modifiers });
		this.#key(tab, { action: "up", key: name, code, keyCode, modifiers });
	}

	async #snapshot(tab) {
		const frames = await this.#within(tab, this.#framesOf(tab));
		const [main, ...others] = frames;
		const top = await this.#within(tab, this.#inFrame(main, 'snapshot("")'));
		let text = top.text;
		let cut = top.cut;
		tab.refs = [main];
		for (const frame of others) {
			const prefix = `f${tab.refs.length}`;
			let inside;
			try {
				inside = await this.#within(tab, this.#inFrame(frame, `snapshot(${JSON.stringify(prefix)})`), 3000);
			} catch (error) {
				if (error instanceof Refusal && error.code === "dialog") throw error;
				continue;
			}
			if (inside.text === "") continue;
			tab.refs.push(frame);
			if (text.length + inside.text.length > 60_000) {
				cut = true;
				break;
			}
			text += `\n\n--- frame ${prefix} ${JSON.stringify(inside.title)} ${inside.url.slice(0, 200)}\n${inside.text}`;
			cut ||= inside.cut;
		}
		return { tab: tab.id, url: tab.url, title: tab.title, text, cut };
	}

	async #screenshot(tab, whole) {
		await this.#devtools.send("Page.bringToFront", {}, tab.session);
		const { cssVisualViewport: at, cssContentSize: size } = await this.#within(
			tab,
			this.#devtools.send("Page.getLayoutMetrics", {}, tab.session),
		);
		const area = whole
			? { x: 0, y: 0, width: size.width, height: Math.min(size.height, 8000) }
			: { x: at.pageX, y: at.pageY, width: at.clientWidth, height: at.clientHeight };
		const clip = { ...area, scale: 1 / this.#view.scale };
		for (const quality of [80, 60, 40, 20]) {
			const { data } = await this.#within(
				tab,
				this.#devtools.send(
					"Page.captureScreenshot",
					{ format: "jpeg", quality, clip, captureBeyondViewport: whole },
					tab.session,
				),
				30_000,
			);
			if (data.length <= 700_000)
				return { data, mimeType: "image/jpeg", width: Math.round(area.width), height: Math.round(area.height) };
		}
		throw new Refusal("large", "The picture is too large: take one of the visible part.");
	}

	async #wait(tab, { text, selector, url, gone = false, timeoutMs = 10_000 }) {
		const asks = `(${JSON.stringify(text ?? null)} === null || (document.body?.innerText ?? "").includes(${JSON.stringify(text ?? "")})) && (${JSON.stringify(selector ?? null)} === null || document.querySelector(${JSON.stringify(selector ?? "*")}) !== null)`;
		const until = Date.now() + timeoutMs;
		do {
			const now = this.#active ?? tab;
			let holds = url === undefined || now.url.includes(url);
			if (holds && (text !== undefined || selector !== undefined)) {
				const { result, exceptionDetails } = await this.#within(
					now,
					this.#devtools.send("Runtime.evaluate", { expression: asks, returnByValue: true }, now.session),
				).catch((error) => {
					if (error instanceof Refusal) throw error;
					return { result: { value: false } };
				});
				if (exceptionDetails !== undefined) throw new Refusal("selector", `${selector} is no selector.`);
				holds = result.value === true;
			} else if (holds && url === undefined) holds = !now.loading;
			if (holds !== gone) return { met: true, ...(await this.#settled(0)) };
			await later(150);
		} while (Date.now() < until);
		return { met: false, ...(await this.#settled(0)) };
	}
}

/** Whether there is a page to go back to: not the blank one each tab starts with. */
const canGoBack = (index, entries) => index > 1 || (index === 1 && entries[0].url !== "about:blank");

const KEYS = Object.fromEntries(
	[
		["Enter", "Enter", 13],
		["Tab", "Tab", 9],
		["Escape", "Escape", 27],
		["Backspace", "Backspace", 8],
		["Delete", "Delete", 46],
		["Insert", "Insert", 45],
		["Home", "Home", 36],
		["End", "End", 35],
		["PageUp", "PageUp", 33],
		["PageDown", "PageDown", 34],
		["ArrowLeft", "ArrowLeft", 37],
		["ArrowUp", "ArrowUp", 38],
		["ArrowRight", "ArrowRight", 39],
		["ArrowDown", "ArrowDown", 40],
		...Array.from({ length: 12 }, (_, index) => [`F${index + 1}`, `F${index + 1}`, 112 + index]),
	].map((entry) => [entry[0].toLowerCase(), entry]),
);
KEYS.space = [" ", "Space", 32];
KEYS.esc = KEYS.escape;

const PROBLEMS = {
	limits: "This machine can't hold a browser to a memory limit of its own, so none is started.",
	memory: "The browser ran out of memory and was stopped.",
	missing: "This machine has no Chromium or Google Chrome.",
	sandbox: "Chromium can't start its sandbox on this machine, and it is not run without one.",
	root: "Chromium doesn't run as root with its sandbox on: use a machine account that isn't root.",
	busy: "Another Chromium uses this browser's profile.",
	libraries: "Chromium lacks a system library on this machine.",
	crashed: "Chromium stopped.",
};
function problemIn(stderr) {
	if (/running as root without --no-sandbox/i.test(stderr)) return "root";
	if (/no usable sandbox|sandbox.*(failed|denied|not permitted)|SUID sandbox helper/i.test(stderr)) return "sandbox";
	if (/error while loading shared libraries/i.test(stderr)) return "libraries";
	if (/profile appears to be in use|SingletonLock|existing browser session/i.test(stderr)) return "busy";
	return "crashed";
}

function refusedAt(ref, { error, by, options }) {
	const words = {
		gone: `${ref} is not on the page any more: take a new snapshot.`,
		hidden: `${ref} is not visible.`,
		covered: `${ref} is covered by ${by}.`,
		select: `${ref} is a select: choose with select.`,
		noselect: `${ref} is no select.`,
		nooption: `${ref} has no such option it could choose. Its options: ${options?.slice(0, 50).join(" | ")}`,
		nofield: `${ref} takes no text.`,
		readonly: `${ref} can't be changed.`,
		file: `${ref} takes a file: this browser uploads none.`,
		value: `${ref} doesn't take that value (a date as 2026-01-31, a time as 09:30, a color as #aabbcc).`,
	};
	return new Refusal(error, words[error] ?? error);
}

function shownValue(value) {
	if (value.type === "string") return value.value;
	if (value.value !== undefined) return JSON.stringify(value.value);
	if (value.preview?.properties !== undefined) {
		const inside = value.preview.properties
			.map(({ name, value: shown }) => (value.subtype === "array" ? shown : `${name}: ${shown}`))
			.join(", ");
		return value.subtype === "array" ? `[${inside}]` : `{${inside}}`;
	}
	return value.description ?? value.unserializableValue ?? value.type;
}
function placeOf(frame) {
	return frame?.url ? `${frame.url.slice(0, 300)}:${(frame.lineNumber ?? 0) + 1}` : "";
}

/** The page script as text: what it tells goes through the binding only its own world has. */
const INJECTED = `(${pageScript.toString()})((message) => globalThis.${BINDING}?.(JSON.stringify(message)))`;

/** One record of a viewer's stream: its kind (0 a ping, 1 JSON, 2 a frame), its length, its bytes. */
function record(kind, bytes) {
	const head = Buffer.alloc(5);
	head[0] = kind;
	head.writeUInt32BE(bytes.length, 1);
	return Buffer.concat([head, bytes]);
}
/** A frame: its number, the page's size in its own pixels, and the JPEG. */
function frameBytes(number, width, height, jpeg) {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(number, 0);
	head.writeUInt16BE(Math.round(width), 4);
	head.writeUInt16BE(Math.round(height), 6);
	return Buffer.concat([head, jpeg]);
}

/* ───────────── The server ───────────── */

function writePrivate(path, text) {
	const next = `${path}.${process.pid}.new`;
	writeFileSync(next, text, { mode: 0o600 });
	renameSync(next, path);
}

function readRun(folder) {
	try {
		return JSON.parse(readFileSync(join(folder, "run.json"), "utf8"));
	} catch {
		return undefined;
	}
}

/** Asks the helper `run` names; undefined when nothing answers there. */
function ask(run, method, path) {
	return new Promise((resolve) => {
		const asked = request(
			{
				host: "127.0.0.1",
				port: run.port,
				method,
				path,
				headers: { authorization: `Bearer ${run.token}` },
				timeout: 5000,
			},
			(response) => {
				let text = "";
				response.on("data", (chunk) => {
					text += chunk;
				});
				response.on("end", () => {
					try {
						resolve(response.statusCode === 200 ? JSON.parse(text) : undefined);
					} catch {
						resolve(undefined);
					}
				});
			},
		);
		asked.on("error", () => resolve(undefined));
		asked.on("timeout", () => asked.destroy());
		asked.end();
	});
}

/** Whether this machine's systemd knows `OOMPolicy` for a scope; asked once, by running nothing much in one. */
let KEEPS_OTHERS = false;

/**
 * Readies the slice with its limit, and tries a scope in it; why not, where it can't be had. Nothing is ever started
 * without: there is no way round it.
 */
function readyLimits() {
	if (process.platform !== "linux") return "it needs Linux with systemd";
	if (!existsSync(join(RUNTIME, "systemd", "private"))) return "systemd doesn't run for this account";
	const { all } = limits();
	if (!runs("systemctl", ["--user", "set-property", "--runtime", SLICE, `MemoryMax=${all}`, "MemorySwapMax=0"]))
		return "systemd refused the limit";
	KEEPS_OTHERS = runs("systemd-run", scoped(64 * 1024 ** 2, true, ["true"]));
	if (!KEEPS_OTHERS && !runs("systemd-run", scoped(64 * 1024 ** 2, false, ["true"]))) return "systemd gave no scope";
	return undefined;
}

async function ensure(folder) {
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	// Made by the Pi as it wrote this file, maybe readable by others: the token and the profiles are this account's alone.
	chmodSync(folder, 0o700);
	const running = readRun(folder);
	const health = running === undefined ? undefined : await ask(running, "GET", "/health");
	if (health?.version === VERSION) return;
	if (health !== undefined) {
		await ask(running, "POST", "/quit");
		for (let tries = 0; tries < 100 && (await ask(running, "GET", "/health")) !== undefined; tries++)
			await later(100);
	}
	const lacking = readyLimits();
	if (lacking !== undefined) throw new Refusal("limits", lacking);
	// In a scope of its own it outlives whoever asked, and their service.
	const child = spawn(
		"systemd-run",
		scoped(limits().helper, KEEPS_OTHERS, [process.execPath, FILE, "serve", folder]),
		{
			detached: true,
			stdio: "ignore",
			cwd: folder,
			env: { ...process.env, XDG_RUNTIME_DIR: RUNTIME },
		},
	);
	let ended;
	child.once("error", () => {
		ended = NO_LIMITS;
	});
	child.once("exit", (code) => {
		ended = code ?? 1;
	});
	child.unref();
	for (let tries = 0; tries < 200; tries++) {
		await later(50);
		if (ended === NO_LIMITS) throw new Refusal("limits", "the kernel holds no limit there");
		const run = readRun(folder);
		if (run?.version === VERSION && (await ask(run, "GET", "/health"))?.version === VERSION) return;
	}
	throw new Error("the helper did not start");
}

async function serve(folder) {
	const lacking = readyLimits();
	if (lacking !== undefined || !limited(groupOf(process.pid), limits().helper)) process.exit(NO_LIMITS);
	const token = randomBytes(32).toString("hex");
	const expected = Buffer.from(`Bearer ${token}`);
	const browsers = new Map();
	const browserOf = (id) => {
		if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new Refusal("browser", "No such browser.");
		let browser = browsers.get(id);
		if (browser === undefined) {
			browser = new Browser(join(folder, "browsers", id));
			browsers.set(id, browser);
		}
		return browser;
	};
	let usedAt = Date.now();
	let port = 0;

	const server = createServer(async (req, res) => {
		const answer = (status, value) => {
			const body = JSON.stringify(value);
			res.writeHead(status, {
				"content-type": "application/json",
				"content-length": Buffer.byteLength(body),
				"cache-control": "no-store",
			});
			res.end(body);
		};
		try {
			const given = Buffer.from(req.headers.authorization ?? "");
			if (req.headers.host !== `127.0.0.1:${port}` || req.headers.origin !== undefined)
				return answer(403, { error: "refused" });
			if (given.length !== expected.length || !timingSafeEqual(given, expected))
				return answer(401, { error: "refused" });
			usedAt = Date.now();
			const url = new URL(req.url, "http://127.0.0.1");
			const [, first, id, verb] = url.pathname.split("/");
			if (req.method === "GET" && url.pathname === "/health")
				return answer(200, { version: VERSION, pid: process.pid });
			if (req.method === "POST" && url.pathname === "/quit") {
				answer(200, {});
				return void quit();
			}
			if (first !== "browsers" || id === undefined) return answer(404, { error: "missing" });
			if (req.method === "GET" && verb === "stream") {
				res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
				res.flushHeaders();
				const browser = browserOf(id);
				browser.watch(url.searchParams.get("viewer") ?? "", res);
				// Its failure is in the state everyone is told.
				return void browser.start(url.searchParams.get("start") ?? undefined).catch(() => {});
			}
			if (req.method !== "POST") return answer(404, { error: "missing" });
			const body = JSON.parse((await bodyOf(req)) || "{}");
			if (verb === "input") {
				browserOf(id).input(body.viewer, body.messages);
				return answer(200, {});
			}
			if (verb === "command") return answer(200, { ok: true, value: await browserOf(id).command(body) });
			if (verb === "remove") {
				await browserOf(id).remove();
				browsers.delete(id);
				return answer(200, {});
			}
			return answer(404, { error: "missing" });
		} catch (error) {
			if (res.headersSent) return void res.destroy();
			if (error instanceof Refusal) return answer(200, { ok: false, code: error.code, error: error.message });
			answer(200, { ok: false, code: "failed", error: String(error?.message ?? error).slice(0, 500) });
		}
	});
	// A viewer's stream lasts as long as someone looks.
	server.requestTimeout = 0;
	server.keepAliveTimeout = 30_000;

	let quitting;
	const quit = () => {
		quitting ??= (async () => {
			const run = readRun(folder);
			if (run?.pid === process.pid) rmSync(join(folder, "run.json"), { force: true });
			server.close();
			await Promise.all([...browsers.values()].map((browser) => browser.close()));
			process.exit(0);
		})();
		return quitting;
	};
	// One browser's mishap is not the others' end.
	process.on("unhandledRejection", (error) => {
		writePrivate(join(folder, "last-error.txt"), `${new Date().toISOString()} ${error?.stack ?? error}\n`);
	});
	process.on("SIGTERM", quit);
	process.on("SIGINT", quit);

	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	port = server.address().port;
	writePrivate(join(folder, "run.json"), JSON.stringify({ port, token, pid: process.pid, version: VERSION }));
	// The files of helpers before this one.
	for (const name of readdirSync(folder)) {
		if (/^helper-[0-9a-f]+$/.test(name) && !FILE.startsWith(join(folder, name)))
			rmSync(join(folder, name), { recursive: true, force: true });
	}
	setInterval(
		() => {
			const all = [...browsers.values()];
			if (all.some(({ watched }) => watched)) return;
			if (Date.now() - Math.max(usedAt, ...all.map((browser) => browser.usedAt)) > IDLE_MS) void quit();
		},
		Math.min(60_000, IDLE_MS / 4),
	);
}

async function bodyOf(req) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > BODY_MAX) throw new Refusal("large", "Too much at once.");
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}

if (
	process.argv[1] !== undefined &&
	existsSync(process.argv[1]) &&
	realpathSync(process.argv[1]) === realpathSync(FILE)
) {
	const [, , mode, folder] = process.argv;
	if (mode === "ensure") {
		try {
			await ensure(folder);
			console.log("ready");
		} catch (error) {
			console.error(String(error?.message ?? error));
			process.exitCode = error instanceof Refusal ? NO_LIMITS : 1;
		}
	} else if (mode === "serve") await serve(folder);
}
