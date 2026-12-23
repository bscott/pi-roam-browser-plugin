// What the helper runs inside every page, in an isolated world of its own: the page's scripts can't see it or call it.
// It names the elements an agent may act on (`e12`), reads the page as text, and tells the helper what a picture of the
// page can't show: a `<select>`'s choices (Chromium draws them outside the page), the cursor, whether a field has the focus.
// Injected as text (`helper.mjs`), so it is one function that needs nothing from outside.

/** @param {(message: object) => void} tell */
export function pageScript(tell) {
	if (globalThis.__pb !== undefined) return;

	const INTERACTIVE =
		"a[href],button,input:not([type=hidden]),select,textarea,summary,[contenteditable=''],[contenteditable=true]," +
		"[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=menuitem],[role=option]," +
		"[role=combobox],[role=textbox],[role=searchbox],[role=slider],[role=treeitem],[onclick]";
	const SKIPPED = new Set(["script", "style", "noscript", "template", "head", "meta", "link", "svg", "canvas"]);
	const TEXT_MAX = 40_000;
	const NODES_MAX = 30_000;

	const numbers = new WeakMap();
	const elements = [];
	const refOf = (element) => {
		let number = numbers.get(element);
		if (number === undefined) {
			number = elements.push(new WeakRef(element));
			numbers.set(element, number);
		}
		return `e${number}`;
	};
	const find = (ref) => {
		const element = elements[Number(ref.slice(1)) - 1]?.deref();
		return element?.isConnected ? element : undefined;
	};

	const clean = (text, max = 160) => {
		const line = text.replace(/\s+/g, " ").trim();
		return line.length > max ? `${line.slice(0, max)}…` : line;
	};
	const quoted = (text, max) => JSON.stringify(clean(text, max));

	/** A label's own words, without those of the field inside it. */
	const wordsAround = (node, field) =>
		node === field
			? ""
			: node.contains(field)
				? [...node.childNodes].map((child) => wordsAround(child, field)).join(" ")
				: (node.textContent ?? "");

	const nameOf = (element) => {
		const labelled = (element.getAttribute("aria-labelledby") ?? "")
			.split(/\s+/)
			.map((id) => (id === "" ? "" : (element.getRootNode().getElementById?.(id)?.textContent ?? "")))
			.join(" ");
		const own =
			element.localName === "input" && ["submit", "button", "reset"].includes(element.type) ? element.value : "";
		const labels = element.labels?.length
			? [...element.labels].map((label) => wordsAround(label, element)).join(" ")
			: "";
		const field = ["input", "select", "textarea"].includes(element.localName);
		return (
			[
				element.getAttribute("aria-label") ?? "",
				labelled,
				labels,
				own,
				field ? "" : (element.innerText ?? ""),
				element.querySelector?.("img[alt]")?.alt ?? "",
				element.getAttribute("placeholder") ?? "",
				element.getAttribute("title") ?? "",
				element.getAttribute("name") ?? "",
			].find((text) => text.trim() !== "") ?? ""
		);
	};

	const kindOf = (element) => {
		const role = element.getAttribute("role");
		switch (element.localName) {
			case "a":
				return element.hasAttribute("href") ? (role ?? "link") : undefined;
			case "button":
			case "summary":
				return role ?? "button";
			case "select":
				return "select";
			case "textarea":
				return "textbox";
			case "input":
				if (element.type === "hidden") return undefined;
				if (["submit", "button", "reset", "image"].includes(element.type)) return "button";
				if (["checkbox", "radio", "file", "range", "color", "date", "time"].includes(element.type))
					return element.type;
				return element.type === "password" ? "password" : "textbox";
		}
		if (element.matches(INTERACTIVE)) return role ?? (element.isContentEditable ? "textbox" : "clickable");
		return undefined;
	};

	const stateOf = (element) => {
		const said = [];
		if (element.localName === "select") {
			const options = [...element.options].map((option) => clean(option.label, 60));
			said.push(`= ${quoted(element.selectedOptions[0]?.label ?? "")}`);
			said.push(`(options: ${options.slice(0, 30).join(" | ")}${options.length > 30 ? " | …" : ""})`);
		} else if (element.type === "checkbox" || element.type === "radio") {
			said.push(element.checked ? "(checked)" : "(not checked)");
		} else if (element.type === "password") {
			if (element.value !== "") said.push("(filled in)");
		} else if (["input", "textarea"].includes(element.localName) && element.type !== "submit") {
			if (element.value !== "") said.push(`= ${quoted(element.value, 300)}`);
		} else if (element.localName === "a") {
			const url = element.href;
			said.push(
				`→ ${url.startsWith(`${location.origin}/`) ? url.slice(location.origin.length, 200) : url.slice(0, 200)}`,
			);
		}
		const pressed = element.getAttribute("aria-pressed") ?? element.getAttribute("aria-checked");
		if (pressed !== null) said.push(pressed === "true" ? "(on)" : "(off)");
		if (element.getAttribute("aria-expanded") !== null)
			said.push(element.getAttribute("aria-expanded") === "true" ? "(expanded)" : "(collapsed)");
		if (element.getAttribute("aria-selected") === "true") said.push("(selected)");
		if (element.disabled || element.getAttribute("aria-disabled") === "true") said.push("(disabled)");
		if (element.getRootNode().activeElement === element) said.push("(focused)");
		return said.length === 0 ? "" : ` ${said.join(" ")}`;
	};

	/** The page as text, its interactive elements marked with the refs the other tools take. */
	const snapshot = (prefix) => {
		const lines = [];
		let line = "";
		let size = 0;
		let nodes = 0;
		let cut = false;
		const flush = () => {
			const text = line.replace(/\s+/g, " ").trim();
			line = "";
			if (text === "" || text === "-") return;
			lines.push(text);
			size += text.length + 1;
			if (size > TEXT_MAX) cut = true;
		};
		const children = (node) => {
			const inside = node.shadowRoot ?? node;
			const list =
				node.localName === "slot" && node.assignedNodes().length > 0 ? node.assignedNodes() : inside.childNodes;
			for (const child of list) visit(child);
		};
		const visit = (node) => {
			if (cut || ++nodes > NODES_MAX) {
				cut = true;
				return;
			}
			if (node.nodeType === Node.TEXT_NODE) {
				line += node.data;
				return;
			}
			if (node.nodeType !== Node.ELEMENT_NODE || SKIPPED.has(node.localName)) return;
			const style = getComputedStyle(node);
			if (
				style.display === "none" ||
				(style.display !== "contents" && !node.checkVisibility({ visibilityProperty: true }))
			)
				return;
			const tag = node.localName;
			let kind = kindOf(node);
			const parent = node.parentElement;
			// A plain element the page made clickable shows it only by its cursor.
			if (kind === undefined && style.cursor === "pointer" && parent !== null) {
				const around = getComputedStyle(parent).cursor;
				if (around !== "pointer" && tag !== "label" && node.closest(INTERACTIVE) === null) kind = "clickable";
			}
			const inline = style.display.startsWith("inline") || style.display === "contents";
			if (kind !== undefined) {
				if (!inline) flush();
				const mark = `[${prefix}${refOf(node)}] ${kind}`;
				if (node.querySelector(INTERACTIVE) === null || ["select", "textbox"].includes(kind)) {
					line += ` ${mark} ${quoted(nameOf(node))}${stateOf(node)} `;
					if (!inline) flush();
					return;
				}
				line += ` ${mark}${stateOf(node)}: `;
				children(node);
				if (!inline) flush();
				return;
			}
			if (tag === "img") {
				if (node.alt.trim() !== "") line += ` [image ${quoted(node.alt)}] `;
				return;
			}
			if (tag === "iframe") {
				flush();
				lines.push(`[frame ${quoted(node.title || node.name || "")} ${node.src.slice(0, 200)}]`);
				return;
			}
			if (tag === "br") return flush();
			if (tag === "td" || tag === "th") {
				children(node);
				line += " | ";
				return;
			}
			if (/^h[1-6]$/.test(tag)) {
				flush();
				line = `${"#".repeat(Number(tag[1]))} `;
				children(node);
				return flush();
			}
			if (tag === "li") {
				flush();
				line = "- ";
				children(node);
				return flush();
			}
			if (!inline) flush();
			children(node);
			if (!inline) flush();
		};
		if (document.body !== null) visit(document.body);
		flush();
		return { text: lines.join("\n"), cut, title: document.title, url: location.href };
	};

	const describe = (element) =>
		clean(`<${element.localName}${element.id ? ` id="${element.id}"` : ""}> ${element.innerText ?? ""}`, 80);

	const hitAt = (x, y) => {
		let hit = document.elementFromPoint(x, y);
		while (hit?.shadowRoot) {
			const inside = hit.shadowRoot.elementFromPoint(x, y);
			if (!inside || inside === hit) break;
			hit = inside;
		}
		return hit;
	};

	/** A short sample of visible words. Never read field values, even from a textarea inside the element. */
	const inspectText = (element) => {
		const fields = "input, textarea, select, [contenteditable], [role=textbox], [role=searchbox]";
		if (element.closest(fields) || element.isContentEditable) return "";
		const walker = document.createTreeWalker(element, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
			acceptNode(node) {
				if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
				if (SKIPPED.has(node.localName) || node.matches(fields)) return NodeFilter.FILTER_REJECT;
				const style = getComputedStyle(node);
				return style.display === "none" || style.visibility !== "visible"
					? NodeFilter.FILTER_REJECT
					: NodeFilter.FILTER_ACCEPT;
			},
		});
		let text = "";
		for (let i = 0; i < 500 && text.length < 512; i++) {
			const node = walker.nextNode();
			if (node === null) break;
			if (node.nodeType === Node.TEXT_NODE) text += node.data.slice(0, 512);
		}
		return clean(text, 300);
	};

	/** Read the hit element without a click, focus change, or user gesture. Rectangles are in CSS pixels. */
	const inspect = (x, y) => {
		const element = hitAt(x + (visualViewport?.offsetLeft ?? 0), y + (visualViewport?.offsetTop ?? 0));
		if (element === null) return null;
		const tag = element.localName.slice(0, 80);
		const id = element.getAttribute("id");
		let selector = CSS.escape(tag);
		if (id && id.length <= 100) selector += `#${CSS.escape(id)}`;
		else {
			for (const name of element.classList) {
				if (name.length > 80 || selector.length > 120) break;
				selector += `.${CSS.escape(name)}`;
			}
		}
		const { x: left, y: top, width, height } = element.getBoundingClientRect();
		const computed = getComputedStyle(element);
		const styles = {};
		for (const key of [
			"display",
			"position",
			"box-sizing",
			"margin",
			"padding",
			"border",
			"border-radius",
			"color",
			"background-color",
			"font-family",
			"font-size",
			"font-weight",
			"line-height",
			"opacity",
			"z-index",
		])
			styles[key] = computed.getPropertyValue(key).slice(0, 200);
		return { selector, tag, text: inspectText(element), rect: { x: left, y: top, width, height }, styles };
	};

	/** Where to click `ref`, in its frame's own pixels: scrolled into view, and nothing on top of it. */
	const place = (ref) => {
		const element = find(ref);
		if (element === undefined) return { error: "gone" };
		element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
		const box = [...element.getClientRects()].find((rect) => rect.width > 0 && rect.height > 0);
		if (box === undefined) return { error: "hidden" };
		const x = Math.min(Math.max(box.left + box.width / 2, 0), innerWidth - 1);
		const y = Math.min(Math.max(box.top + box.height / 2, 0), innerHeight - 1);
		const hit = hitAt(x, y);
		const over = (one) => {
			for (let at = one; at !== null && at !== undefined; at = at.parentNode ?? at.host)
				if (at === element) return true;
			return false;
		};
		const labelled = hit?.closest?.("label")?.control === element;
		if (hit === null) return { error: "hidden" };
		if (!over(hit) && !labelled && !hit.contains(element)) return { error: "covered", by: describe(hit) };
		return { x, y };
	};

	const changed = (element) => {
		element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
		element.dispatchEvent(new Event("change", { bubbles: true }));
	};

	/** Focuses `ref` for typing, its text selected when it is to be replaced; a picker's field takes `text` as its value. */
	const focus = (ref, text, replace) => {
		const element = find(ref);
		if (element === undefined) return { error: "gone" };
		if (element.localName === "select") return { error: "select" };
		const field = ["input", "textarea"].includes(element.localName);
		if (!field && !element.isContentEditable) return { error: "nofield" };
		if (element.disabled || element.readOnly) return { error: "readonly" };
		if (element.type === "file") return { error: "file" };
		element.scrollIntoView({ block: "center", behavior: "instant" });
		element.focus();
		if (["date", "time", "datetime-local", "month", "week", "color", "range"].includes(element.type)) {
			const prototype = Object.getPrototypeOf(element);
			Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, text);
			if (element.value !== text) return { error: "value" };
			changed(element);
			return { done: true };
		}
		if (replace && field) element.select();
		else if (replace) getSelection().selectAllChildren(element);
		else if (field && element.setSelectionRange && /^(text|search|url|tel|password|textarea)$/.test(element.type))
			element.setSelectionRange(element.value.length, element.value.length);
		return { done: false };
	};

	const pick = (element, index) => {
		element.selectedIndex = index;
		changed(element);
		return clean(element.selectedOptions[0]?.label ?? "");
	};
	const choose = (ref, wanted) => {
		const element = find(ref);
		if (element === undefined) return { error: "gone" };
		if (element.localName !== "select") return { error: "noselect" };
		const options = [...element.options];
		const index = options.findIndex((option) => option.value === wanted || clean(option.label) === clean(wanted));
		if (index < 0 || options[index].disabled)
			return { error: "nooption", options: options.map((o) => clean(o.label, 60)) };
		return { chosen: pick(element, index) };
	};

	/** The selected text, in a field or on the page; never a password. */
	const selection = () => {
		let active = document.activeElement;
		while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
		if (active?.type === "password") return "";
		if (["input", "textarea"].includes(active?.localName)) {
			const text = active.value.slice(active.selectionStart ?? 0, active.selectionEnd ?? 0);
			if (text !== "") return text;
		}
		return String(getSelection() ?? "");
	};

	/** Types `text` where the focus is, if it is in this frame; whether it was. */
	const insert = (text) => {
		let active = document.activeElement;
		while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
		if (!document.hasFocus() || active === null || active.localName === "iframe" || !editable(active)) return false;
		return document.execCommand("insertText", false, text);
	};

	let opened;
	const pickOpened = (index) => {
		const element = opened?.deref();
		opened = undefined;
		if (element?.isConnected && index >= 0 && index < element.options.length) pick(element, index);
	};

	const editable = (element) =>
		element !== null &&
		((element.localName === "input" &&
			!/^(button|submit|reset|checkbox|radio|file|image|range|color)$/.test(element.type)) ||
			element.localName === "textarea" ||
			element.isContentEditable === true);

	addEventListener(
		"mousedown",
		(event) => {
			const element = event.composedPath()[0];
			const select = element?.closest?.("select");
			if (!event.isTrusted || !select || select.disabled || select.multiple || select.size > 1 || event.button !== 0)
				return;
			event.preventDefault();
			select.focus();
			opened = new WeakRef(select);
			tell({
				kind: "select",
				chosen: select.selectedIndex,
				options: [...select.options].slice(0, 1000).map((option) => ({
					label: clean(option.label, 200),
					group: option.parentElement?.localName === "optgroup" ? clean(option.parentElement.label, 100) : "",
					disabled: option.disabled || option.parentElement?.disabled === true,
				})),
			});
		},
		{ capture: true },
	);
	let cursor = "";
	addEventListener(
		"mousemove",
		(event) => {
			const element = event.composedPath()[0];
			if (!(element instanceof Element)) return;
			let now = getComputedStyle(element).cursor;
			if (now === "auto") now = editable(element) ? "text" : element.closest("a[href]") ? "pointer" : "default";
			if (now.startsWith("url(")) now = now.split(",").at(-1).trim();
			if (now === cursor) return;
			cursor = now;
			tell({ kind: "cursor", cursor: now.slice(0, 40) });
		},
		{ capture: true, passive: true },
	);
	let focused = false;
	const tellFocus = () => {
		let active = document.activeElement;
		while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
		const now = document.hasFocus() && editable(active);
		if (now === focused) return;
		focused = now;
		tell({ kind: "focus", editable: now });
	};
	addEventListener("focusin", tellFocus, { capture: true });
	addEventListener("focusout", () => setTimeout(tellFocus), { capture: true });

	if (window === top) {
		let title;
		const tellTitle = () => {
			if (document.title === title) return;
			title = document.title;
			tell({ kind: "title", title: title.slice(0, 300) });
		};
		const follow = () => {
			tellTitle();
			new MutationObserver(tellTitle).observe(document.head ?? document, {
				subtree: true,
				childList: true,
				characterData: true,
			});
		};
		if (document.readyState === "loading") addEventListener("DOMContentLoaded", follow, { once: true });
		else follow();
	}

	globalThis.__pb = { snapshot, inspect, place, focus, choose, selection, insert, pickOpened };
}
