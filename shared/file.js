import { button, bytes, copyText, el, held, icon, mount, prettyJson } from "./dom.js";

/** A remote text file in a tab: read, changed and saved back. */
export function startFile(kalem, t, app) {
	let target = null;
	let file = null;
	let error = "";
	let status = "";
	let dirty = false;
	let readOnly = false;
	const area = el("textarea", {
		class: "k-textarea k-mono fl-text",
		spellcheck: "false",
		"aria-label": t("Contents"),
		oninput: () => {
			if (!dirty) {
				dirty = true;
				render();
			}
		},
		onkeydown: (event) => {
			if ((event.ctrlKey || event.metaKey) && event.key === "s") {
				event.preventDefault();
				void save();
			}
		},
	});

	kalem.onEditorData(async (data) => {
		// Opened again from the list while it has changes: they stay.
		if (dirty && target?.id === data.id && target.root === data.root && target.path === data.path) return;
		target = data;
		error = "";
		file = null;
		render();
		try {
			const [info, read] = await Promise.all([kalem.call("caps", { id: data.id, root: data.root }), kalem.call("readFile", { id: data.id, root: data.root, path: data.path })]);
			readOnly = info.readOnly === true;
			file = read;
			area.value = file.text ?? "";
			dirty = false;
		} catch (failure) {
			error = failure.message;
		}
		render();
	});

	async function save() {
		if (!file || readOnly || file.binary || file.clipped) return;
		const text = area.value;
		error = "";
		try {
			await kalem.call("writeFile", { id: target.id, root: target.root, path: target.path, text, contentType: file.contentType ?? "" });
			dirty = area.value !== text;
			status = t("Saved");
			setTimeout(() => {
				status = "";
				render();
			}, 2500);
		} catch (failure) {
			error = failure.message;
		}
		render();
	}

	function render() {
		if (held(render)) return;
		if (!target) return;
		const locked = !file || readOnly || file.binary || file.clipped;
		area.readOnly = locked;
		const json = file && !file.binary ? prettyJson(area.value) : null;
		mount(app,
			el("div", { class: "k-toolbar x-toolbar" }, [
				icon("file"),
				el("span", { class: "x-title k-mono", text: target.path, title: target.path }),
				dirty ? el("span", { class: "k-badge warn", text: t("Not saved") }) : null,
				el("span", { class: "k-spacer" }),
				status ? el("span", { class: "k-badge ok", role: "status", text: status }) : null,
				json !== null && !locked ? button(t("Format JSON"), () => ((area.value = json), (dirty = true), render()), "small ghost") : null,
				button(t("Copy"), () => copyText(area.value) && ((status = t("Copied")), render()), "small ghost", "copy"),
				locked ? null : button(t("Save"), save, "primary small", "save", { disabled: !dirty || undefined }),
			]),
			error ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: error })]) : null,
			file?.binary ? el("div", { class: "k-notice warn x-notice" }, [icon("alert"), el("span", { text: t("This file is not text; download it to open it.") })]) : null,
			file?.clipped ? el("div", { class: "k-notice warn x-notice" }, [icon("alert"), el("span", { text: t("Only the first {0} of {1} are shown; it cannot be changed here.", bytes((file.text ?? "").length), bytes(file.size)) })]) : null,
			file === null && !error ? el("div", { class: "k-empty" }, [el("span", { class: "k-spinner" })]) : null,
			file && !file.binary ? area : null,
			file ? el("div", { class: "k-statusline x-status" }, [el("span", { text: bytes(file.size) }), file.contentType ? el("span", { text: file.contentType }) : null, readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null]) : null,
		);
	}
}
