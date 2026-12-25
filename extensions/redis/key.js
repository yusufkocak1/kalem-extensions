import { button, bytes, confirmButton, copyText, el, held, icon, iconButton, mount, prettyJson } from "./dom.js";
import { layoutJson } from "./layout-json.js";
import { textOf } from "./redis.js";
import { ttlText, typeBadge } from "./pane.js";

/** A key's tab: its value by type, its time to live, and changes to both. */
export function startKey(kalem, t, app) {
	let target = null;
	let db = 0;
	let info = null;
	let readOnly = false;
	let error = "";
	let status = "";
	let loading = false;
	let selected = null;
	let pretty = true;
	let renaming = false;
	let items = [];
	let more = null;
	/** What is typed and not saved yet, by field: the page is drawn again under it. */
	let drafts = {};

	const select = (next) => {
		selected = next;
		drafts = {};
	};
	const keep = (name, input) => {
		input.value = drafts[name] ?? input.value;
		input.addEventListener("input", () => (drafts[name] = input.value));
		return input;
	};

	kalem.onEditorData(async (data) => {
		target = data;
		items = [];
		select(null);
		const state = await kalem.call("state");
		const connection = state.connections.find((each) => each.id === target.id);
		readOnly = connection?.readOnly === true;
		db = target.db ?? connection?.db ?? 0;
		await load();
	});
	kalem.onMessage((message) => {
		if (message.type === "state" && target) readOnly = message.connections.find((each) => each.id === target.id)?.readOnly === true;
	});

	let latest = 0;
	async function load(page) {
		const mine = ++latest;
		loading = true;
		error = "";
		render();
		try {
			const next = await kalem.call("key", { id: target.id, db, key: target.key, page });
			if (mine !== latest) return;
			info = next;
			items = page ? [...items, ...(next.items ?? [])] : (next.items ?? []);
			if (next.type === "hash" || next.type === "set") more = next.cursor !== "0" ? { cursor: next.cursor } : null;
			else if (next.type === "list" || next.type === "zset") more = items.length < next.length ? { offset: items.length } : null;
			else if (next.type === "stream") more = items.length < next.length && next.items.length > 0 ? { before: next.items.at(-1).id } : null;
			else more = null;
		} catch (failure) {
			if (mine !== latest) return;
			error = failure.message;
		}
		loading = false;
		render();
	}

	async function write(commands, message, saved = () => select(null)) {
		error = "";
		try {
			const replies = await kalem.call("write", { id: target.id, db, commands });
			if (commands[0][0] === "RENAMENX" && Number(replies[0]) === 0) throw new Error(t("There is already a key named {0}.", commands[0][2]));
			status = message ?? t("Saved");
			setTimeout(() => {
				status = "";
				render();
			}, 2500);
			saved();
			await load();
		} catch (failure) {
			error = failure.message;
			render();
		}
	}

	const key = () => target.key;

	function ttlControl() {
		const input = keep("ttl", el("input", { class: "k-input rd-ttl-input", type: "number", min: "1", placeholder: t("seconds"), "aria-label": t("Time to live in seconds") }));
		// The value being typed is not this change's: it stays.
		const saved = () => (typeof selected === "number" ? select(null) : delete drafts.ttl);
		return el("div", { class: "x-inline rd-ttl" }, [
			el("span", { class: "k-muted", text: info.ttl >= 0 ? t("Expires in {0}", ttlText(info.ttl)) : t("No expiry") }),
			readOnly
				? null
				: [
						input,
						button(t("Set TTL"), () => Number(input.value) > 0 && write([["EXPIRE", key(), String(Math.round(Number(input.value)))]], undefined, saved), "small"),
						info.ttl >= 0 ? button(t("Persist"), () => write([["PERSIST", key()]], undefined, saved), "small ghost") : null,
					],
		]);
	}

	function stringEditor(value, saveCommand) {
		const text = textOf(value);
		const unsafe = value !== null && typeof value === "object";
		const json = prettyJson(text);
		const area = el("textarea", { class: "k-textarea k-mono rd-value", spellcheck: "false", readonly: readOnly || unsafe, "aria-label": t("Value") });
		area.value = pretty && json !== null ? json : text;
		keep("text", area);
		return el("div", { class: "rd-string" }, [
			unsafe
				? el("div", { class: "k-notice warn x-notice" }, [
						icon("alert"),
						el("span", { text: value.clipped ? t("Only the first {0} of {1} are shown; it cannot be changed here.", bytes(text.length), bytes(value.length)) : t("The value is binary; it is shown escaped and cannot be changed here.") }),
					])
				: null,
			area,
			el("div", { class: "x-inline" }, [
				json !== null ? el("label", { class: "k-check x-check" }, [el("input", { type: "checkbox", checked: pretty, onchange: (event) => {
					pretty = event.target.checked;
					if (pretty && drafts.text !== undefined) drafts.text = prettyJson(drafts.text) ?? drafts.text;
					render();
				} }), el("span", { text: t("Format JSON") })]) : null,
				el("span", { class: "k-spacer" }),
				button(t("Copy"), () => copyText(area.value) && ((status = t("Copied")), render()), "small ghost", "copy"),
				readOnly || unsafe
					? null
					: button(t("Save"), () => {
							let next = area.value;
							if (json !== null && pretty) {
								try {
									next = layoutJson(next, "");
								} catch {
									// Saved as typed.
								}
							}
							return write([saveCommand(next)]);
						}, "primary small", "save"),
			]),
		]);
	}

	const columns = {
		hash: [t("Field"), t("Value")],
		list: [t("Index"), t("Value")],
		set: [t("Member")],
		zset: [t("Member"), t("Score")],
		stream: [t("ID"), t("Fields")],
	};
	const cells = {
		hash: (item) => [textOf(item.field), textOf(item.value)],
		list: (item) => [String(item.index), textOf(item.value)],
		set: (item) => [textOf(item.member)],
		zset: (item) => [textOf(item.member), String(item.score)],
		stream: (item) => [item.id, Object.entries(item.fields).map(([name, value]) => `${name}=${textOf(value)}`).join("  ")],
	};

	/** The form under the table: the selected item, or a new one. */
	function itemEditor() {
		const type = info.type;
		const item = selected === "new" ? null : items[selected];
		const inputs = {};
		const field = (name, label, value = "", area = false) => {
			const input = area
				? el("textarea", { class: "k-textarea k-mono rd-item-value", rows: 4, spellcheck: "false", "aria-label": label })
				: el("input", { class: "k-input k-mono", "aria-label": label, placeholder: label });
			input.value = value;
			inputs[name] = keep(name, input);
			return el("div", { class: "x-field" }, [el("label", { text: label }), input]);
		};
		const v = (name) => inputs[name].value;
		let parts;
		let save;
		let remove = null;
		if (type === "hash") {
			parts = [field("field", t("Field"), item ? textOf(item.field) : ""), field("value", t("Value"), item ? textOf(item.value) : "", true)];
			save = () => {
				const commands = [["HSET", key(), v("field"), v("value")]];
				if (item && textOf(item.field) !== v("field")) commands.unshift(["HDEL", key(), textOf(item.field)]);
				return write(commands);
			};
			if (item) remove = () => write([["HDEL", key(), textOf(item.field)]], t("Deleted"));
		} else if (type === "list") {
			parts = [field("value", t("Value"), item ? textOf(item.value) : "", true)];
			save = () => (item ? write([["LSET", key(), String(item.index), v("value")]]) : write([["RPUSH", key(), v("value")]]));
			if (item) {
				const marker = `__kalem_removed_${Date.now()}__`;
				remove = () => write([["LSET", key(), String(item.index), marker], ["LREM", key(), "1", marker]], t("Deleted"));
			}
		} else if (type === "set") {
			parts = [field("member", t("Member"), item ? textOf(item.member) : "", true)];
			save = () => write(item ? [["SREM", key(), textOf(item.member)], ["SADD", key(), v("member")]] : [["SADD", key(), v("member")]]);
			if (item) remove = () => write([["SREM", key(), textOf(item.member)]], t("Deleted"));
		} else if (type === "zset") {
			parts = [field("score", t("Score"), item ? String(item.score) : "0"), field("member", t("Member"), item ? textOf(item.member) : "", true)];
			save = () => {
				const commands = [["ZADD", key(), v("score") || "0", v("member")]];
				if (item && textOf(item.member) !== v("member")) commands.unshift(["ZREM", key(), textOf(item.member)]);
				return write(commands);
			};
			if (item) remove = () => write([["ZREM", key(), textOf(item.member)]], t("Deleted"));
		} else {
			parts = item
				? [el("pre", { class: "x-pre", text: JSON.stringify(Object.fromEntries(Object.entries(item.fields).map(([name, value]) => [name, textOf(value)])), null, 2) })]
				: [field("fields", t("Fields, one name=value per line"), "", true)];
			save = item
				? null
				: () => {
						const pairs = v("fields")
							.split(/\r?\n/)
							.map((line) => line.trim())
							.filter(Boolean)
							.flatMap((line) => {
								const at = line.indexOf("=");
								return at > 0 ? [line.slice(0, at).trim(), line.slice(at + 1)] : [line, ""];
							});
						if (pairs.length > 0) return write([["XADD", key(), "*", ...pairs]]);
					};
			if (item) remove = () => write([["XDEL", key(), item.id]], t("Deleted"));
		}
		return el("div", { class: "rd-item-editor" }, [
			el("div", { class: "x-section", text: item ? t("Selected") : t("Add") }),
			...parts,
			el("div", { class: "x-inline" }, [
				readOnly || !save ? null : button(item ? t("Save") : t("Add"), save, "primary small", item ? "save" : "plus"),
				item ? button(t("Copy"), () => copyText(cells[type](item).at(-1)) && ((status = t("Copied")), render()), "small ghost", "copy") : null,
				el("span", { class: "k-spacer" }),
				!readOnly && remove ? confirmButton("trash", t("Delete"), t("Delete?"), remove) : null,
				button(t("Close"), () => (select(null), render()), "small ghost"),
			]),
		]);
	}

	function collection() {
		const type = info.type;
		return el("div", { class: "rd-collection" }, [
			el("div", { class: "x-table-wrap" }, [
				el("table", { class: "x-table" }, [
					el("thead", {}, [el("tr", {}, columns[type].map((name) => el("th", { text: name })))]),
					el(
						"tbody",
						{},
						items.map((item, index) =>
							el(
								"tr",
								{ class: "clickable", "aria-selected": String(selected === index), onclick: () => selected !== index && (select(index), render()) },
								cells[type](item).map((text, column) => el("td", { class: `${column === 0 && type !== "set" ? "x-mono" : ""}`, title: text.length > 80 ? text.slice(0, 2000) : null, text })),
							),
						),
					),
				]),
			]),
			el("div", { class: "x-inline rd-collection-foot" }, [
				el("span", { class: "k-muted k-small", text: t("{0} of {1}", items.length, info.length) }),
				more ? button(t("Load more"), () => load(more), "small ghost") : null,
				el("span", { class: "k-spacer" }),
				readOnly ? null : button(t("Add"), () => (select("new"), render()), "small", "plus"),
			]),
			selected !== null ? itemEditor() : null,
		]);
	}

	function body() {
		if (info.type === "none") return el("div", { class: "k-empty" }, [el("strong", { text: t("This key does not exist (any more).") })]);
		if (info.type === "string") return stringEditor(info.value, (next) => (info.ttl >= 0 ? ["SET", key(), next, "KEEPTTL"] : ["SET", key(), next]));
		if (info.type === "ReJSON-RL") return stringEditor(info.value, (next) => ["JSON.SET", key(), "$", next]);
		if (columns[info.type]) return collection();
		return el("div", { class: "k-empty" }, [el("p", { text: t("Kalem cannot show a {0} yet; use the console.", info.type) })]);
	}

	function render() {
		if (held(render)) return;
		if (!target) return;
		const renameInput = keep("name", el("input", { class: "k-input k-mono", value: target.key, "aria-label": t("New name") }));
		mount(app,
			el("div", { class: "k-toolbar x-toolbar rd-key-toolbar" }, [
				info ? typeBadge(info.type) : null,
				renaming
					? el("div", { class: "x-inline x-grow" }, [
							renameInput,
							button(t("Rename"), async () => {
								const next = renameInput.value;
								if (next === "" || next === target.key) return;
								await write([["RENAMENX", target.key, next]], t("Renamed"));
								if (!error) {
									renaming = false;
									await kalem.call("renamed", { id: target.id, db, from: target.key, to: next });
								}
							}, "primary small"),
							button(t("Cancel"), () => ((renaming = false), delete drafts.name, render()), "ghost small"),
						])
					: el("span", { class: "x-title k-mono", text: target.key, title: target.key }),
				el("span", { class: "k-badge rd-key-db", text: `db${db}` }),
				el("span", { class: "k-spacer" }),
				status ? el("span", { class: "k-badge ok", role: "status", text: status }) : null,
				loading ? el("span", { class: "k-spinner" }) : null,
				iconButton("refresh", t("Refresh"), () => (select(null), load())),
				iconButton("copy", t("Copy the key's name"), () => copyText(target.key) && ((status = t("Copied")), render())),
				readOnly || renaming || !info || info.type === "none" ? null : iconButton("rename", t("Rename"), () => ((renaming = true), render())),
				readOnly || !info || info.type === "none" ? null : confirmButton("trash", t("Delete the key"), t("Delete?"), () => write([["UNLINK", target.key]], t("Deleted"))),
			]),
			error ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: error })]) : null,
			info
				? el("div", { class: "rd-meta" }, [
						ttlControl(),
						el("span", { class: "k-muted k-small", text: [info.length !== undefined ? t("Length {0}", info.length) : "", info.memory ? t("Memory {0}", bytes(info.memory)) : "", readOnly ? t("read-only") : ""].filter(Boolean).join(" · ") }),
					])
				: null,
			info ? el("div", { class: "rd-body" }, [body()]) : null,
		);
	}
}
