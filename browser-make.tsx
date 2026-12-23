// The browser kind's make form: the machine it runs on, of those the person may use here, and the page it starts at.

import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import {
	ErrorLine,
	InputRow,
	type MakeProps,
	PickRow,
	RowList,
	useMakeState,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { useMachines } from "@earendil-works/pi-roam/v1/web/environments";
import { useState } from "react";
import { messages } from "./messages.ts";

/** The make form (see the file's head). */
export function BrowserMake({ workspace, onState }: MakeProps<{ machine: MachineId; url?: string }>) {
	const { t } = useMessages(messages);
	const machines = useMachines(workspace);
	const [picked, setPicked] = useState<MachineId>();
	const [url, setUrl] = useState("");
	const usable = machines.kind === "ready" ? machines.rows.filter(({ access }) => access === "use") : [];
	const machine = picked ?? usable.find(({ status }) => status === "ready")?.machine ?? usable[0]?.machine;
	const loading = machines.kind === "loading";
	const start = url.trim();
	useMakeState(
		onState,
		() =>
			loading
				? { kind: "waiting" }
				: machine === undefined
					? { kind: "missing", line: t("noMachines") }
					: { kind: "ready", input: { machine, ...(start === "" ? {} : { url: start }) } },
		[loading, machine, start, t],
	);
	return (
		<div data-browser-make="">
			<RowList>
				<PickRow
					label={t("machine")}
					onPick={setPicked}
					options={usable.map((row) => ({ value: row.machine, label: row.name }))}
					placeholder={t("noMachine")}
					value={machine ?? ("" as MachineId)}
				/>
				<InputRow label={t("start")} onChange={setUrl} placeholder={t("startHint")} value={url} />
			</RowList>
			{machines.kind === "failed" || machines.kind === "unavailable" ? (
				<ErrorLine text={machines.kind === "failed" ? machines.error : machines.why} />
			) : null}
		</div>
	);
}
