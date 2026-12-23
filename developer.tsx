import { Button } from "@earendil-works/elanor-react";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useState } from "react";
import styles from "./browser.module.css";
import type { BrowserSession } from "./browser-session.ts";
import { messages } from "./messages.ts";

export type Panel = "console" | "network" | "element";
type Entry = { n: number; level: string; text: string; at: string };
type Request = { method: string; url: string; type: string; status: number | null; error?: string };

/** Diagnostics are pulled only on demand, never sent to the conversation. */
export function Developer({
	session,
	panel,
	change,
	element,
	onClose,
	onPick,
	picking,
}: {
	session: BrowserSession;
	panel: Panel;
	change: (tab: Panel) => void;
	element: unknown;
	onClose: () => void;
	onPick: () => void;
	picking: boolean;
}) {
	const { t } = useMessages(messages);
	const [refresh, request] = useState(0);
	const [logs, setLogs] = useState<{ entries: Entry[]; requests: Request[]; error?: string }>();
	// biome-ignore lint/correctness/useExhaustiveDependencies: refresh is the manual reload counter.
	useEffect(() => {
		let live = true;
		setLogs(undefined);
		if (panel === "element") return;
		void session.command({ name: panel }).then((answer) => {
			if (!live) return;
			if (!answer?.ok) {
				setLogs({ entries: [], requests: [], error: answer?.error || t("disconnected") });
				return;
			}
			setLogs(
				panel === "console"
					? { entries: (answer.value as { console: Entry[] }).console, requests: [] }
					: { entries: [], requests: answer.value as Request[] },
			);
		});
		return () => {
			live = false;
		};
	}, [session, panel, refresh, t]);
	return (
		<section aria-label={t("tools")} className={styles.developer}>
			<div className={styles.controls}>
				{(["console", "network", "element"] as const).map((name) => (
					<Button
						key={name}
						density="compact"
						hierarchy={panel === name ? "secondary" : "tertiary"}
						aria-pressed={panel === name}
						onClick={() => change(name)}
					>
						{t(name)}
					</Button>
				))}
				{panel === "element" ? (
					<Button density="compact" hierarchy="secondary" onClick={onPick} aria-pressed={picking}>
						{t(picking ? "cancel" : "pick")}
					</Button>
				) : (
					<Button density="compact" hierarchy="secondary" onClick={() => request((n) => n + 1)}>
						{t("refresh")}
					</Button>
				)}
				<Button density="compact" hierarchy="tertiary" onClick={onClose}>
					{t("close")}
				</Button>
			</div>
			<div className={styles.logs}>
				{panel === "element" ? (
					element === undefined || picking ? (
						t("pickHint")
					) : (
						<pre>{JSON.stringify(element, null, 2)}</pre>
					)
				) : logs === undefined ? (
					"…"
				) : (
					(logs.error ??
					(logs.entries.length + logs.requests.length === 0 ? (
						t("empty")
					) : (
						<>
							{logs.entries
								.slice()
								.reverse()
								.map(({ n, level, text, at }) => (
									<div key={n}>
										<strong>{level}</strong> {text} <small>{at}</small>
									</div>
								))}
							{logs.requests
								.slice()
								.reverse()
								.map(({ method, url, status, type, error }, index) => (
									// biome-ignore lint/suspicious/noArrayIndexKey: a read-only snapshot of possibly identical requests.
									<div key={index}>
										<strong>
											{error || status || "…"} {method}
										</strong>{" "}
										{url} <small>{type}</small>
									</div>
								))}
						</>
					)))
				)}
			</div>
		</section>
	);
}
