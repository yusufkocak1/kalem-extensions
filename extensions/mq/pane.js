import { button, confirmButton, el, held, icon, iconButton, mount } from "./dom.js";
import { connectionForm } from "./form.js";

export function startPane(kalem, t, app) {
	let state = { connections: [], sessions: {}, kinds: {} };
	let editing = null;
	const views = new Map();
	const asking = new Set();
	const view = (id) => {
		if (!views.has(id)) views.set(id, { filter: "" });
		return views.get(id);
	};

	kalem.onMessage((message) => {
		if (message.type === "state") {
			state = message;
			render();
		} else if (message.type === "changed" && views.get(message.id)?.expanded) {
			const connection = state.connections.find((each) => each.id === message.id);
			if (connection) void load(connection);
		}
	});

	async function load(connection) {
		const v = view(connection.id);
		v.loading = true;
		render();
		try {
			v.queues = await kalem.call("queues", { id: connection.id });
			v.error = "";
		} catch (error) {
			v.error = error.message;
		}
		v.loading = false;
		render();
	}

	async function toggle(connection, password) {
		const v = view(connection.id);
		if (v.expanded && password === undefined) {
			v.expanded = false;
			render();
			return;
		}
		if (!state.sessions[connection.id]) {
			if (!connection.hasSecret && !password && connection.user) {
				asking.add(connection.id);
				render();
				app.querySelector(`[data-connection="${connection.id}"] + .x-ask input`)?.focus();
				return;
			}
			v.loading = true;
			v.error = "";
			render();
			try {
				await kalem.call("connect", { id: connection.id, password });
				asking.delete(connection.id);
			} catch (error) {
				v.loading = false;
				v.error = error.message;
				if (/^401/.test(error.message)) asking.add(connection.id);
				render();
				return;
			}
		}
		v.expanded = true;
		await load(connection);
	}

	const fields = () => [
		{ key: "name", label: t("Connection name"), placeholder: "orders broker (prod)" },
		{
			key: "kind",
			label: t("Broker"),
			type: "select",
			options: Object.entries(state.kinds).map(([value, kind]) => ({ value, label: `${kind.name} — ${kind.note}` })),
		},
		{ key: "url", label: t("Address"), placeholder: (values) => `https://broker.example.com:${state.kinds[values.kind]?.port ?? 15672}`, mono: true },
		{ key: "broker", label: (values) => (values.kind === "ibmmq" ? t("Queue manager") : t("Broker name (empty: any)")), mono: true, show: (values) => values.kind !== "rabbitmq" },
		{ key: "user", label: t("User"), mono: true },
		{ key: "password", label: t("Password"), type: "password" },
		{ key: "savePassword", label: t("Save the password (kept with Kalem's data, not encrypted)"), type: "check" },
		{ key: "readOnly", label: t("Read-only: messages are only looked at, never sent, moved or deleted"), type: "check" },
	];

	function form() {
		const values = editing.id ? { ...state.connections.find((each) => each.id === editing.id) } : { kind: "rabbitmq", user: "guest" };
		return connectionForm({
			t,
			title: editing.id ? t("Edit connection") : t("New broker connection"),
			fields: fields(),
			values,
			onTest: async (input) => t("Connected: {0}", await kalem.call("test", input)),
			onSave: async (input) => {
				await kalem.call("save", { ...input, id: editing.id });
				views.delete(editing.id);
				editing = null;
				render();
			},
			onCancel: () => {
				editing = null;
				render();
			},
		});
	}

	function rows(connection) {
		const v = view(connection.id);
		const session = state.sessions[connection.id];
		const out = [
			el(
				"div",
				{
					class: "x-row mq-connection",
					role: "treeitem",
					tabindex: "0",
					"data-connection": connection.id,
					"data-connected": String(Boolean(session)),
					"aria-expanded": String(Boolean(v.expanded)),
					onclick: (event) => !event.target.closest(".x-actions") && toggle(connection),
					onkeydown: (event) => event.key === "Enter" && toggle(connection),
				},
				[
					el("span", { class: `x-twisty${v.expanded ? " open" : ""}` }, [icon("chevron")]),
					el("span", { class: "x-color", "data-on": String(Boolean(session)) }),
					el("span", { class: "x-name", text: connection.name }),
					connection.readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
					el("span", { class: "x-meta", text: session ? `${session.product} ${session.version}` : (state.kinds[connection.kind]?.name ?? "") }),
					el("span", { class: "x-actions" }, [
						session ? iconButton("refresh", t("Refresh"), () => load(connection)) : null,
						iconButton("external", t("Open the broker's console"), () => kalem.call("openBrowser", { id: connection.id })),
						iconButton("edit", t("Edit"), () => ((editing = { id: connection.id }), render())),
						confirmButton("trash", t("Remove"), t("Remove?"), () => kalem.call("removeConnection", { id: connection.id })),
					]),
				],
			),
		];
		if (asking.has(connection.id)) {
			const input = el("input", { class: "k-input", type: "password", placeholder: t("Password"), "aria-label": t("Password"), onkeydown: (event) => event.key === "Enter" && toggle(connection, input.value) });
			out.push(el("div", { class: "x-ask" }, [input, button(t("Connect"), () => toggle(connection, input.value), "primary small")]));
		}
		if (v.loading) out.push(el("div", { class: "x-progress" }, [el("span", { class: "k-spinner" }), el("span", { text: t("Loading…") })]));
		if (v.error) out.push(el("div", { class: "x-error-row", text: v.error }));
		if (!v.expanded || !v.queues) return out;
		out.push(
			el("div", { class: "mq-filter" }, [
				el("input", {
					class: "k-input",
					type: "search",
					placeholder: t("Filter queues"),
					"aria-label": t("Filter queues"),
					value: v.filter,
					oninput: (event) => {
						v.filter = event.target.value;
						render();
						const again = app.querySelector(`[data-for="${connection.id}"] .mq-filter input`);
						again?.focus();
						again?.setSelectionRange(again.value.length, again.value.length);
					},
				}),
			]),
		);
		const needle = v.filter.trim().toLowerCase();
		const vhosts = new Set(v.queues.map((each) => each.vhost ?? "/"));
		for (const queue of v.queues.filter((each) => each.name.toLowerCase().includes(needle))) {
			const open = () => kalem.call("openQueue", { id: connection.id, queue: queue.name, vhost: queue.vhost });
			out.push(
				el("div", { class: "x-row mq-queue", role: "treeitem", tabindex: "0", style: "--depth:1", "data-queue": queue.name, title: t("{0} messages, {1} consumers", queue.depth, queue.consumers), onclick: open, onkeydown: (event) => event.key === "Enter" && open() }, [
					el("span", { class: "x-twisty" }),
					icon("inbox"),
					el("span", { class: "x-name", text: vhosts.size > 1 && queue.vhost ? `${queue.vhost === "/" ? "" : `${queue.vhost}/`}${queue.name}` : queue.name }),
					el("span", { class: `mq-depth${queue.depth > 0 ? " full" : ""}`, text: String(queue.depth) }),
					queue.consumers === 0 ? el("span", { class: "x-meta", title: t("No consumers"), text: t("no consumer") }) : null,
				]),
			);
		}
		if (v.queues.length === 0) out.push(el("div", { class: "x-empty-small", style: "padding-left:42px", text: t("No queues") }));
		return out;
	}

	function render() {
		if (held(render)) return;
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar" }, [el("span", { class: "x-title", text: t("Message queues") }), el("span", { class: "k-spacer" }), iconButton("plus", t("New connection"), () => ((editing = {}), render()))]),
			el("div", { class: "x-scroll" }, [
				editing
					? (editing.form ??= form())
					: state.connections.length === 0
						? el("div", { class: "k-empty" }, [
								el("div", { class: "k-empty-icon" }, [icon("inbox")]),
								el("strong", { text: t("Connect to a message broker") }),
								el("p", { text: t("RabbitMQ, ActiveMQ Classic, ActiveMQ Artemis or IBM MQ, through their web APIs: see how many messages wait in each queue, look at them, send new ones, move a dead-letter queue back, purge.") }),
								button(t("New connection"), () => ((editing = {}), render()), "primary", "plus"),
							])
						: el("div", { class: "x-tree", role: "tree", "aria-label": t("Brokers") }, state.connections.map((connection) => el("div", { "data-for": connection.id }, rows(connection)))),
			]),
		);
	}

	kalem.call("state").then((first) => {
		state = first;
		render();
	});
	render();
}
