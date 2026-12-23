// What the person does on the page's picture, as messages for the browser: the mouse, the wheel, fingers, keys, typed
// text (an input method's and a phone keyboard's too), paste and copy. Keys go through a hidden field over the picture,
// so the browser's own paste, input methods and on-screen keyboards work. A key a command of the Pi takes is left to it.

import type { BrowserSession } from "./browser-session.ts";
import { BACKSPACE, CTRL, ENTER, type Key, keyFor, keyTyping, META, modifiersOf, rewritten } from "./keys.ts";
import { TEXT_MAX, type ViewerMessage } from "./own.ts";

/** What the input works on and tells. */
export type ScreenInputOptions = {
	readonly session: BrowserSession;
	/** The box the picture is in, the picture, and the hidden field. */
	readonly area: HTMLElement;
	readonly canvas: HTMLCanvasElement;
	readonly field: HTMLTextAreaElement;
	/** Whether a finger is the main pointer: the page then gets touches, as on a phone. */
	readonly touch: boolean;
	/** Whether a command of the Pi takes the key. */
	readonly takes: (event: KeyboardEvent) => boolean;
	readonly onAddress: () => void;
	readonly onCopied: (outcome: "copied" | "nothing" | "refused") => void;
	readonly onTooMuch: () => void;
	/** Where a `<select>` would open, in the area's pixels. */
	readonly onPress: (at: { readonly x: number; readonly y: number }) => void;
};

/** What the hidden field always holds: a phone's keyboard deletes only where there is something to delete. */
const FILLER = " ";

const BUTTONS = ["left", "middle", "right", "back", "forward"] as const;

/** Whether the person's own machine is a Mac (an iPad's keyboard has its shortcuts too). */
export function onMac(): boolean {
	return /Mac|iPhone|iPad/.test(navigator.platform);
}

/** Starts listening; the answer stops it. */
export function screenInput(options: ScreenInputOptions): () => void {
	const { session, area, canvas, field, touch, takes } = options;
	const over = new AbortController();
	const { signal } = over;
	const here = onMac() ? "mac" : "other";

	/** A place on the page, in its own pixels, for one on the screen. */
	const placeOf = (clientX: number, clientY: number) => {
		const box = canvas.getBoundingClientRect();
		const size = session.shown().size ?? { width: box.width, height: box.height };
		return {
			x: ((clientX - box.left) / Math.max(1, box.width)) * size.width,
			y: ((clientY - box.top) / Math.max(1, box.height)) * size.height,
		};
	};
	const pressedAt = (clientX: number, clientY: number) => {
		const box = area.getBoundingClientRect();
		options.onPress({ x: clientX - box.left, y: clientY - box.top });
	};

	/** Whether `event` is on the picture, not on what lies over it (a dialog, a select's choices), which is this page's. */
	const mine = (event: Event) => event.target === area || event.target === canvas || event.target === field;

	/* The mouse */

	const mouse = (event: PointerEvent, action: "move" | "down" | "up"): ViewerMessage => ({
		type: "mouse",
		action,
		...placeOf(event.clientX, event.clientY),
		button: action === "move" ? "none" : (BUTTONS[event.button] ?? "left"),
		buttons: event.buttons & 31,
		clicks: action === "move" ? 0 : clicks.count,
		modifiers: modifiersOf(event),
	});
	const clicks = { count: 0, at: 0, x: 0, y: 0, button: -1 };
	const pointers = !touch;
	if (pointers) {
		area.addEventListener(
			"pointerdown",
			(event) => {
				if (!mine(event)) return;
				event.preventDefault();
				field.focus({ preventScroll: true });
				area.setPointerCapture(event.pointerId);
				const again =
					event.timeStamp - clicks.at < 500 &&
					event.button === clicks.button &&
					Math.hypot(event.clientX - clicks.x, event.clientY - clicks.y) < 5;
				Object.assign(clicks, {
					count: again ? (clicks.count % 3) + 1 : 1,
					at: event.timeStamp,
					x: event.clientX,
					y: event.clientY,
					button: event.button,
				});
				pressedAt(event.clientX, event.clientY);
				session.send(mouse(event, "move"), mouse(event, "down"));
			},
			{ signal },
		);
		area.addEventListener("pointermove", (event) => mine(event) && session.move(mouse(event, "move")), { signal });
		area.addEventListener("pointerup", (event) => mine(event) && session.send(mouse(event, "up")), { signal });
		area.addEventListener("pointercancel", (event) => mine(event) && session.send(mouse(event, "up")), { signal });
		// The page's own menu is the browser's on the machine: this one would act on a picture.
		area.addEventListener("contextmenu", (event) => mine(event) && event.preventDefault(), { signal });
		// A middle press here would scroll this page.
		area.addEventListener("mousedown", (event) => mine(event) && event.preventDefault(), { signal });
	}
	area.addEventListener(
		"wheel",
		(event) => {
			if (!mine(event)) return;
			event.preventDefault();
			const by =
				event.deltaMode === WheelEvent.DOM_DELTA_LINE
					? 24
					: event.deltaMode === WheelEvent.DOM_DELTA_PAGE
						? 600
						: 1;
			session.move({
				type: "wheel",
				...placeOf(event.clientX, event.clientY),
				dx: event.deltaX * by,
				dy: event.deltaY * by,
				modifiers: modifiersOf(event) & ~(CTRL | META),
			});
		},
		{ signal, passive: false },
	);

	/* Fingers */

	if (touch) {
		const known: number[] = [];
		const points = (list: TouchList) =>
			[...list].slice(0, 5).map((finger) => {
				// Browsers number fingers as they like; the browser on the machine takes small numbers.
				if (!known.includes(finger.identifier)) known.push(finger.identifier);
				return { id: known.indexOf(finger.identifier), ...placeOf(finger.clientX, finger.clientY) };
			});
		const listen = (
			name: "touchstart" | "touchmove" | "touchend" | "touchcancel",
			heard: (event: TouchEvent) => void,
		) =>
			area.addEventListener(
				name,
				(event) => {
					if (!mine(event)) return;
					event.preventDefault();
					heard(event);
				},
				{ signal, passive: false },
			);
		listen("touchstart", (event) => {
			const first = event.touches[0];
			if (first !== undefined) pressedAt(first.clientX, first.clientY);
			session.send({ type: "touch", action: "start", points: points(event.touches) });
		});
		listen("touchmove", (event) => session.move({ type: "touch", action: "move", points: points(event.touches) }));
		listen("touchend", (event) => {
			session.send({ type: "touch", action: "end", points: [] });
			// The fingers still down go on as a new touch.
			if (event.touches.length > 0) session.send({ type: "touch", action: "start", points: points(event.touches) });
			else known.length = 0;
		});
		listen("touchcancel", () => {
			known.length = 0;
			session.send({ type: "touch", action: "cancel", points: [] });
		});
	}

	/* Keys */

	const down = new Map<string, Key>();
	const send = (action: "down" | "up", key: Key, repeat = false) =>
		session.send({ type: "key", action, ...key, ...(repeat ? { repeat } : {}) });
	const press = (key: Key) => {
		send("down", key);
		send("up", key);
	};
	const type = (text: string) => {
		for (const character of text.length <= 3 ? text : "") {
			// A page that listens for keys hears a plain character as one; anything else comes as text.
			if (/^[\x20-\x7e]$/.test(character)) press(keyTyping(character));
			else session.send({ type: "text", text: character });
		}
		if (text.length > 3) session.send({ type: "text", text });
	};
	const releaseAll = () => {
		for (const key of down.values()) send("up", key);
		down.clear();
	};
	field.addEventListener(
		"keydown",
		(event) => {
			// An input method's own keys, and a phone keyboard's, which tells only text.
			if (event.isComposing || event.keyCode === 229 || event.key === "Dead" || event.key === "Unidentified") return;
			if (takes(event)) return;
			const command = here === "mac" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.altKey;
			const letter = event.key.toLowerCase();
			// The browser's paste comes as an event of its own, with what is on the person's clipboard.
			if (command && letter === "v") return;
			event.preventDefault();
			const history = here === "mac" ? event.metaKey : event.altKey;
			if (command && letter === "l") return options.onAddress();
			if (command && letter === "r")
				return void session.command({ name: "reload", ...(event.shiftKey ? { fresh: true } : {}) });
			if (history && event.key === (here === "mac" ? "[" : "ArrowLeft"))
				return void session.command({ name: "back" });
			if (history && event.key === (here === "mac" ? "]" : "ArrowRight"))
				return void session.command({ name: "forward" });
			const key = keyFor(
				{
					key: event.key,
					code: event.code,
					keyCode: event.keyCode,
					location: event.location,
					altKey: event.altKey,
					ctrlKey: event.ctrlKey,
					metaKey: event.metaKey,
					shiftKey: event.shiftKey,
					altGraph: event.getModifierState("AltGraph"),
				},
				here,
			);
			if (command && letter === "c") return void copy(session).then(options.onCopied);
			if (command && letter === "x") {
				// Read before the page takes it away.
				return void copy(session).then((outcome) => {
					options.onCopied(outcome);
					if (outcome === "copied") press(key);
				});
			}
			send("down", key, event.repeat);
			// A Mac tells no release of a key pressed with Cmd.
			if (here === "mac" && event.metaKey && event.key !== "Meta") send("up", key);
			else down.set(event.code, key);
		},
		{ signal },
	);
	field.addEventListener(
		"keyup",
		(event) => {
			const key = down.get(event.code);
			if (key === undefined) return;
			down.delete(event.code);
			send("up", key);
		},
		{ signal },
	);
	field.addEventListener("blur", releaseAll, { signal });

	/* Text that comes without keys */

	const fill = () => {
		field.value = FILLER;
		field.setSelectionRange(FILLER.length, FILLER.length);
	};
	fill();
	field.addEventListener("focus", fill, { signal });
	let composed: string | undefined;
	field.addEventListener(
		"compositionstart",
		() => {
			composed = "";
			field.value = "";
			field.dataset.composing = "";
		},
		{ signal },
	);
	field.addEventListener(
		"compositionupdate",
		(event) => {
			// A phone's keyboard composes every word: it shows as it is typed. An input method at a desk shows its own.
			if (!touch || composed === undefined) return;
			const { back, text } = rewritten(composed, event.data);
			for (let count = 0; count < back; count++) press(BACKSPACE);
			type(text);
			composed = event.data;
		},
		{ signal },
	);
	field.addEventListener(
		"compositionend",
		(event) => {
			const { back, text } = rewritten(composed ?? "", event.data);
			if (touch) for (let count = 0; count < back; count++) press(BACKSPACE);
			type(text);
			composed = undefined;
			delete field.dataset.composing;
			// After the browser wrote the word into the field.
			setTimeout(fill);
		},
		{ signal },
	);
	field.addEventListener(
		"beforeinput",
		(event) => {
			if (event.isComposing || event.inputType === "insertCompositionText") return;
			event.preventDefault();
			switch (event.inputType) {
				case "insertText":
				case "insertReplacementText":
					if (event.data !== null) type(event.data);
					return;
				case "insertLineBreak":
				case "insertParagraph":
					return press(ENTER);
				case "deleteContentBackward":
					return press(BACKSPACE);
				case "deleteWordBackward":
					return press({ ...BACKSPACE, modifiers: CTRL });
			}
		},
		{ signal },
	);
	field.addEventListener(
		"input",
		() => {
			if (composed === undefined) fill();
		},
		{ signal },
	);
	field.addEventListener(
		"paste",
		(event) => {
			event.preventDefault();
			paste(session, event.clipboardData?.getData("text/plain") ?? "", options.onTooMuch);
		},
		{ signal },
	);

	return () => {
		releaseAll();
		over.abort();
	};
}

/** Puts `text` where the page's focus is. */
export function paste(session: BrowserSession, text: string, tooMuch: () => void): void {
	if (text.length > TEXT_MAX) tooMuch();
	else if (text !== "") session.send({ type: "text", text: text.replaceAll("\r\n", "\n") });
}

/** Copies what is selected on the page to the person's clipboard. Called right from their press: browsers ask for one. */
export async function copy(session: BrowserSession): Promise<"copied" | "nothing" | "refused"> {
	const reading = session.copy();
	try {
		if (typeof ClipboardItem === "undefined") await navigator.clipboard.writeText(await selected(reading));
		else {
			const item = selected(reading).then((text) => new Blob([text], { type: "text/plain" }));
			// The write may be refused before it reads: then nobody else hears that nothing was selected.
			item.catch(() => {});
			await navigator.clipboard.write([new ClipboardItem({ "text/plain": item })]);
		}
		return "copied";
	} catch {
		return (await reading) === "" ? "nothing" : "refused";
	}
}

/** The text `reading` finds; rejects when there is none, so nothing takes the place of what the clipboard holds. */
async function selected(reading: Promise<string>): Promise<string> {
	const text = await reading;
	if (text === "") throw new Error("nothing is selected");
	return text;
}
