// The browser's view: the bar, the tabs, the page's picture with what the person does on it, and what the picture can't
// show (a dialog, a select's choices, why nothing is there). A person who only watches gets the picture and the tabs, no
// controls. The live connection is `browser-session.ts`'s, the input `screen-input.ts`'s.

import { Button, IconButton, Input, Text } from "@earendil-works/elanor-react";
import {
	AddIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	CloseIcon,
	CloseSmallIcon,
	CommandScope,
	ErrorLine,
	RefreshIcon,
	type ThingViewProps,
	useAction,
	useCommandTakes,
	useErrorText,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import {
	type CSSProperties,
	type FormEvent,
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import styles from "./browser.module.css";
import { BrowserSession, type Shown } from "./browser-session.ts";
import type { Command, Dialog, Tab, WindowKind } from "./contract.ts";
import { Developer, type Panel } from "./developer.tsx";
import { Feedback, type Selection } from "./feedback.tsx";
import { ESCAPE, type Key, TAB } from "./keys.ts";
import { messages } from "./messages.ts";
import type { Choice } from "./own.ts";
import { copy, paste, screenInput } from "./screen-input.ts";
import { markedFrame, type Preset, picked, presets, viewport } from "./viewport.ts";

/** What the view reads: its registration's `read`. */
export const WINDOW_READ = ["machine", "paused"] as const;

/** The browser's view (see the file's head). */
export function BrowserScreen({ held }: ThingViewProps<typeof WindowKind, typeof WINDOW_READ>) {
	const { t } = useMessages(messages);
	const read = held.can.read;
	// A browser moved to another machine is another connection.
	const { machine, paused } = held.data;
	const pause = useAction(held.can.use);
	const toggle = held.can.use?.setPaused;
	const session = useSession(read, machine);
	const shown = useSyncExternalStore(session.subscribe, session.shown);
	const address = useRef<HTMLInputElement>(null);
	const [note, setNote] = useState<string>();
	const { state, drives } = shown;
	const tab = state?.tabs.find(({ id }) => id === state.active);
	const run = useCallback(
		(command: Command) => {
			setNote(undefined);
			void session.command(command).then((answer) => {
				if (answer?.ok === false && answer.code !== "lost" && answer.code !== "dialog") setNote(answer.error);
			});
		},
		[session],
	);
	return (
		<CommandScope keeps="control-keys">
			<div
				className={styles.view}
				data-browser={shown.connection}
				data-browser-drives={drives ? "" : undefined}
				data-browser-status={state?.status}
				data-browser-url={tab?.url}
			>
				<Bar address={address} drives={drives} run={run} tab={tab} />
				{state !== undefined && state.tabs.length > 1 ? (
					<TabRow active={state.active} drives={drives} run={run} tabs={state.tabs} />
				) : null}
				<Screen
					pauseControl={
						toggle === undefined ? null : (
							<Button
								density="compact"
								hierarchy={paused ? "primary" : "secondary"}
								disabled={pause.pending}
								aria-pressed={paused}
								onClick={() => void pause.run((ctx) => toggle({ paused: !paused }, ctx))}
							>
								{t(paused ? "resume" : "pause")}
							</Button>
						)
					}
					address={address}
					run={run}
					session={session}
					setNote={setNote}
					shown={shown}
					tab={tab}
				/>
				{shown.connection === "connected" && state !== undefined && !drives ? (
					<Text className={styles.line} data-browser-watching="">
						{t("watching")}
					</Text>
				) : null}
				<ErrorLine text={pause.error} />
				{paused ? <Text className={styles.line}>{t("pausedHint")}</Text> : null}
				<Notice note={note} session={session} setNote={setNote} shown={shown} />
			</div>
		</CommandScope>
	);
}

/** The live session of the browser `read` gives, connected while the view shows. */
function useSession(
	read: ThingViewProps<typeof WindowKind, typeof WINDOW_READ>["held"]["can"]["read"],
	machine: string | null,
): BrowserSession {
	const action = useAction(read);
	const latest = useRef({ read, run: action.overlap });
	useLayoutEffect(() => {
		latest.current = { read, run: action.overlap };
	});
	const [session] = useState(
		() =>
			new BrowserSession(
				(ctx) => {
					const now = latest.current.read;
					// The view goes with Read: a last attempt meanwhile finds nothing.
					return now === undefined ? Promise.reject(new Error("browser: not readable")) : now.attach({}, ctx);
				},
				() => latest.current.run,
			),
	);
	useEffect(() => {
		if (machine === null) return;
		session.start();
		return () => session.stop();
	}, [session, machine]);
	return session;
}

type Run = (command: Command) => void;

/** Back, forward, reload, the address, a new tab. */
function Bar({
	address,
	drives,
	run,
	tab,
}: {
	readonly address: RefObject<HTMLInputElement | null>;
	readonly drives: boolean;
	readonly run: Run;
	readonly tab: Tab | undefined;
}) {
	const { t } = useMessages(messages);
	// What the person types; none: the address follows the page.
	const [typed, setTyped] = useState<string>();
	const url = tab === undefined || tab.url === "about:blank" ? "" : tab.url;
	const go = (event: FormEvent) => {
		event.preventDefault();
		if (typed === undefined && url === "") return;
		run({ name: "goto", url: typed?.trim() || url });
		setTyped(undefined);
		address.current?.blur();
	};
	return (
		<form className={styles.bar} data-browser-bar="" onSubmit={go}>
			<IconButton
				aria-label={t("back")}
				data-browser-back=""
				disabled={!drives || tab?.back !== true}
				onClick={() => run({ name: "back" })}
			>
				<ChevronLeftIcon />
			</IconButton>
			<IconButton
				aria-label={t("forward")}
				data-browser-forward=""
				disabled={!drives || tab?.forward !== true}
				onClick={() => run({ name: "forward" })}
			>
				<ChevronRightIcon />
			</IconButton>
			<IconButton
				aria-label={t(tab?.loading ? "stop" : "reload")}
				data-browser-reload={tab?.loading ? "loading" : ""}
				disabled={!drives || tab === undefined}
				onClick={() => run({ name: tab?.loading ? "stop" : "reload" })}
			>
				{tab?.loading ? <CloseIcon /> : <RefreshIcon />}
			</IconButton>
			<div className={styles.address}>
				<Input
					aria-label={t("address")}
					autoCapitalize="off"
					autoComplete="off"
					autoCorrect="off"
					data-browser-address=""
					enterKeyHint="go"
					inputMode="url"
					onBlur={() => setTyped(undefined)}
					onChange={(event) => setTyped(event.currentTarget.value)}
					onFocus={(event) => event.currentTarget.select()}
					onKeyDown={(event) => {
						if (event.key !== "Escape") return;
						setTyped(undefined);
						event.currentTarget.blur();
					}}
					placeholder={t("address")}
					readOnly={!drives}
					ref={address}
					spellCheck={false}
					value={typed ?? url}
				/>
			</div>
			<IconButton
				aria-label={t("newTab")}
				data-browser-new-tab=""
				disabled={!drives}
				onClick={() => {
					run({ name: "tab-open" });
					address.current?.focus();
				}}
			>
				<AddIcon />
			</IconButton>
		</form>
	);
}

/** The tabs, once there is more than one. */
function TabRow({
	active,
	drives,
	run,
	tabs,
}: {
	readonly active: number | null;
	readonly drives: boolean;
	readonly run: Run;
	readonly tabs: readonly Tab[];
}) {
	const { t } = useMessages(messages);
	return (
		<nav aria-label={t("tabs")} className={styles.tabs} data-browser-tabs={tabs.length}>
			{tabs.map((tab) => {
				const name = tab.title || (tab.url === "about:blank" ? t("emptyTab") : tab.url);
				return (
					<div className={styles.tab} data-active={tab.id === active ? "" : undefined} key={tab.id}>
						<button
							aria-pressed={tab.id === active}
							className={styles.tabName}
							data-browser-tab={tab.id}
							disabled={!drives}
							onClick={() => run({ name: "tab-select", tab: tab.id })}
							title={name}
							type="button"
						>
							{tab.dialog ? "● " : ""}
							{name}
						</button>
						{drives ? (
							<IconButton
								aria-label={t("closeTab", name)}
								data-browser-close-tab={tab.id}
								onClick={() => run({ name: "tab-close", tab: tab.id })}
							>
								<CloseSmallIcon />
							</IconButton>
						) : null}
					</div>
				);
			})}
		</nav>
	);
}

/** The page's picture, the input on it, and what lies over it. */
export function Screen({
	pauseControl,
	address,
	run,
	session,
	setNote,
	shown,
	tab,
}: {
	readonly address: RefObject<HTMLInputElement | null>;
	readonly run: Run;
	readonly session: BrowserSession;
	readonly pauseControl: ReactNode;
	readonly setNote: (note: string | undefined) => void;
	readonly shown: Shown;
	readonly tab: Tab | undefined;
}) {
	const { t } = useMessages(messages);
	const area = useRef<HTMLDivElement>(null);
	const canvas = useRef<HTMLCanvasElement>(null);
	const field = useRef<HTMLTextAreaElement>(null);
	const [pressed, setPressed] = useState({ x: 0, y: 0 });
	const touch = useTouchScreen();
	const [preset, setPreset] = useState<Preset>("fit");
	const [rotated, setRotated] = useState(false);
	const fixed = viewport(preset, rotated);
	const [panel, setPanel] = useState<Panel>();
	const [mode, setMode] = useState<"annotate" | "inspect">();
	const [selection, setSelection] = useState<Selection>();
	const [element, setElement] = useState<unknown>();
	const pending = useRef(0);
	const [busy, setBusy] = useState(false);
	const takes = useCommandTakes();
	const { drives, state, size, pointer } = shown;
	const locked = !!mode || !!selection;
	// biome-ignore lint/correctness/useExhaustiveDependencies: tab, navigation and connection changes invalidate the picked frame.
	useLayoutEffect(() => {
		pending.current++;
		setElement(undefined);
		setMode(undefined);
		setBusy(false);
		setSelection(undefined);
		if (!drives) setPanel(undefined);
	}, [tab?.id, tab?.url, drives, shown.connection]);
	const choose = (next: typeof mode) => {
		pending.current++;
		setBusy(false);
		setMode(next);
	};
	const pick = async (clientX: number, clientY: number) => {
		const picture = canvas.current;
		if (!mode || busy || !picture || !tab || !size) return;
		const { x, y } = picked(size, picture.getBoundingClientRect(), clientX, clientY);
		const ticket = ++pending.current;
		setBusy(true);
		try {
			const [answer, screenshot] = await Promise.all([
				session.command({ name: "inspect", x, y, tab: tab.id }),
				mode === "annotate" ? markedFrame(picture, size, x, y) : undefined,
			]);
			if (ticket !== pending.current) return;
			if (!answer?.ok) {
				setNote(answer?.error || t("disconnected"));
				return;
			}
			if (screenshot) setSelection({ url: tab.url, x, y, ...size, element: answer.value, screenshot });
			else setElement(answer.value);
			setMode(undefined);
		} catch {
			if (ticket === pending.current) setNote(t("captureFailed"));
		} finally {
			if (ticket === pending.current) setBusy(false);
		}
	};
	const copied = useCallback(
		(outcome: "copied" | "nothing" | "refused") =>
			setNote(t(outcome === "copied" ? "copied" : outcome === "nothing" ? "nothingCopied" : "noClipboard")),
		[setNote, t],
	);
	const tooMuch = useCallback(() => setNote(t("tooMuch")), [setNote, t]);
	const latest = useRef({ takes, copied, tooMuch });
	useLayoutEffect(() => {
		latest.current = { takes, copied, tooMuch };
	});
	useEffect(() => {
		session.drawInto(canvas.current ?? undefined);
		return () => session.drawInto(undefined);
	}, [session]);
	// The pane's size, which the page takes while this person drives.
	useEffect(() => {
		const box = area.current!;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const tell = () => {
			if (locked) return;
			const width = fixed?.width ?? box.clientWidth;
			const height = fixed?.height ?? box.clientHeight;
			if (width > 0 && height > 0)
				session.view({ type: "view", width, height, scale: devicePixelRatio || 1, touch });
		};
		const look = () => session.seen(document.visibilityState === "visible");
		tell();
		look();
		const observer = new ResizeObserver(() => {
			clearTimeout(timer);
			timer = setTimeout(tell, 100);
		});
		observer.observe(box);
		document.addEventListener("visibilitychange", look);
		return () => {
			clearTimeout(timer);
			observer.disconnect();
			document.removeEventListener("visibilitychange", look);
		};
	}, [session, touch, fixed?.width, fixed?.height, locked]);
	useEffect(() => {
		if (!drives || locked) return;
		return screenInput({
			session,
			area: area.current!,
			canvas: canvas.current!,
			field: field.current!,
			touch,
			takes: (event) => latest.current.takes(event),
			onAddress: () => address.current?.focus(),
			onCopied: (outcome) => latest.current.copied(outcome),
			onTooMuch: () => latest.current.tooMuch(),
			onPress: setPressed,
		});
	}, [session, drives, touch, address, locked]);
	// A field of the page took the focus from a tap: a phone's keyboard comes up with the hidden field's (where the
	// browser allows that so long after the tap; else the Keyboard button does it).
	useEffect(() => {
		if (!touch || !drives || locked) return;
		if (shown.editable) field.current?.focus({ preventScroll: true });
		else field.current?.blur();
	}, [shown.editable, touch, drives, locked]);
	const crashed = tab !== undefined && tab.crashed !== null;
	const stale = shown.connection !== "connected" || state?.status !== "ready" || crashed;
	return (
		<>
			{drives ? (
				<div className={styles.controls}>
					<select
						aria-label={t("viewport")}
						value={preset}
						disabled={locked}
						onChange={(e) => {
							setPreset(e.target.value as Preset);
							setRotated(false);
						}}
					>
						<option value="fit">
							{t("fit")}
							{size ? ` · ${size.width}×${size.height}` : ""}
						</option>
						{(Object.keys(presets) as (keyof typeof presets)[]).map((name) => {
							const dimensions = viewport(name, preset === name && rotated);
							return (
								<option key={name} value={name}>
									{t(name)} · {dimensions?.width}×{dimensions?.height}
								</option>
							);
						})}
					</select>
					{fixed ? (
						<Button density="compact" hierarchy="tertiary" disabled={locked} onClick={() => setRotated(!rotated)}>
							{t("rotate")}
						</Button>
					) : null}
					<Button
						hierarchy="secondary"
						density="compact"
						disabled={stale || !size || !!selection || !!state?.dialog}
						aria-pressed={mode === "annotate"}
						onClick={() => choose(mode === "annotate" ? undefined : "annotate")}
					>
						{t(mode === "annotate" ? "cancel" : "annotate")}
					</Button>
					<Button
						density="compact"
						hierarchy="tertiary"
						aria-pressed={!!panel}
						disabled={stale || !!selection}
						onClick={() => {
							choose(undefined);
							setPanel(panel ? undefined : "console");
						}}
					>
						{t("tools")}
					</Button>
					{pauseControl}
				</div>
			) : null}
			<div
				className={styles.screen}
				data-browser-screen={size === undefined ? "" : `${size.width}x${size.height}`}
				data-drives={drives ? "" : undefined}
				data-stale={stale ? "" : undefined}
				ref={area}
				style={{ cursor: drives ? shown.cursor : "default" }}
			>
				<canvas
					aria-label={tab?.title || t("page")}
					className={styles.picture}
					ref={canvas}
					role="img"
					style={size === undefined ? { display: "none" } : pictureStyle(size)}
				/>
				<textarea
					aria-label={t("pageInput")}
					autoCapitalize="off"
					autoComplete="off"
					autoCorrect="off"
					className={styles.field}
					data-browser-input=""
					readOnly={!drives || locked}
					ref={field}
					spellCheck={false}
					tabIndex={drives ? 0 : -1}
				/>
				{pointer === undefined || size === undefined ? null : (
					<Pointer area={canvas} key={pointer.n} place={pointer} size={size} />
				)}
				{mode && size && !stale ? (
					<button
						type="button"
						aria-label={t("pickHint")}
						disabled={busy}
						className={styles.pick}
						style={pictureStyle(size)}
						onClick={(e) => {
							const box = e.currentTarget.getBoundingClientRect();
							void pick(
								e.detail === 0 ? box.left + box.width / 2 : e.clientX,
								e.detail === 0 ? box.top + box.height / 2 : e.clientY,
							);
						}}
					>
						<span>{busy ? "…" : t("pickHint")}</span>
					</button>
				) : null}
				<Standing run={run} session={session} shown={shown} tab={tab} />
				{state?.dialog ? <Ask dialog={state.dialog} drives={drives} key={state.dialog.message} run={run} /> : null}
				{shown.choosing === undefined || !drives ? null : (
					<Choices
						at={pressed}
						choosing={shown.choosing}
						onChoose={(index) => {
							session.choose(index);
							field.current?.focus({ preventScroll: true });
						}}
					/>
				)}
			</div>
			{selection && drives ? (
				<div className={styles.review}>
					<Feedback selection={selection} onClose={() => setSelection(undefined)} />
				</div>
			) : null}
			{panel && drives && tab ? (
				<Developer
					key={`${tab.id}:${tab.url}`}
					session={session}
					panel={panel}
					element={element}
					picking={mode === "inspect"}
					change={(next) => {
						choose(undefined);
						setPanel(next);
					}}
					onPick={() => choose(mode === "inspect" ? undefined : "inspect")}
					onClose={() => {
						choose(undefined);
						setPanel(undefined);
					}}
				/>
			) : null}
			{touch && drives && !locked ? (
				<Keys copied={copied} field={field} session={session} tooMuch={tooMuch} />
			) : null}
		</>
	);
}

/** The picture at the page's own size, smaller where the pane is. */
function pictureStyle({ width, height }: { readonly width: number; readonly height: number }): CSSProperties {
	return {
		aspectRatio: `${width} / ${height}`,
		inlineSize: `min(100%, ${width}px, ${(100 * width) / height}cqh)`,
		blockSize: "auto",
	};
}

/** Where the agents just clicked. */
function Pointer({
	area,
	place,
	size,
}: {
	readonly area: RefObject<HTMLCanvasElement | null>;
	readonly place: { readonly x: number; readonly y: number };
	readonly size: { readonly width: number; readonly height: number };
}) {
	const mark = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const picture = area.current;
		if (picture === null || mark.current === null) return;
		mark.current.style.insetInlineStart = `${picture.offsetLeft + (place.x / size.width) * picture.offsetWidth}px`;
		mark.current.style.insetBlockStart = `${picture.offsetTop + (place.y / size.height) * picture.offsetHeight}px`;
	}, [area, place, size]);
	return <div className={styles.pointer} data-browser-pointer="" ref={mark} />;
}

/** Why there is no page to see: connecting, starting, what the machine lacks, a crash. */
function Standing({
	run,
	session,
	shown,
	tab,
}: {
	readonly run: Run;
	readonly session: BrowserSession;
	readonly shown: Shown;
	readonly tab: Tab | undefined;
}) {
	const { t } = useMessages(messages);
	const errorText = useErrorText();
	const { over, trouble, state, connection, drives } = shown;
	const again = (
		<Button data-browser-again="" onClick={() => session.start()}>
			{t("tryAgain")}
		</Button>
	);
	const says = (code: string, text: string, detail?: string, action?: React.ReactNode) => (
		<output className={styles.over} data-browser-standing={code}>
			<Text>{text}</Text>
			{detail ? <span className={styles.detail}>{detail}</span> : null}
			{action}
		</output>
	);
	if (over === "gone") return says("gone", t("gone"));
	if (over === "forbidden") return says("forbidden", t("forbidden"));
	if (over !== undefined) return says("refused", errorText(over.error));
	if (trouble !== undefined) return says(trouble.code, t(TROUBLES[trouble.code]), trouble.detail, again);
	if (connection !== "connected" || state === undefined) return says("connecting", t("connecting"));
	if (state.status === "starting") return says("starting", t("starting"));
	if (state.status === "stopped") {
		const start = drives ? (
			<Button data-browser-again="" onClick={() => run({ name: "start" })}>
				{t(["crashed", "memory", "limits"].includes(state.problem ?? "crashed") ? "startAgain" : "tryAgain")}
			</Button>
		) : undefined;
		return says(state.problem ?? "stopped", t(PROBLEMS[state.problem ?? ""] ?? "problemCrashed"), undefined, start);
	}
	if (tab !== undefined && tab.crashed !== null) {
		const reload = drives ? <Button onClick={() => run({ name: "reload" })}>{t("reload")}</Button> : undefined;
		return says(`page-${tab.crashed}`, t(tab.crashed === "memory" ? "pageMemory" : "pageCrashed"), undefined, reload);
	}
	return null;
}

const TROUBLES = {
	offline: "troubleOffline",
	limits: "troubleLimits",
	node: "troubleNode",
	helper: "troubleHelper",
} as const;

const PROBLEMS: Readonly<
	Record<
		string,
		| "problemMissing"
		| "problemSandbox"
		| "problemRoot"
		| "problemLibraries"
		| "problemBusy"
		| "problemLimits"
		| "problemMemory"
		| undefined
	>
> = {
	missing: "problemMissing",
	sandbox: "problemSandbox",
	root: "problemRoot",
	libraries: "problemLibraries",
	busy: "problemBusy",
	limits: "problemLimits",
	memory: "problemMemory",
};

/** A page's dialog: it waits, whole, until someone who drives answers. */
function Ask({ dialog, drives, run }: { readonly dialog: Dialog; readonly drives: boolean; readonly run: Run }) {
	const { t } = useMessages(messages);
	const [text, setText] = useState(dialog.text);
	const first = useRef<HTMLButtonElement>(null);
	const leaving = dialog.type === "beforeunload";
	const prompt = dialog.type === "prompt";
	useEffect(() => {
		if (!prompt) first.current?.focus({ preventScroll: true });
	}, [prompt]);
	const answer = (accept: boolean) => run({ name: "dialog", accept, ...(prompt && accept ? { text } : {}) });
	return (
		<div className={`${styles.over} ${styles.shade}`} data-browser-dialog={dialog.type}>
			<form
				aria-label={leaving ? t("leave") : t("says", siteOf(dialog.url))}
				className={styles.ask}
				onKeyDown={(event) => {
					if (event.key === "Escape" && drives) answer(false);
				}}
				onSubmit={(event) => {
					event.preventDefault();
					answer(true);
				}}
				role="alertdialog"
			>
				<strong>{leaving ? t("leave") : t("says", siteOf(dialog.url))}</strong>
				<span>{leaving ? t("leaveText") : dialog.message}</span>
				{prompt ? (
					<Input
						aria-label={t("answer")}
						autoFocus
						data-browser-answer=""
						onChange={(event) => setText(event.currentTarget.value)}
						readOnly={!drives}
						value={text}
					/>
				) : null}
				{drives ? (
					<div className={styles.answers}>
						{dialog.type === "alert" ? null : (
							<Button data-browser-dialog-cancel="" hierarchy="secondary" onClick={() => answer(false)}>
								{t(leaving ? "stay" : "cancel")}
							</Button>
						)}
						<Button data-browser-dialog-ok="" ref={first} type="submit">
							{t(leaving ? "leaveNow" : "ok")}
						</Button>
					</div>
				) : null}
			</form>
		</div>
	);
}

/** The site an address is of, as a person names it. */
function siteOf(url: string): string {
	try {
		return new URL(url).host || url.slice(0, 60);
	} catch {
		return url.slice(0, 60);
	}
}

/** A select's choices, by the place it was pressed at. */
function Choices({
	at,
	choosing,
	onChoose,
}: {
	readonly at: { readonly x: number; readonly y: number };
	readonly choosing: { readonly options: readonly Choice[]; readonly chosen: number };
	readonly onChoose: (index: number) => void;
}) {
	const { t } = useMessages(messages);
	const list = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const box = list.current!;
		const around = box.parentElement!;
		// Below the press where it fits, else as far up as it must.
		box.style.insetInlineStart = `${Math.max(8, Math.min(at.x - 20, around.clientWidth - box.offsetWidth - 8))}px`;
		box.style.insetBlockStart = `${Math.max(8, Math.min(at.y + 16, around.clientHeight - box.offsetHeight - 8))}px`;
		const now =
			box.querySelector<HTMLElement>("[aria-selected=true]:enabled") ?? box.querySelector<HTMLElement>("button");
		now?.focus({ preventScroll: true });
		now?.scrollIntoView({ block: "nearest" });
	}, [at]);
	const step = (event: React.KeyboardEvent, by: number) => {
		event.preventDefault();
		const all = [...list.current!.querySelectorAll<HTMLButtonElement>("button:enabled")];
		all[all.indexOf(document.activeElement as HTMLButtonElement) + by]?.focus();
	};
	return (
		<div className={styles.over} data-browser-choices={choosing.options.length}>
			<button
				aria-label={t("cancel")}
				className={styles.away}
				onClick={() => onChoose(-1)}
				tabIndex={-1}
				type="button"
			/>
			<div
				aria-label={t("choices")}
				className={styles.choices}
				onKeyDown={(event) => {
					event.stopPropagation();
					if (event.key === "Escape") onChoose(-1);
					else if (event.key === "ArrowDown") step(event, 1);
					else if (event.key === "ArrowUp") step(event, -1);
				}}
				ref={list}
				role="listbox"
				tabIndex={-1}
			>
				{choosing.options.map(({ label, group, disabled }, index) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: a choice is its place in the list, which never changes here.
					<ChoiceLine group={group !== choosing.options[index - 1]?.group ? group : ""} key={index}>
						<button
							aria-selected={index === choosing.chosen}
							className={styles.choice}
							data-browser-choice={index}
							disabled={disabled}
							onClick={() => onChoose(index)}
							role="option"
							type="button"
						>
							{label || "\u00a0"}
						</button>
					</ChoiceLine>
				))}
			</div>
		</div>
	);
}

/** A choice, its group's name before the first of a group. */
function ChoiceLine({ children, group }: { readonly children: React.ReactNode; readonly group: string }) {
	return (
		<>
			{group === "" || group === undefined ? null : <span className={styles.group}>{group}</span>}
			{children}
		</>
	);
}

/** What a touch screen's keyboard lacks, and the way to it. */
function Keys({
	copied,
	field,
	session,
	tooMuch,
}: {
	readonly copied: (outcome: "copied" | "nothing" | "refused") => void;
	readonly field: RefObject<HTMLTextAreaElement | null>;
	readonly session: BrowserSession;
	readonly tooMuch: () => void;
}) {
	const { t } = useMessages(messages);
	const press = (key: Key) =>
		session.send({ type: "key", action: "down", ...key }, { type: "key", action: "up", ...key });
	const keep = (event: React.PointerEvent) => event.preventDefault();
	const pasteNow = () =>
		navigator.clipboard?.readText().then(
			(text) => paste(session, text, tooMuch),
			() => copied("refused"),
		);
	return (
		<div aria-label={t("keyboard")} className={styles.keys} data-browser-keys="" role="toolbar">
			<Button
				data-browser-keyboard=""
				density="compact"
				hierarchy="secondary"
				onClick={() => {
					const input = field.current;
					if (input === null) return;
					if (document.activeElement === input) input.blur();
					else input.focus({ preventScroll: true });
				}}
				onPointerDown={keep}
			>
				{t("keyboard")}
			</Button>
			<Button density="compact" hierarchy="tertiary" onClick={() => press(ESCAPE)} onPointerDown={keep}>
				{t("escape")}
			</Button>
			<Button density="compact" hierarchy="tertiary" onClick={() => press(TAB)} onPointerDown={keep}>
				{t("tabKey")}
			</Button>
			<Button
				density="compact"
				hierarchy="tertiary"
				onClick={() => void copy(session).then(copied)}
				onPointerDown={keep}
			>
				{t("copy")}
			</Button>
			<Button density="compact" hierarchy="tertiary" onClick={pasteNow} onPointerDown={keep}>
				{t("paste")}
			</Button>
		</div>
	);
}

/** A passing word: what a command refused, a download that was stopped, a copy. */
function Notice({
	note,
	session,
	setNote,
	shown,
}: {
	readonly note: string | undefined;
	readonly session: BrowserSession;
	readonly setNote: (note: string | undefined) => void;
	readonly shown: Shown;
}) {
	const { t } = useMessages(messages);
	const { notice } = shown;
	const text = notice === undefined ? note : notice.kind === "download" ? t("download", notice.name) : t("upload");
	useEffect(() => {
		if (text === undefined) return;
		const timer = setTimeout(() => {
			session.hideNotice();
			setNote(undefined);
		}, 6000);
		return () => clearTimeout(timer);
	}, [text, session, setNote]);
	return (
		<div data-browser-notice="">
			<ErrorLine text={text} />
		</div>
	);
}

/** Whether a finger is the device's main pointer. */
function useTouchScreen(): boolean {
	return useSyncExternalStore(
		(changed) => {
			const query = matchMedia(COARSE);
			query.addEventListener("change", changed);
			return () => query.removeEventListener("change", changed);
		},
		() => matchMedia(COARSE).matches,
	);
}

const COARSE = "(pointer: coarse)";
