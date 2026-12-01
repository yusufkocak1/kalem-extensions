import { el, icon, iconButton } from "./dom.js";
import { formatReply } from "./redis.js";

/** A redis-cli in a tab: type a command, see its reply; ↑ and ↓ walk the history. */
export function startConsole(kalem, t, app) {
	let target = null;
	let name = "";
	const history = [];
	let back = 0;
	const output = el("div", { class: "rd-output", role: "log", "aria-live": "polite" });
	const prompt = el("span", { class: "rd-prompt" });
	const input = el("input", {
		class: "rd-input",
		spellcheck: "false",
		autocomplete: "off",
		"aria-label": t("Redis command"),
		placeholder: t("Type a command, e.g. GET user:1"),
		onkeydown: (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				void send(input.value);
			} else if (event.key === "ArrowUp" && history.length > 0) {
				event.preventDefault();
				back = Math.min(history.length, back + 1);
				input.value = history[history.length - back];
			} else if (event.key === "ArrowDown") {
				event.preventDefault();
				back = Math.max(0, back - 1);
				input.value = back === 0 ? "" : history[history.length - back];
			} else if (event.key === "l" && event.ctrlKey) {
				event.preventDefault();
				output.replaceChildren();
			}
		},
	});

	async function updatePrompt() {
		const state = await kalem.call("state");
		const connection = state.connections.find((each) => each.id === target.id);
		const session = state.sessions[target.id];
		name = connection?.name ?? "";
		prompt.textContent = `${connection ? `${connection.host}:${connection.port}` : "?"}${session && session.db ? `[${session.db}]` : ""}>`;
	}

	async function send(line) {
		const text = line.trim();
		if (text === "") return;
		if (history.at(-1) !== text) history.push(text);
		back = 0;
		input.value = "";
		const entry = el("div", { class: "rd-entry" }, [el("div", { class: "rd-command" }, [el("span", { class: "rd-prompt", text: prompt.textContent }), el("span", { text })])]);
		const reply = el("pre", { class: "rd-reply", text: "…" });
		entry.append(reply);
		output.append(entry);
		output.scrollTop = output.scrollHeight;
		if (/^clear$/i.test(text)) {
			output.replaceChildren();
			return;
		}
		const started = performance.now();
		try {
			const result = await kalem.call("console", { id: target.id, line: text });
			if (result === null) {
				entry.remove();
				return;
			}
			reply.textContent = result.error !== undefined ? `(error) ${result.error}` : formatReply(result.value);
			reply.classList.toggle("error", result.error !== undefined);
		} catch (error) {
			reply.textContent = `(error) ${error.message}`;
			reply.classList.add("error");
		}
		reply.title = `${Math.round(performance.now() - started)} ms`;
		await updatePrompt();
		output.scrollTop = output.scrollHeight;
		input.focus();
	}

	kalem.onEditorData(async (data) => {
		target = data;
		await updatePrompt();
		app.replaceChildren(
			el("div", { class: "k-toolbar x-toolbar" }, [
				icon("terminal"),
				el("span", { class: "x-title", text: name }),
				el("span", { class: "k-spacer" }),
				iconButton("eraser", t("Clear"), () => output.replaceChildren()),
			]),
			output,
			el("div", { class: "rd-input-line" }, [prompt, input]),
		);
		input.focus();
	});
}
