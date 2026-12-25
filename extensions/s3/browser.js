import { button, bytes, confirmButton, copyText, el, held, icon, iconButton, mount, when } from "./dom.js";

const MAX_DROP = 50 * 1024 * 1024;

/**
 * A file manager in a tab: a folder's entries, opened with a double click; selections are
 * downloaded, deleted, renamed or copied; files are uploaded by picking them or dropping them.
 * The host code answers `ls`, `download`, `upload`, `uploadData`, `taken`, `mkdir`, `remove`,
 * `rename`, `openFile`, `info` and, where `caps` says so, `link`. `upload` and `download` answer
 * `{ exists, token }` when something of a name is there already, and go on with `replace: token`.
 */
export function startBrowser(kalem, t, app) {
	let target = null;
	let caps = {};
	let path = "";
	let entries = [];
	let next = "";
	let loading = false;
	let error = "";
	let status = "";
	let filter = "";
	let sort = { by: "name", up: true };
	const selected = new Set();
	let anchor = null;
	let renaming = null;
	let creating = false;
	let details = null;
	let readOnly = false;
	let dragging = false;
	/** `{ text, run }`: files that would replace others wait for an answer. */
	let question = null;
	let latest = 0;

	const call = (name, input = {}) => kalem.call(name, { id: target.id, root: target.root, ...input });

	kalem.onEditorData(async (data) => {
		const first = target === null || target.id !== data.id || target.root !== data.root;
		target = data;
		if (first) {
			const info = await kalem.call("caps", { id: data.id, root: data.root });
			caps = info.caps ?? {};
			readOnly = info.readOnly === true;
		}
		await go(data.path ?? "");
	});

	function flash(text) {
		status = text;
		render();
		setTimeout(() => {
			if (status === text) {
				status = "";
				render();
			}
		}, 3000);
	}

	async function go(to, { more = false, keepError = false } = {}) {
		const mine = ++latest;
		loading = true;
		if (!keepError) error = "";
		if (!more) {
			if (to !== path) question = null;
			path = to;
			selected.clear();
			details = null;
			renaming = null;
		}
		render();
		try {
			const result = await call("ls", { path: to, token: more ? next : "" });
			if (mine !== latest) return;
			entries = more ? [...entries, ...result.entries] : result.entries;
			if (result.path !== undefined && !more) path = result.path;
			next = result.next ?? "";
		} catch (failure) {
			if (mine !== latest) return;
			error = failure.message;
			if (!more) entries = [];
		}
		loading = false;
		render();
	}

	/** The folder read again after an action, whose error stays in view. */
	const refresh = () => go(path, { keepError: true });

	async function act(run, done) {
		if (error) {
			error = "";
			render();
		}
		try {
			const result = await run();
			if (done) flash(typeof done === "function" ? done(result) : done);
			return result;
		} catch (failure) {
			error = failure.message;
			render();
			return undefined;
		}
	}

	const replaceText = ({ exists, folder, into }) =>
		into
			? exists.length === 1 ? t("{0} is already in {1}. Replace it?", exists[0], into) : t("{0} of these are already in {1}. Replace them?", exists.length, into)
			: folder ? t("The folder {0} is already here. Replace the files of the same names in it?", exists[0])
			: exists.length === 1 ? t("{0} is already here. Replace it?", exists[0]) : t("{0} of these are already here. Replace them?", exists.length);

	/** An upload or a download; what is there already is replaced only after a yes. */
	async function transfer(name, input, done) {
		question = null;
		const result = await act(() => call(name, input), (result) => (result && !result.exists ? done(result) : ""));
		if (result?.exists) {
			question = { text: replaceText(result), run: () => transfer(name, { ...input, replace: result.token }, done) };
			render();
		} else if (name === "upload") await refresh();
	}

	const shown = () => {
		const needle = filter.trim().toLocaleLowerCase(kalem.language);
		const list = needle === "" ? entries : entries.filter((entry) => entry.name.toLocaleLowerCase(kalem.language).includes(needle));
		const factor = sort.up ? 1 : -1;
		return [...list].sort((a, b) => {
			if (a.dir !== b.dir) return a.dir ? -1 : 1;
			if (sort.by === "size") return factor * ((a.size ?? 0) - (b.size ?? 0));
			if (sort.by === "modified") return factor * String(a.modified ?? "").localeCompare(String(b.modified ?? ""));
			return factor * a.name.localeCompare(b.name, kalem.language, { numeric: true });
		});
	};

	function choose(entry, event, list) {
		if (event.shiftKey && anchor !== null) {
			const from = list.findIndex((each) => each.path === anchor);
			const to = list.findIndex((each) => each.path === entry.path);
			if (from !== -1 && to !== -1) {
				if (!event.ctrlKey && !event.metaKey) selected.clear();
				for (let i = Math.min(from, to); i <= Math.max(from, to); i++) selected.add(list[i].path);
			}
		} else if (event.ctrlKey || event.metaKey) {
			if (selected.has(entry.path)) selected.delete(entry.path);
			else selected.add(entry.path);
			anchor = entry.path;
		} else {
			selected.clear();
			selected.add(entry.path);
			anchor = entry.path;
		}
		details = null;
		render();
	}

	function open(entry) {
		if (entry.dir) void go(entry.path);
		else void act(() => call("openFile", { path: entry.path, name: entry.name, size: entry.size }));
	}

	const chosen = () => entries.filter((entry) => selected.has(entry.path));

	async function drop(event) {
		event.preventDefault();
		dragging = false;
		const files = [...(event.dataTransfer?.files ?? [])];
		if (files.length === 0 || readOnly) return render();
		const folder = path;
		question = null;
		render();
		const exists = await act(() => call("taken", { path: folder, names: files.map((file) => file.name) }));
		if (exists === undefined) return;
		if (exists.length === 0) return send(files, folder);
		question = { text: replaceText({ exists }), run: () => ((question = null), send(files, folder)) };
		render();
	}

	async function send(files, folder) {
		const failed = [];
		for (const file of files) {
			if (file.size > MAX_DROP) {
				failed.push(t("{0} is larger than {1}: use Upload files… for it.", file.name, bytes(MAX_DROP)));
				continue;
			}
			flash(t("Uploading {0}…", file.name));
			const data = await new Promise((resolve, reject) => {
				const reader = new FileReader();
				reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
				reader.onerror = () => reject(reader.error);
				reader.readAsDataURL(file);
			});
			await act(() => call("uploadData", { path: folder, name: file.name, data, contentType: file.type }), t("Uploaded {0}", file.name));
			if (error) failed.push(error);
		}
		error = failed.join("\n");
		await refresh();
	}

	function breadcrumbs() {
		const parts = path.split("/").filter(Boolean);
		const items = [
			el("button", { class: "fb-crumb", type: "button", onclick: () => go(target.base ?? ""), text: target.rootLabel ?? "/" }),
		];
		let built = "";
		for (const part of parts) {
			built = target.crumbs === "slash" ? `${built}/${part}` : `${built}${part}/`;
			const to = built;
			const after = items.length > 1 || target.rootLabel !== "/";
			items.push(after ? el("span", { class: "fb-sep", text: "/" }) : null, el("button", { class: "fb-crumb", type: "button", onclick: () => go(to), text: part }));
		}
		const editable = el("input", {
			class: "k-input k-mono fb-path",
			"aria-label": t("Path"),
			value: target.crumbs === "slash" ? path || "/" : path,
			onkeydown: (event) => {
				if (event.key === "Enter") go(event.target.value.trim());
			},
		});
		return el("div", { class: "fb-crumbs" }, [el("div", { class: "fb-crumb-list" }, items.filter(Boolean)), editable]);
	}

	function parentOf(current) {
		if (target.crumbs === "slash") {
			const trimmed = current.replace(/\/+$/, "");
			const at = trimmed.lastIndexOf("/");
			return at <= 0 ? "/" : trimmed.slice(0, at);
		}
		const trimmed = current.replace(/\/$/, "");
		const at = trimmed.lastIndexOf("/");
		return at === -1 ? "" : trimmed.slice(0, at + 1);
	}

	const named = (props, children) => el("td", { class: "fb-name", ...props }, [el("div", { class: "fb-label" }, children)]);

	function row(entry, list) {
		const isRenaming = renaming === entry.path;
		const nameCell = isRenaming
			? named({}, [
					icon(entry.dir ? "folder" : "file"),
					el("input", {
						class: "k-input k-mono fb-rename",
						value: entry.name,
						"aria-label": t("New name"),
						onclick: (event) => event.stopPropagation(),
						onkeydown: async (event) => {
							if (event.key === "Escape") {
								renaming = null;
								render();
							} else if (event.key === "Enter") {
								const name = event.target.value.trim();
								renaming = null;
								if (name && name !== entry.name) await act(() => call("rename", { from: entry.path, name, dir: entry.dir }), t("Renamed"));
								await refresh();
							}
						},
					}),
				])
			: named({ title: entry.path }, [icon(entry.dir ? "folder" : entry.link ? "link" : "file"), el("span", { text: entry.name })]);
		return el(
			"tr",
			{
				class: "clickable fb-entry",
				"data-name": entry.name,
				"aria-selected": String(selected.has(entry.path)),
				onclick: (event) => choose(entry, event, list),
				ondblclick: () => open(entry),
			},
			[
				nameCell,
				el("td", { class: "num", text: entry.dir ? "" : bytes(entry.size) }),
				el("td", { class: "fb-date", text: entry.modified ? when(entry.modified, kalem.language) : "" }),
				caps.mode ? el("td", { class: "x-mono fb-mode", text: entry.mode ?? "" }) : null,
			],
		);
	}

	function header(label, by) {
		const on = sort.by === by;
		return el("th", { class: by === "size" ? "num" : "", "aria-sort": on ? (sort.up ? "ascending" : "descending") : "none" }, [
			el("button", { class: "fb-sort", type: "button", onclick: () => ((sort = { by, up: on ? !sort.up : true }), render()) }, [
				el("span", { text: label }),
				on ? icon(sort.up ? "up" : "down") : null,
			]),
		]);
	}

	function creator() {
		const input = el("input", { class: "k-input k-mono", placeholder: t("Folder name"), "aria-label": t("Folder name") });
		const make = async () => {
			const name = input.value.trim();
			if (name === "") return;
			creating = false;
			await act(() => call("mkdir", { path, name }), t("Created {0}", name));
			await refresh();
		};
		input.addEventListener("keydown", (event) => {
			if (event.key === "Enter") make();
			if (event.key === "Escape") {
				creating = false;
				render();
			}
		});
		queueMicrotask(() => input.focus());
		return el("div", { class: "x-inline fb-create" }, [icon("newFolder"), input, button(t("Create"), make, "primary small"), button(t("Cancel"), () => ((creating = false), render()), "ghost small")]);
	}

	function selectionBar() {
		const items = chosen();
		if (items.length === 0) return null;
		const files = items.filter((each) => !each.dir);
		const one = items.length === 1 ? items[0] : null;
		return el("div", { class: "fb-selection" }, [
			el("span", { class: "k-small", text: items.length === 1 ? items[0].name : t("{0} selected", items.length) }),
			files.length > 0 ? el("span", { class: "k-muted k-small", text: bytes(files.reduce((sum, each) => sum + (each.size ?? 0), 0)) }) : null,
			el("span", { class: "k-spacer" }),
			one && !one.dir ? button(t("Open"), () => open(one), "small ghost", "eye") : null,
			button(t("Download to…"), () => transfer("download", { paths: items.map((each) => ({ path: each.path, name: each.name, dir: each.dir })) }, (result) => t("Downloaded {0} files to {1}", result.files, result.folder)), "small ghost", "download"),
			one ? button(t("Copy path"), () => copyText(one.copyPath ?? one.path) && flash(t("Copied")), "small ghost", "copy") : null,
			one && caps.link && !one.dir ? button(t("Copy a link"), () => act(() => call("link", { path: one.path }).then((link) => copyText(link)), t("A link valid for 7 days was copied")), "small ghost", "link") : null,
			one ? button(t("Properties"), async () => {
				details = await act(() => call("info", { path: one.path, dir: one.dir }));
				render();
			}, "small ghost", "list") : null,
			!readOnly && one && caps.rename !== false ? button(t("Rename"), () => ((renaming = one.path), render()), "small ghost", "rename") : null,
			!readOnly ? confirmButton("trash", t("Delete"), items.some((each) => each.dir) ? t("Delete with their contents?") : t("Delete?"), async () => {
				await act(() => call("remove", { paths: items.map((each) => ({ path: each.path, dir: each.dir })) }), (result) => t("Deleted {0}", result?.deleted ?? items.length));
				await refresh();
			}) : null,
		]);
	}

	function render() {
		if (held(render)) return;
		if (!target) return;
		const focused = document.activeElement?.classList.contains("fb-filter");
		const list = shown();
		const table = el("table", { class: "x-table fb-table" }, [
			el("thead", {}, [el("tr", {}, [header(t("Name"), "name"), header(t("Size"), "size"), header(t("Modified"), "modified"), caps.mode ? el("th", { text: t("Permissions") }) : null])]),
			el("tbody", {}, list.map((entry) => row(entry, list))),
		]);
		mount(app,
			el("div", { class: "k-toolbar x-toolbar fb-toolbar" }, [
				iconButton("up", t("Up"), () => go(parentOf(path)), { disabled: (target.crumbs === "slash" ? path === "/" : path === "") || undefined }),
				iconButton("refresh", t("Refresh"), () => go(path)),
				breadcrumbs(),
				el("input", {
					class: "k-input fb-filter",
					type: "search",
					placeholder: t("Filter"),
					"aria-label": t("Filter"),
					value: filter,
					oninput: (event) => {
						filter = event.target.value;
						render();
					},
				}),
				readOnly ? null : iconButton("newFolder", t("New folder"), () => ((creating = true), render())),
				readOnly ? null : iconButton("upload", t("Upload files…"), () => transfer("upload", { path, kind: "file" }, (result) => t("Uploaded {0}", result.name))),
				readOnly || caps.uploadFolder === false ? null : iconButton("folderOpen", t("Upload a folder…"), () => transfer("upload", { path, kind: "folder" }, (result) => t("Uploaded {0} files", result.files))),
			]),
			creating ? creator() : null,
			question ? el("div", { class: "k-notice warn x-notice", role: "alertdialog", "aria-label": question.text }, [
				icon("alert"),
				el("span", { text: question.text }),
				button(t("Replace"), question.run, "small primary"),
				button(t("Cancel"), () => ((question = null), render()), "small ghost"),
			]) : null,
			error ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: error }), iconButton("close", t("Close"), () => ((error = ""), render()))]) : null,
			el(
				"div",
				{
					class: `x-table-wrap fb-drop${dragging ? " dragging" : ""}`,
					ondragover: (event) => {
						if (readOnly) return;
						event.preventDefault();
						if (!dragging) {
							dragging = true;
							event.currentTarget.classList.add("dragging");
						}
					},
					ondragleave: (event) => {
						if (event.currentTarget.contains(event.relatedTarget)) return;
						dragging = false;
						event.currentTarget.classList.remove("dragging");
					},
					ondrop: drop,
				},
				[
					table,
					!loading && list.length === 0 ? el("div", { class: "x-empty-small fb-empty", text: filter ? t("Nothing found") : t("This folder is empty.") }) : null,
					next && !loading ? el("div", { class: "fb-more" }, [button(t("Load more"), () => go(path, { more: true }), "small ghost")]) : null,
				],
			),
			details ? el("div", { class: "fb-details" }, [
				el("div", { class: "x-inline" }, [el("strong", { text: t("Properties") }), el("span", { class: "k-spacer" }), iconButton("close", t("Close"), () => ((details = null), render()))]),
				el("div", { class: "fb-kv" }, Object.entries(details).flatMap(([name, value]) => [el("span", { class: "k-muted", text: name }), el("span", { class: "x-mono", text: String(value) })])),
			]) : null,
			selectionBar(),
			el("div", { class: "k-statusline x-status" }, [
				loading ? el("span", { class: "k-spinner" }) : null,
				el("span", { text: t("{0} items", entries.length) + (next ? "+" : "") }),
				readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
				el("span", { class: "k-spacer" }),
				status ? el("span", { class: "fb-status", role: "status", text: status }) : null,
			]),
		);
		if (focused) {
			const input = app.querySelector(".fb-filter");
			input?.focus();
			input?.setSelectionRange(input.value.length, input.value.length);
		}
		app.querySelector(".fb-rename")?.focus();
	}

	document.addEventListener("keydown", (event) => {
		if (!target || event.target.closest?.("input, textarea")) return;
		const list = shown();
		if (event.key === "Enter" && selected.size === 1) open(list.find((entry) => selected.has(entry.path)));
		else if (event.key === "Backspace") go(parentOf(path));
		else if (event.key === "F2" && selected.size === 1 && !readOnly) {
			renaming = [...selected][0];
			render();
		} else if ((event.ctrlKey || event.metaKey) && event.key === "a") {
			event.preventDefault();
			for (const entry of list) selected.add(entry.path);
			render();
		}
	});
}
