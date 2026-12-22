import { button, copyText, el, icon, mount } from "./dom.js";
import { requestAt } from "./requests.js";

/** A console like Kibana's Dev Tools: requests on the left, Ctrl+Enter sends the one at the cursor. */
export function startConsole(kalem, t, app) {
	let target = null;
	let saving = null;
	const area = el("textarea", {
		class: "k-textarea k-mono es-console-input",
		spellcheck: "false",
		"aria-label": t("Requests"),
		oninput: () => {
			clearTimeout(saving);
			saving = setTimeout(() => kalem.call("saveConsole", { id: target.id, text: area.value }), 600);
		},
		onkeydown: (event) => {
			if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
				event.preventDefault();
				void send();
			} else if (event.key === "Tab") {
				event.preventDefault();
				area.setRangeText("  ", area.selectionStart, area.selectionEnd, "end");
			}
		},
	});
	const output = el("pre", { class: "x-pre es-console-output", "aria-label": t("Response"), role: "region" });
	const status = el("span", { class: "k-small" });

	let latest = 0;
	async function send() {
		const line = area.value.slice(0, area.selectionStart).split("\n").length - 1;
		const lines = area.value.split("\n");
		const picked = requestAt(area.value, line);
		if (!picked) {
			status.textContent = t("Write a request, e.g. GET /_cat/indices?v");
			return;
		}
		const text = lines.slice(picked.start, picked.end + 1).join("\n");
		const mine = ++latest;
		status.replaceChildren(el("span", { class: "k-spinner" }));
		output.textContent = "";
		try {
			const result = await kalem.call("console", { id: target.id, text });
			if (mine !== latest) return;
			status.textContent = `${result.request} → ${result.status} · ${result.ms} ms`;
			status.className = `k-small ${result.status >= 400 ? "es-bad" : "es-good"}`;
			output.textContent = result.json === null ? (result.text ?? "") : JSON.stringify(result.json, null, 2);
		} catch (error) {
			if (mine !== latest) return;
			status.textContent = error.message;
			status.className = "k-small es-bad";
		}
	}

	kalem.onEditorData(async (data) => {
		target = data;
		area.value = await kalem.call("loadConsole", { id: data.id });
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar" }, [
				icon("terminal"),
				el("span", { class: "k-muted k-small es-console-hint", text: t("Ctrl+Enter sends the request at the cursor.") }),
				el("span", { class: "k-spacer" }),
				button(t("Send"), send, "primary small", "play"),
				button(t("Copy the response"), () => copyText(output.textContent), "small ghost", "copy"),
			]),
			el("div", { class: "es-console" }, [area, el("div", { class: "es-console-right" }, [el("div", { class: "es-console-status" }, [status]), output])]),
		);
		area.focus();
	});
}
