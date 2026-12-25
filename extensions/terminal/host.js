import { translator } from "./i18n.js";

const BUFFER = 256 * 1024;
const RESIZE = (cols, rows) => `\u001b]7777;${cols};${rows}\u0007`;
const CWD_MARK = /\u001b\]7777;cwd;([^\u0007]*)\u0007/;
const PID_MARK = /\u001b\]7777;pid;(\d+)\u0007/;
const quote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;

/** ANSI escapes and control characters out, carriage returns applied: the text as one would read it. */
export function plain(text) {
	return String(text)
		.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
		.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/\u001b[()][A-Z0-9]|\u001b[=>78]/g, "")
		.split("\n")
		.map((line) => {
			const parts = line.split("\r").filter((part, index, all) => part !== "" || index === all.length - 1);
			let out = "";
			for (const part of parts) out = part + out.slice(part.length);
			return out.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
		})
		.join("\n");
}

export async function activate(kalem) {
	const t = translator(kalem.language);
	const windows = kalem.platform === "win32";
	/** id → { pid, title, cwd, mode, shell, buffer, alive, code } */
	const terminals = new Map();
	let environment = null;
	let next = 0;

	const run = (command, args) =>
		new Promise((resolve) => {
			let out = "";
			kalem.process
				.spawn({ command, args }, (event) => {
					if (event.type === "output" && event.stream === "stdout") out += event.text;
					else if (event.type === "exit") resolve({ ok: event.code === 0, out });
					else if (event.type === "error") resolve({ ok: false, out });
				})
				.catch(() => resolve({ ok: false, out: "" }));
		});

	/** The home folder, the user's shell, and whether python3 or script can give it a real terminal. */
	async function detect() {
		if (environment) return environment;
		if (windows) {
			const home = (await run("cmd.exe", ["/d", "/c", "echo %USERPROFILE%"])).out.trim();
			environment = { home, shell: "powershell.exe", python: null, script: null };
			return environment;
		}
		const probe = await run("/bin/sh", ["-c", 'printf "%s\\n%s\\n" "$HOME" "${SHELL:-/bin/sh}"; command -v python3 || echo; command -v script || echo']);
		const [home, shell, python, script] = probe.out.split("\n");
		environment = { home: home || "/", shell: shell || "/bin/sh", python: python || null, script: script || null };
		return environment;
	}

	async function helperFile(home) {
		const dir = `${home.replace(/\/+$/, "")}/.kalem/terminal`;
		await kalem.fs.mkdir(dir);
		const file = `${dir}/pty_host.py`;
		const response = await fetch("/pty_host.py");
		await kalem.fs.writeText(file, await response.text());
		return file;
	}

	async function settings() {
		const [shell, mode, python] = await Promise.all(["shell", "mode", "python"].map((key) => kalem.settings.get(key)));
		return { shell: String(shell ?? "").trim(), mode: ["pty", "script", "pipe"].includes(mode) ? mode : "auto", python: String(python ?? "").trim() };
	}

	/** What runs: the shell inside python's pty, inside script, or with plain pipes. */
	async function launchPlan(cols, rows) {
		const env = await detect();
		const wanted = await settings();
		const shell = wanted.shell || env.shell;
		const python = wanted.python || env.python;
		const name = shell.split(/[\\/]/).at(-1);
		const login = /^(?:bash|zsh|fish|sh|ksh|dash)$/.test(name) ? ["-l"] : [];
		const mode = wanted.mode === "auto" ? (windows ? "pipe" : python ? "pty" : env.script ? "script" : "pipe") : wanted.mode;
		if (mode === "pty") {
			if (!python) throw new Error(t("python3 was not found: set it in the extension's settings, or choose another mode."));
			return { mode, name, command: python, args: ["-u", await helperFile(env.home), String(cols), String(rows), shell, ...login] };
		}
		if (mode === "script") {
			const inner = `stty cols ${cols} rows ${rows} 2>/dev/null; exec ${quote(shell)}${login.length ? " -l" : ""}`;
			if (kalem.platform === "darwin") return { mode, name, command: "script", args: ["-q", "/dev/null", "/bin/sh", "-c", inner] };
			return { mode, name, command: env.script ?? "script", args: ["-qfec", inner, "/dev/null"] };
		}
		if (windows || /powershell|pwsh/i.test(name)) return { mode: "pipe", name, command: shell, args: /powershell|pwsh/i.test(name) ? ["-NoLogo", "-NoExit", "-Command", "-"] : [] };
		return { mode: "pipe", name, command: shell, args: [] };
	}

	const post = (message) => kalem.ui.post(message);
	const view = (id, each) => ({ id, title: each.title, cwd: each.cwd, mode: each.mode, alive: each.alive, code: each.code ?? null });
	const pushList = () => post({ type: "list", terminals: [...terminals].map(([id, each]) => view(id, each)) });

	function append(id, text) {
		const each = terminals.get(id);
		if (!each) return;
		let data = text;
		if (each.mode === "pipe") {
			data = prompts(each, data);
			if (data === "") return;
		}
		each.buffer = (each.buffer + data).slice(-BUFFER);
		post({ type: "output", id, data });
		if (!each.ready) {
			clearTimeout(each.settle);
			each.settle = setTimeout(() => void ready(each), 300);
		}
	}

	/** Without a real terminal: the shell's marks become the prompt, and tell that its command has ended. */
	function prompts(each, data) {
		const text = data.replace(PID_MARK, (_, pid) => {
			each.shell = Number(pid);
			return "";
		});
		let out = "";
		for (const [index, part] of text.split(CWD_MARK).entries()) {
			if (index % 2 === 0) {
				if (part !== "") each.prompted = false;
				out += part;
				continue;
			}
			const cwd = part.trim() || each.cwd;
			if (!each.prompted || cwd !== each.cwd) out += `${each.prompted ? "\r\n" : ""}\u001b]7777;prompt;${cwd}\u0007`;
			each.cwd = cwd;
			each.prompted = true;
			each.busy = false;
		}
		if (!each.busy && each.ahead) {
			each.ahead = false;
			each.busy = true;
			void kalem.process.write(each.pid, `${promptCommand(each.name)}\n`).catch(() => {});
		}
		return out;
	}

	/** Ctrl+C without a real terminal: ends what the shell runs, not the shell. False when nothing runs. */
	async function interrupt(id) {
		const each = terminal(id);
		if (each.mode !== "pipe" || !each.alive || !each.busy) return false;
		const refused = () => append(id, `\u001b[2m${t("This runs inside the shell itself and cannot be stopped: close the terminal to end it.")}\u001b[0m\r\n`);
		if (each.shell === null) {
			refused();
			return true;
		}
		if (!windows) {
			await run("/bin/sh", ["-c", `kill -s INT -- -${each.shell}`]);
			return true;
		}
		const children = `$children = @(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${each.shell}' | Where-Object { $_.Name -ne 'conhost.exe' })`;
		const found = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `${children}; $children | ForEach-Object { taskkill /T /F /PID $_.ProcessId | Out-Null }; $children.Count`]);
		if (found.out.trim() === "0") refused();
		return true;
	}

	async function create({ cwd, cols = 100, rows = 30 } = {}) {
		const env = await detect();
		const folders = await kalem.workspace.folders().catch(() => []);
		const folder = cwd || folders[0] || env.home;
		const plan = await launchPlan(Math.max(20, cols), Math.max(5, rows));
		const id = `t${++next}`;
		const base = folder.split(/[\\/]/).filter(Boolean).at(-1) ?? folder;
		const each = { pid: null, title: `${plan.name} — ${base}`, cwd: folder, mode: plan.mode, name: plan.name, shell: null, busy: plan.mode === "pipe", ahead: false, prompted: false, buffer: "", alive: true, ready: plan.mode === "pipe", queued: "", settle: null };
		// A shell that writes nothing at first is ready after a while anyway.
		setTimeout(() => void ready(each), 2500);
		terminals.set(id, each);
		each.pid = await kalem.process.spawn(
			{
				command: plan.command,
				args: plan.args,
				cwd: folder,
				env: { TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "Kalem", ...(plan.mode === "pipe" ? { CLICOLOR_FORCE: "1", FORCE_COLOR: "1" } : {}) },
			},
			(event) => {
				if (event.type === "output") append(id, event.text);
				else if (event.type === "exit" || event.type === "error") {
					each.alive = false;
					each.code = event.type === "exit" ? event.code : null;
					const note = event.type === "error" ? event.message : t("The shell ended (exit {0}).", event.code ?? event.signal ?? "?");
					append(id, `\r\n\u001b[2m${note}\u001b[0m\r\n`);
					post({ type: "exit", id, code: each.code });
					pushList();
				}
			},
		);
		if (plan.mode === "pipe") {
			append(id, `\u001b[2m${t("No real terminal is available here (python3 or script): each line you type runs when you press Enter; programs that take over the screen (vi, top) do not work.")}\u001b[0m\r\n`);
			await kalem.process.write(each.pid, `${setUpCommands(plan.name).join("\n")}\n${promptCommand(plan.name)}\n`);
		}
		pushList();
		return { ...view(id, each), buffer: each.buffer };
	}

	const isCmd = (name) => /^cmd(?:\.exe)?$/i.test(name);
	const promptCommand = (name) =>
		isCmd(name) ? "" : /powershell|pwsh/i.test(name) ? 'Write-Host -NoNewline ("$([char]27)]7777;cwd;" + (Get-Location).Path + "$([char]7)")' : "printf '\\033]7777;cwd;%s\\007' \"$PWD\"";

	/** The shell's process, whose programs Ctrl+C ends; a POSIX shell outlives the signal they get. */
	const setUpCommands = (name) =>
		/powershell|pwsh/i.test(name)
			? ['Write-Host -NoNewline ("$([char]27)]7777;pid;$PID$([char]7)")']
			: isCmd(name)
				? []
				: // Under Windows a POSIX shell's $$ is a number of its own, not the process's.
					[windows ? `[ -r /proc/$$/winpid ] && printf '\\033]7777;pid;%s\\007' "$(cat /proc/$$/winpid)"` : `printf '\\033]7777;pid;%s\\007' ${name === "fish" ? "$fish_pid" : '"$$"'}`, "trap : INT"];

	/**
	 * A shell drops what is typed while it sets its terminal up: input waits until it has
	 * written its first output and gone quiet.
	 */
	async function ready(each) {
		if (each.ready) return;
		each.ready = true;
		const queued = each.queued;
		each.queued = "";
		if (queued && each.alive) await kalem.process.write(each.pid, queued);
	}

	function terminal(id) {
		const each = terminals.get(id);
		if (!each) throw new Error(t("This terminal is not there any more."));
		return each;
	}

	async function send(id, data) {
		const each = terminal(id);
		if (!each.alive) throw new Error(t("This terminal's shell has ended."));
		if (each.mode === "pipe") {
			const lines = data.replace(/\r\n?/g, "\n");
			// A running program may be what reads this: only its own line goes to it.
			if (each.busy) {
				each.ahead = true;
				await kalem.process.write(each.pid, lines);
				return;
			}
			const whole = lines.endsWith("\n");
			each.busy = whole;
			each.prompted = false;
			await kalem.process.write(each.pid, whole ? `${lines.slice(0, -1)}; ${promptCommand(each.name)}\n` : lines);
			return;
		}
		if (!each.ready) {
			each.queued += data;
			return;
		}
		await kalem.process.write(each.pid, data);
	}

	const ui = (name, handler) => kalem.ui.handle(name, handler);
	const fontSize = async () => Number((await kalem.settings.get("fontSize")) || 13);
	ui("list", async () => ({ terminals: [...terminals].map(([id, each]) => ({ ...view(id, each), buffer: each.buffer })), fontSize: await fontSize() }));
	ui("fontSize", async () => ({ fontSize: await fontSize() }));
	ui("folders", async () => {
		const env = await detect();
		const folders = await kalem.workspace.folders().catch(() => []);
		return [...new Set([...folders, env.home])];
	});
	ui("create", async (input) => create(input ?? {}));
	ui("input", async ({ id, data }) => send(id, data));
	ui("interrupt", async ({ id }) => interrupt(id));
	ui("resize", async ({ id, cols, rows }) => {
		const each = terminals.get(id);
		if (each?.alive && each.mode === "pty") await kalem.process.write(each.pid, RESIZE(cols, rows));
	});
	ui("title", async ({ id, title }) => {
		const each = terminals.get(id);
		if (each && title) {
			each.title = String(title).slice(0, 80);
			pushList();
		}
	});
	ui("close", async ({ id }) => {
		const each = terminals.get(id);
		terminals.delete(id);
		if (each?.alive) await kalem.process.kill(each.pid).catch(() => {});
		pushList();
	});
	ui("restart", async ({ id, cols, rows }) => {
		const each = terminal(id);
		terminals.delete(id);
		if (each.alive) await kalem.process.kill(each.pid).catch(() => {});
		return create({ cwd: each.cwd, cols, rows });
	});

	async function openNew(cwd) {
		await kalem.ui.showPane("terminals");
		post({ type: "new", cwd: cwd ?? null });
	}
	await kalem.commands.register("new", () => openNew());
	await kalem.commands.register("open", () => kalem.ui.showPane("terminals"));

	const which = (key) => {
		const all = [...terminals];
		if (all.length === 0) throw new Error("No terminal is open in Kalem's Terminal pane.");
		if (!key) return all.at(-1);
		const found = all.find(([id, each]) => id === key || each.title.toLowerCase().includes(String(key).toLowerCase()));
		if (!found) throw new Error(`No terminal is called ${key}: ${all.map(([id, each]) => `${id} (${each.title})`).join(", ")}.`);
		return found;
	};
	await kalem.assistant.registerTool(
		{
			name: "terminal_read",
			description: "Reads what the user's terminals in Kalem show: the last lines of a terminal's output (the latest terminal by default), to see an error, a stack trace or a command's result. Without a terminal, also lists the open terminals.",
			parameters: { type: "object", properties: { terminal: { type: "string", description: "Its id (t1) or part of its title" }, lines: { type: "number", description: "How many of the last lines (default 80, at most 1000)" } }, required: [] },
		},
		async (input) => {
			const [id, each] = which(input?.terminal);
			const lines = Math.min(1000, Number(input?.lines) || 80);
			const text = plain(each.buffer).replace(/\n{3,}/g, "\n\n").split("\n").slice(-lines).join("\n");
			const list = input?.terminal ? "" : `Open terminals: ${[...terminals].map(([key, other]) => `${key} (${other.title}${other.alive ? "" : ", ended"})`).join(", ")}\n\n`;
			return `${list}${id} (${each.title}, ${each.cwd}):\n${text}`;
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "terminal_send",
			description: "Types text into one of the user's terminals in Kalem (the latest by default), and presses Enter unless enter is false: to run a command where the user can see it and its output. The user is asked first. Read the result afterwards with terminal_read.",
			parameters: { type: "object", properties: { terminal: { type: "string" }, text: { type: "string" }, enter: { type: "boolean" } }, required: ["text"] },
			writes: true,
		},
		async (input) => {
			const [id, each] = which(input?.terminal);
			await send(id, `${input.text}${input.enter === false ? "" : each.mode === "pipe" ? "\n" : "\r"}`);
			return `Typed into ${id} (${each.title}).`;
		},
	);
}
