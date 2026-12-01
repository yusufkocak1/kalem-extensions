import { el, icon, iconButton, mount } from "./dom.js";

/** Commands on the server, one at a time: each runs in the folder the last one left. */
export function startTerminal(kalem, t, app) {
	let target = null;
	let info = null;
	let running = false;
	const history = [];
	let back = 0;
	const output = el("div", { class: "ssh-output", role: "log", "aria-live": "polite" });
	const prompt = el("span", { class: "ssh-prompt" });
	const input = el("input", {
		class: "ssh-input",
		spellcheck: "false",
		autocomplete: "off",
		"aria-label": t("Command"),
		placeholder: t("Type a command, e.g. tail -n 50 /var/log/syslog"),
		onkeydown: (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				void run(input.value);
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

	const promptText = () => `${info.prompt}:${info.cwd}$`;

	async function run(line) {
		const command = line.trim();
		if (command === "" || running) return;
		if (history.at(-1) !== command) history.push(command);
		back = 0;
		input.value = "";
		if (command === "clear") {
			output.replaceChildren();
			return;
		}
		const out = el("pre", { class: "ssh-stdout", text: "" });
		const entry = el("div", { class: "ssh-entry" }, [el("div", { class: "ssh-command" }, [el("span", { class: "ssh-prompt", text: promptText() }), el("span", { text: command })]), out]);
		output.append(entry);
		output.scrollTop = output.scrollHeight;
		running = true;
		input.disabled = true;
		const spinner = el("span", { class: "k-spinner" });
		entry.append(spinner);
		try {
			const result = await kalem.call("exec", { id: target.id, command });
			out.textContent = result.stdout.replace(/\n$/, "");
			if (out.textContent === "") out.remove();
			if (result.stderr.trim()) entry.append(el("pre", { class: "ssh-stderr", text: result.stderr.replace(/\n$/, "") }));
			if (result.timedOut) entry.append(el("div", { class: "ssh-exit error", text: t("Stopped waiting after 2 minutes.") }));
			else if (result.exit !== 0) entry.append(el("div", { class: "ssh-exit error", text: t("exit {0}", result.exit) }));
			info.cwd = result.cwd || info.cwd;
		} catch (error) {
			entry.append(el("pre", { class: "ssh-stderr", text: error.message }));
		}
		spinner.remove();
		running = false;
		input.disabled = false;
		prompt.textContent = promptText();
		output.scrollTop = output.scrollHeight;
		input.focus();
	}

	kalem.onEditorData(async (data) => {
		target = data;
		try {
			info = await kalem.call("terminalState", { id: data.id });
		} catch (error) {
			mount(app, el("div", { class: "k-notice error x-notice" }, [icon("alert"), el("span", { text: error.message })]));
			return;
		}
		prompt.textContent = promptText();
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar" }, [
				icon("terminal"),
				el("span", { class: "x-title", text: info.name }),
				el("span", { class: "k-muted k-small", text: t("Each command runs on its own; programs that wait for input (vi, top) do not work here.") }),
				el("span", { class: "k-spacer" }),
				iconButton("eraser", t("Clear"), () => output.replaceChildren()),
			]),
			output,
			el("div", { class: "ssh-input-line" }, [prompt, input]),
		);
		input.focus();
	});
}
