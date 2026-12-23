// A key pressed in the pane, as the browser on the machine (a Linux one) is to see it: a Mac's shortcuts as Linux's, and
// the characters a layout makes with Option or AltGr as plain characters.

/** What a key press carries, as `KeyboardEvent` does. */
export type Pressed = {
	readonly key: string;
	readonly code: string;
	readonly keyCode: number;
	readonly location: number;
	readonly altKey: boolean;
	readonly ctrlKey: boolean;
	readonly metaKey: boolean;
	readonly shiftKey: boolean;
	readonly altGraph: boolean;
};

/** A key as the helper takes it. */
export type Key = {
	readonly key: string;
	readonly code: string;
	readonly keyCode: number;
	readonly location: number;
	readonly modifiers: number;
};

/** The modifiers' bits, DevTools' own. */
export const ALT = 1;
export const CTRL = 2;
export const META = 4;
export const SHIFT = 8;

/** The modifiers `event` holds, as bits. */
export function modifiersOf(event: Pick<Pressed, "altKey" | "ctrlKey" | "metaKey" | "shiftKey">): number {
	return (
		(event.altKey ? ALT : 0) | (event.ctrlKey ? CTRL : 0) | (event.metaKey ? META : 0) | (event.shiftKey ? SHIFT : 0)
	);
}

/** Cmd and an arrow on a Mac: to the line's or the text's end. */
const LINE_ENDS: Readonly<Record<string, { readonly key: string; readonly keyCode: number; readonly ctrl: boolean }>> =
	{
		ArrowLeft: { key: "Home", keyCode: 36, ctrl: false },
		ArrowRight: { key: "End", keyCode: 35, ctrl: false },
		ArrowUp: { key: "Home", keyCode: 36, ctrl: true },
		ArrowDown: { key: "End", keyCode: 35, ctrl: true },
	};

/** `event` for the browser, from a person on a Mac (`here`) or not. */
export function keyFor(event: Pressed, here: "mac" | "other"): Key {
	const { key, code, keyCode, location } = event;
	let modifiers = modifiersOf(event);
	const printable = [...key].length === 1;
	// A character the layout made: the modifier that made it is spent.
	if (printable && event.altGraph) modifiers &= ~(ALT | CTRL);
	else if (printable && here === "mac" && (modifiers & (CTRL | META)) === 0) modifiers &= ~ALT;
	if (here === "mac") {
		if ((modifiers & META) !== 0) {
			modifiers &= ~META;
			const end = LINE_ENDS[key];
			if (end !== undefined) {
				return {
					key: end.key,
					code: end.key,
					keyCode: end.keyCode,
					location: 0,
					modifiers: end.ctrl ? modifiers | CTRL : modifiers,
				};
			}
			modifiers |= CTRL;
		} else if ((modifiers & ALT) !== 0 && !printable) modifiers = (modifiers & ~ALT) | CTRL;
	}
	return { key, code, keyCode, location, modifiers };
}

/** The key that types `character`, for a keyboard that tells only text (a phone's). */
export function keyTyping(character: string): Key {
	const upper = character.toUpperCase();
	const letter = /^[A-Z]$/.test(upper);
	return {
		key: character,
		code: letter ? `Key${upper}` : /^\d$/.test(character) ? `Digit${character}` : character === " " ? "Space" : "",
		keyCode: letter || /^[\d ]$/.test(character) ? upper.charCodeAt(0) : 0,
		location: 0,
		modifiers: letter && character === upper ? SHIFT : 0,
	};
}

export const ENTER: Key = { key: "Enter", code: "Enter", keyCode: 13, location: 0, modifiers: 0 };
export const BACKSPACE: Key = { key: "Backspace", code: "Backspace", keyCode: 8, location: 0, modifiers: 0 };
export const ESCAPE: Key = { key: "Escape", code: "Escape", keyCode: 27, location: 0, modifiers: 0 };
export const TAB: Key = { key: "Tab", code: "Tab", keyCode: 9, location: 0, modifiers: 0 };

/** What turned `before` into `after` at a keyboard that rewrites its last word: how much to take back, what to type. */
export function rewritten(before: string, after: string): { readonly back: number; readonly text: string } {
	const old = [...before];
	const now = [...after];
	let same = 0;
	while (same < old.length && same < now.length && old[same] === now[same]) same++;
	return { back: old.length - same, text: now.slice(same).join("") };
}
