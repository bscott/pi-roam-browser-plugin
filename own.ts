// What the plugin's own facets share: the live socket's address and messages, and how the helper's stream is framed.
//
// The socket (`/x/bscott.browser/attach/<workspace>/<browser>`) carries one page's view of a browser. Server to page:
// text frames are `ServerMessage`s, binary frames are pictures (`FRAME_HEAD` bytes of head, then a JPEG). Page to server:
// text frames, each an array of `ViewerMessage`s in order. The server relays both; what they mean is the helper's
// (`helper/helper.mjs`). Of a socket that only watches, the server passes on `ack` and `seen` alone.

import {
	arr,
	bool,
	int,
	lit,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { type BrowserState, Command, type CommandAnswer, type WindowId } from "./contract.ts";
import { browserPlugin } from "./plugin.ts";

/** The live socket's path: below it, the browser's workspace and id. */
export const ATTACH_PATH = browserPlugin.route("attach");

/** The live socket's address of `browser` from `workspace`: both in the path, so a sign-in for it is for it alone. */
export function attachPath(workspace: WorkspaceId, browser: WindowId): string {
	return `${ATTACH_PATH}/${encodeURIComponent(workspace)}/${encodeURIComponent(browser)}`;
}

/** The person may no longer see the browser or its machine: the page stops. */
export const CLOSE_FORBIDDEN = 4403;
/** The browser is gone. */
export const CLOSE_GONE = 4404;
/** What the person may do changed: the page attaches again, and the new socket carries what they may do now. */
export const CLOSE_ACCESS = 4409;
/** The machine can't run it (`trouble` said why): the page waits for the person's Try again. */
export const CLOSE_TROUBLE = 4500;
/** The server or the helper restarts: the page attaches again. */
export const CLOSE_RESTART = 1012;

/** How often the helper pings; a socket silent for three of them is replaced. */
export const PING_MS = 15_000;

/** The largest text one message carries (a paste). */
export const TEXT_MAX = 500_000;

const PIXEL = num({ min: -100_000, max: 100_000 });
const MODIFIERS = opt(int({ min: 0, max: 15 }));

/** What any page tells: the last picture it drew, whether anyone looks. */
export const WatchMessage = union([
	obj({ type: lit("ack"), frame: int({ min: 0 }) }),
	obj({ type: lit("seen"), seen: bool() }),
]);

/** What a page of a person who drives tells besides: its pane's size, input, commands. */
export const DriveMessage = union([
	obj({
		type: lit("view"),
		width: num({ min: 1, max: 20_000 }),
		height: num({ min: 1, max: 20_000 }),
		scale: num({ min: 0.1, max: 10 }),
		touch: bool(),
	}),
	obj({
		type: lit("mouse"),
		action: oneOf("move", "down", "up"),
		x: PIXEL,
		y: PIXEL,
		button: oneOf("none", "left", "middle", "right", "back", "forward"),
		buttons: int({ min: 0, max: 31 }),
		clicks: int({ min: 0, max: 3 }),
		modifiers: MODIFIERS,
	}),
	obj({ type: lit("wheel"), x: PIXEL, y: PIXEL, dx: PIXEL, dy: PIXEL, modifiers: MODIFIERS }),
	obj({
		type: lit("touch"),
		action: oneOf("start", "move", "end", "cancel"),
		points: arr(obj({ id: int({ min: 0, max: 100 }), x: PIXEL, y: PIXEL }), { max: 10 }),
		modifiers: MODIFIERS,
	}),
	obj({
		type: lit("key"),
		action: oneOf("down", "up"),
		key: str({ max: 40 }),
		code: str({ max: 40 }),
		keyCode: int({ min: 0, max: 1_000 }),
		location: opt(int({ min: 0, max: 3 })),
		repeat: opt(bool()),
		modifiers: MODIFIERS,
	}),
	obj({ type: lit("text"), text: str({ min: 1, max: TEXT_MAX }) }),
	obj({ type: lit("copy"), id: int({ min: 0 }) }),
	obj({ type: lit("select"), index: int({ min: -1, max: 10_000 }) }),
]);

/** A command of the page's toolbar, answered by its id. */
export const CommandMessage = obj({ type: lit("command"), id: int({ min: 0 }), command: Command });

/** What a page sends (see the file's head). */
export type ViewerMessage =
	| Static<typeof WatchMessage>
	| Static<typeof DriveMessage>
	| { readonly type: "command"; readonly id: number; readonly command: Command };

/** One choice of a `<select>`. */
export type Choice = { readonly label: string; readonly group: string; readonly disabled: boolean };

/** Why the machine can't run the browser: a key of the messages, and the machine's own words where it has some. */
export type TroubleCode = "offline" | "limits" | "node" | "helper";

/** What a page is told as text. */
export type ServerMessage =
	| { readonly type: "hello"; readonly drives: boolean }
	| ({ readonly type: "state" } & BrowserState)
	| { readonly type: "ping" }
	| { readonly type: "trouble"; readonly code: TroubleCode; readonly detail: string }
	| { readonly type: "answer"; readonly id: number; readonly answer: CommandAnswer }
	| { readonly type: "cursor"; readonly cursor: string }
	| { readonly type: "focus"; readonly editable: boolean }
	| { readonly type: "select"; readonly options: readonly Choice[]; readonly chosen: number }
	| { readonly type: "copied"; readonly id: number; readonly text: string }
	| { readonly type: "pointer"; readonly x: number; readonly y: number }
	| { readonly type: "notice"; readonly kind: "download" | "upload"; readonly name: string };

/** A picture's head: its number (4 bytes), the page's width and height in its own pixels (2 bytes each). */
export const FRAME_HEAD = 8;
