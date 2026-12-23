import { button, confirmButton, el, held, icon, iconButton, mount } from "./dom.js";
import { connectionForm } from "./form.js";

export function startPane(kalem, t, app) {
	let state = { connections: [], sessions: {} };
	let editing = null;
	let notice = "";
	let progress = "";
	const asking = new Set();
	/** The connection whose further actions are shown under it, where the row has no room for them. */
	let more = null;
	const busy = new Set();
	const errors = new Map();

	kalem.onMessage((message) => {
		if (message.type === "state") {
			state = message;
			progress = "";
			render();
		} else if (message.type === "progress") {
			progress = message.text;
			render();
		}
	});

	async function open(connection, secrets) {
		if (!state.sessions[connection.id] && !connection.hasSecret && !secrets) {
			asking.add(connection.id);
			render();
			app.querySelector(`[data-connection="${connection.id}"] + .x-ask input`)?.focus();
			return;
		}
		busy.add(connection.id);
		errors.delete(connection.id);
		render();
		try {
			if (state.sessions[connection.id]) await kalem.call("openFiles", { id: connection.id });
			else await kalem.call("connect", { id: connection.id, ...secrets });
			asking.delete(connection.id);
		} catch (error) {
			errors.set(connection.id, error.message);
			if (/Authentication failed/.test(error.message) && connection.auth === "password") asking.add(connection.id);
		}
		busy.delete(connection.id);
		render();
	}

	const fields = (isNew) => [
		{ key: "name", label: t("Connection name"), placeholder: "app-server-1" },
		{ key: "host", label: t("Host"), placeholder: "10.0.0.12", mono: true },
		{ key: "port", label: t("Port"), type: "number", wide: false },
		{ key: "user", label: t("User"), mono: true },
		{
			key: "auth",
			label: t("Sign in with"),
			type: "select",
			options: [
				{ value: "password", label: t("Password") },
				{ value: "key", label: t("A private key (OpenSSH, PEM, PuTTY)") },
			],
		},
		{ key: "password", label: t("Password"), type: "password", show: (values) => values.auth !== "key" },
		{ key: "keyFile", label: t("Private key file (empty: ~/.ssh/id_ed25519, id_ecdsa, id_rsa)"), placeholder: "~/.ssh/id_ed25519", mono: true, show: (values) => values.auth === "key" },
		{ key: "passphrase", label: t("Passphrase of the key (if it has one)"), type: "password", show: (values) => values.auth === "key" },
		{ key: "savePassword", label: t("Save the password"), type: "check" },
		{ key: "startPath", label: t("Folder to open (empty: the home folder)"), placeholder: "/var/log", mono: true },
		{ key: "readOnly", label: t("Read-only: no uploads, changes or deletes, and the assistant may not run commands"), type: "check" },
		isNew ? null : { key: "fingerprint", label: t("Host key (saved the first time; clear it if the server was reinstalled)"), mono: true },
	].filter(Boolean);

	function form() {
		const isNew = !editing.id;
		const values = isNew ? { port: 22, auth: "password" } : { ...state.connections.find((each) => each.id === editing.id) };
		return connectionForm({
			t,
			title: isNew ? t("New SSH connection") : t("Edit connection"),
			fields: fields(isNew),
			values,
			onTest: async (input) => {
				const info = await kalem.call("test", input);
				return t("Connected: {0}, host key {1}", info.server, info.fingerprint);
			},
			onSave: async (input) => {
				const id = await kalem.call("save", { ...input, id: editing.id });
				editing = null;
				render();
				return id;
			},
			onConnect: (id) => {
				void open(state.connections.find((each) => each.id === id));
			},
			onCancel: () => {
				editing = null;
				render();
			},
		});
	}

	function rows(connection) {
		const session = state.sessions[connection.id];
		const out = [
			el(
				"div",
				{
					class: "x-row clickable ssh-connection",
					tabindex: "0",
					role: "treeitem",
					"data-connection": connection.id,
					"data-connected": String(Boolean(session)),
					title: `${connection.user}@${connection.host}:${connection.port}`,
					onclick: (event) => !event.target.closest(".x-actions") && open(connection),
					onkeydown: (event) => event.key === "Enter" && open(connection),
				},
				[
					el("span", { class: "x-color", "data-on": String(Boolean(session)) }),
					icon("server"),
					el("span", { class: "x-name", text: connection.name }),
					connection.readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
					el("span", { class: "x-meta", text: `${connection.user}@${connection.host}` }),
					el("span", { class: "x-actions" }, [
						iconButton("folder", t("Files"), () => open(connection)),
						iconButton("terminal", t("Terminal"), async () => {
							try {
								await kalem.call("openTerminal", { id: connection.id });
							} catch (error) {
								errors.set(connection.id, error.message);
								render();
							}
						}),
						el("span", { class: "ssh-wide" }, [
							session ? iconButton("unplug", t("Disconnect"), () => kalem.call("disconnect", { id: connection.id })) : null,
							iconButton("edit", t("Edit"), () => ((editing = { id: connection.id }), render())),
							confirmButton("trash", t("Remove"), t("Remove?"), () => kalem.call("removeConnection", { id: connection.id })),
						]),
						iconButton("more", t("More"), () => ((more = more === connection.id ? null : connection.id), render()), { class: "k-button small ghost icon ssh-more", "aria-expanded": String(more === connection.id) }),
					]),
				],
			),
		];
		if (more === connection.id)
			out.push(
				el("div", { class: "ssh-menu" }, [
					session ? button(t("Disconnect"), () => ((more = null), kalem.call("disconnect", { id: connection.id })), "small ghost", "unplug") : null,
					button(t("Edit"), () => ((more = null), (editing = { id: connection.id }), render()), "small ghost", "edit"),
					confirmButton("trash", t("Remove"), t("Remove?"), () => ((more = null), kalem.call("removeConnection", { id: connection.id }))),
				]),
			);
		if (asking.has(connection.id)) {
			const input = el("input", { class: "k-input", type: "password", placeholder: t("Password"), "aria-label": t("Password"), onkeydown: (event) => event.key === "Enter" && open(connection, { password: input.value }) });
			out.push(el("div", { class: "x-ask" }, [input, button(t("Connect"), () => open(connection, { password: input.value }), "primary small")]));
		}
		if (busy.has(connection.id)) out.push(el("div", { class: "x-progress" }, [el("span", { class: "k-spinner" }), el("span", { text: progress || t("Connecting…") })]));
		if (errors.has(connection.id)) out.push(el("div", { class: "x-error-row", text: errors.get(connection.id) }));
		return out;
	}

	function render() {
		if (held(render)) return;
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar" }, [button(t("New connection"), () => ((editing = {}), render()), "small ghost", "plus")]),
			notice ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: notice }), iconButton("close", t("Close"), () => ((notice = ""), render()))]) : null,
			el("div", { class: "x-scroll" }, [
				editing
					? (editing.form ??= form())
					: state.connections.length === 0
						? el("div", { class: "k-empty" }, [
								el("div", { class: "k-empty-icon" }, [icon("server")]),
								el("strong", { text: t("Connect to a server over SSH") }),
								el("p", { text: t("Browse its files like a file manager, open and save text files in tabs, upload and download, and run commands.") }),
								button(t("New connection"), () => ((editing = {}), render()), "primary", "plus"),
							])
						: el("div", { class: "x-tree", role: "tree", "aria-label": t("SSH connections") }, state.connections.flatMap(rows)),
			]),
		);
	}

	kalem.call("state").then((first) => {
		state = first;
		render();
	});
	render();
}
