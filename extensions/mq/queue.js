import { askFirst } from "./confirm.js";
import { button, confirmButton, copyText, el, held, icon, iconButton, mount, prettyJson, when } from "./dom.js";

const NOTES = "mq-notes-read";
const readNotes = () => {
	try {
		return JSON.parse(localStorage.getItem(NOTES) ?? "[]");
	} catch {
		return [];
	}
};
const read = (note) => readNotes().includes(note);
const setRead = (note) => localStorage.setItem(NOTES, JSON.stringify([...readNotes(), note]));

/** A queue's tab: the messages waiting in it, sending one, and deleting, moving or purging them. */
export function startQueue(kalem, t, app) {
	let target = null;
	let readOnly = false;
	let info = null;
	let messages = [];
	let note = "";
	let canRemoveOne = false;
	let selected = null;
	let filter = "";
	let count = "50";
	let error = "";
	let status = "";
	let loading = false;
	let sending = false;
	let moving = false;
	let to = "";
	const draft = { body: "", headers: "" };

	kalem.onEditorData(async (data) => {
		target = data;
		readOnly = await kalem.call("readOnly", { id: data.id });
		await browse();
	});

	function flash(text) {
		status = text;
		render();
		setTimeout(() => {
			if (status === text) {
				status = "";
				render();
			}
		}, 2500);
	}

	const input = () => ({ id: target.id, queue: target.queue, vhost: target.vhost });

	async function browse() {
		loading = true;
		error = "";
		render();
		try {
			const result = await kalem.call("browse", { ...input(), count: Number(count) });
			messages = result.messages;
			note = result.note;
			canRemoveOne = result.canRemoveOne;
			info = result.queue;
			if (!messages.some((each) => each.id === selected)) selected = null;
		} catch (failure) {
			error = failure.message;
		}
		loading = false;
		render();
	}

	async function act(run, done) {
		error = "";
		try {
			const result = await run();
			flash(typeof done === "function" ? done(result) : done);
			await browse();
		} catch (failure) {
			error = failure.message;
			render();
		}
	}

	function sender() {
		const body = el("textarea", { class: "k-textarea k-mono x-textarea", rows: 8, "aria-label": t("Message"), placeholder: t("Message"), oninput: (event) => (draft.body = event.target.value) });
		body.value = draft.body;
		const headers = el("textarea", { class: "k-textarea k-mono x-textarea", rows: 2, "aria-label": t("Headers, one name=value per line"), placeholder: t("Headers, one name=value per line"), oninput: (event) => (draft.headers = event.target.value) });
		headers.value = draft.headers;
		const send = () =>
			act(async () => {
				const parsed = {};
				for (const line of draft.headers.split(/\r?\n/)) {
					const at = line.indexOf("=");
					if (at > 0) parsed[line.slice(0, at).trim()] = line.slice(at + 1).trim();
				}
				await kalem.call("send", { ...input(), body: draft.body, headers: parsed });
				draft.body = "";
			}, t("Sent"));
		return el("div", { class: "x-side mq-side" }, [
			el("div", { class: "x-side-head" }, [el("span", { text: t("Send a message") }), iconButton("close", t("Close"), () => ((sending = false), render()))]),
			body,
			headers,
			el("div", { class: "x-inline" }, [
				button(t("Send"), send, "primary small", "send"),
				prettyJson(draft.body) ? button(t("Format JSON"), () => ((draft.body = prettyJson(draft.body)), render()), "small ghost") : null,
			]),
		]);
	}

	function mover() {
		const field = el("input", { class: "k-input k-mono", "aria-label": t("Move to the queue"), placeholder: t("Move to the queue"), value: to, oninput: (event) => (to = event.target.value.trim()) });
		const move = (ids) =>
			act(async () => {
				if (!to) throw new Error(t("Name the queue to move them to."));
				const moved = await kalem.call("move", { ...input(), target: to, ids });
				moving = false;
				return moved;
			}, (moved) => t("Moved {0} messages to {1}", moved ?? "", to));
		return el("div", { class: "mq-sender x-inline" }, [
			field,
			askFirst(button(t("Move all"), null, "small", "move"), t("Move every message?"), () => move(null)),
			selected && canRemoveOne ? button(t("Move the selected one"), () => move([selected]), "small", "move") : null,
			el("span", { class: "k-spacer" }),
			button(t("Close"), () => ((moving = false), render()), "small ghost"),
		]);
	}

	function detail(message) {
		const json = prettyJson(message.body);
		return el("div", { class: "mq-detail" }, [
			el("div", { class: "x-inline" }, [
				el("strong", { class: "x-mono", text: message.id }),
				message.timestamp ? el("span", { class: "k-muted k-small", text: when(message.timestamp, kalem.language) }) : null,
				el("span", { class: "k-spacer" }),
				button(t("Copy"), () => copyText(message.body) && flash(t("Copied")), "small ghost", "copy"),
				!readOnly && canRemoveOne ? confirmButton("trash", t("Delete the message"), t("Delete?"), () => act(() => kalem.call("removeMessage", { ...input(), message: message.id }), t("Deleted"))) : null,
				iconButton("close", t("Close"), () => ((selected = null), render())),
			]),
			el(
				"div",
				{ class: "fb-kv" },
				Object.entries(message.headers ?? {})
					.filter(([, value]) => value !== null && value !== undefined && value !== "")
					.flatMap(([name, value]) => [el("span", { class: "k-muted", text: name }), el("span", { class: "x-mono", text: typeof value === "object" ? JSON.stringify(value) : String(value) })]),
			),
			el("pre", { class: "x-pre mq-body", text: json ?? message.body }),
		]);
	}

	function render() {
		if (held(render)) return;
		if (!target) return;
		const needle = filter.trim().toLocaleLowerCase(kalem.language);
		const shown = needle === "" ? messages : messages.filter((each) => `${each.body}\n${JSON.stringify(each.headers)}`.toLocaleLowerCase(kalem.language).includes(needle));
		const message = messages.find((each) => each.id === selected);
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar mq-toolbar" }, [
				icon("inbox"),
				el("span", { class: "x-title", text: target.queue }),
				info ? el("span", { class: "k-muted k-small", text: t("{0} messages, {1} consumers", info.depth, info.consumers) }) : null,
				readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
				el("span", { class: "k-spacer" }),
				status ? el("span", { class: "k-badge ok", role: "status", text: status }) : null,
				loading ? el("span", { class: "k-spinner" }) : null,
				readOnly ? null : button(t("Send a message"), () => ((sending = !sending), (moving = false), render()), "small", "send", { "aria-pressed": String(sending) }),
				readOnly ? null : button(t("Move…"), () => ((moving = !moving), (sending = false), render()), "small", "move", { "aria-pressed": String(moving) }),
				readOnly ? null : confirmButton("eraser", t("Purge the queue"), t("Delete every message?"), () => act(() => kalem.call("purge", input()), t("Purged")), { small: false }),
			]),
			moving ? mover() : null,
			error ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: error }), iconButton("close", t("Close"), () => ((error = ""), render()))]) : null,
			note && !read(note) ? el("div", { class: "k-notice warn x-notice mq-note" }, [icon("alert"), el("span", { text: t(note) }), iconButton("close", t("Do not show again"), () => (setRead(note), render()))]) : null,
			el("div", { class: "x-split" }, [el("div", { class: "x-split-main" }, [
			el("div", { class: "mq-controls" }, [
				el("input", {
					class: "k-input mq-search",
					type: "search",
					placeholder: t("Filter by body or header"),
					"aria-label": t("Filter by body or header"),
					value: filter,
					oninput: (event) => {
						filter = event.target.value;
						render();
						const again = app.querySelector(".mq-search");
						again?.focus();
						again?.setSelectionRange(again.value.length, again.value.length);
					},
				}),
				el("select", { class: "k-select", "aria-label": t("How many"), onchange: (event) => ((count = event.target.value), browse()) }, ["20", "50", "200", "500"].map((value) => el("option", { value, text: t("First {0}", value), selected: count === value }))),
				button(t("Refresh"), browse, "small", "refresh"),
			]),
			el("div", { class: "x-table-wrap" }, [
				el("table", { class: "x-table" }, [
					el("thead", {}, [el("tr", {}, [t("ID"), t("Time"), t("Message")].map((name) => el("th", { text: name })))]),
					el(
						"tbody",
						{},
						shown.map((each) =>
							el("tr", { class: "clickable mq-message", "aria-selected": String(selected === each.id), onclick: () => ((selected = selected === each.id ? null : each.id), render()) }, [
								el("td", { class: "x-mono", text: each.id }),
								el("td", { class: "k-muted", text: each.timestamp ? when(each.timestamp, kalem.language) : "" }),
								el("td", { class: "x-mono", text: each.body.slice(0, 300) }),
							]),
						),
					),
				]),
				!loading && shown.length === 0 ? el("div", { class: "x-empty-small", text: messages.length === 0 ? t("The queue is empty.") : t("No message matches the filter.") }) : null,
			]),
			message ? detail(message) : null,
			]), sending ? sender() : null]),
		);
	}
}
