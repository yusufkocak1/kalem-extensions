import { button, confirmTextButton, el, held, icon, mount } from "./dom.js";
import { highlightYaml } from "./yaml.js";

const yamlBlock = (text) => {
	const pre = el("pre", { class: "k-code hm-yaml" });
	pre.append(highlightYaml(text));
	return pre;
};

/** Installing a chart from a repository or a folder: its version, the values, a dry run, then the install. */
export function startInstall(kalem, t, app) {
	let data = null;
	let readOnly = true;
	const form = { release: "", namespace: "", version: "", values: "", createNamespace: false, wait: false };
	let versions = [];
	let readme = null;
	let preview = null;
	let busy = "";
	let error = "";
	let result = null;

	const chart = () => data.chart ?? data.path;
	const name = () => String(chart() ?? "").split(/[\\/]/).pop();

	async function loadValues() {
		try {
			form.values = await kalem.call("show", { chart: chart(), version: form.version, what: "values" });
		} catch (failure) {
			error = failure.message;
		}
		render();
	}

	async function run(dryRun) {
		busy = dryRun ? "preview" : "install";
		error = "";
		render();
		try {
			const reply = await kalem.call("install", { context: data.context, namespace: form.namespace, release: form.release, chart: chart(), version: data.path ? "" : form.version, values: form.values, createNamespace: form.createNamespace, wait: form.wait, dryRun });
			if (dryRun) preview = reply.manifest;
			else {
				result = reply;
				await kalem.call("open", { editor: "release", context: data.context, namespace: form.namespace, release: form.release });
			}
		} catch (failure) {
			error = failure.message;
		}
		busy = "";
		render();
	}

	function field(label, control) {
		return el("label", { class: "hm-field hm-form-field" }, [el("span", { class: "k-muted k-small", text: label }), control]);
	}

	function render() {
		if (held(render)) return;
		if (!data) return;
		const scroll = app.querySelector(".hm-content")?.scrollTop ?? 0;
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar hm-head" }, [
				icon("package"),
				el("strong", { class: "x-title", text: t("Install {0}", name()) }),
				el("span", { class: "k-muted k-small k-mono", text: chart() }),
				el("span", { class: "k-muted k-small", text: data.context || t("current context") }),
				readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
			]),
			error ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("pre", { class: "hm-error-text", text: error })]) : null,
			result ? el("div", { class: "k-notice hm-notice", role: "status" }, [el("strong", { text: t("Installed: {0}, revision {1}.", result.status, result.revision) }), result.notes ? el("pre", { class: "x-pre hm-notes", text: result.notes }) : null]) : null,
			el("div", { class: "hm-content x-scroll" }, [
				el("div", { class: "hm-install-form" }, [
					field(t("Release name"), el("input", { class: "k-input k-mono", "aria-label": t("Release name"), value: form.release, oninput: (event) => ((form.release = event.target.value), (preview = null)) })),
					field(t("Namespace"), el("input", { class: "k-input k-mono", "aria-label": t("Namespace"), value: form.namespace, oninput: (event) => ((form.namespace = event.target.value), (preview = null)) })),
					data.path
						? null
						: field(t("Version"), el("select", {
								class: "k-select",
								"aria-label": t("Chart version"),
								onchange: (event) => {
									form.version = event.target.value;
									preview = null;
									void loadValues();
								},
							}, (versions.length ? versions : [{ version: form.version, app_version: "" }]).map((each) => el("option", { value: each.version, selected: each.version === form.version, text: `${each.version}${each.app_version ? ` (app ${each.app_version})` : ""}` })))),
					el("label", { class: "k-check k-small" }, [el("input", { type: "checkbox", checked: form.createNamespace, onchange: (event) => (form.createNamespace = event.target.checked) }), el("span", { text: t("Create the namespace if it is not there") })]),
					el("label", { class: "k-check k-small" }, [el("input", { type: "checkbox", checked: form.wait, onchange: (event) => (form.wait = event.target.checked) }), el("span", { text: t("Wait until it is ready (up to 5 minutes)") })]),
				]),
				readme
					? el("details", { class: "hm-readme" }, [el("summary", { text: t("README") }), el("pre", { class: "x-pre hm-readme-text", text: readme })])
					: null,
				el("div", { class: "hm-split" }, [
					el("div", { class: "hm-pane" }, [
						el("h3", { class: "k-section-title", text: t("Values") }),
						el("textarea", { class: "k-textarea k-mono hm-values-area", spellcheck: "false", "aria-label": t("Values"), value: form.values, oninput: (event) => ((form.values = event.target.value), (preview = null)) }),
					]),
					el("div", { class: "hm-pane" }, [
						el("div", { class: "hm-upgrade-bar" }, [
							el("h3", { class: "k-section-title", text: t("What would be installed") }),
							el("span", { class: "k-spacer" }),
							button(t("Preview"), () => void run(true), "small", "diff", { disabled: Boolean(busy) }),
							readOnly ? null : confirmTextButton(t("Install"), t("Install?"), () => void run(false), { iconName: "anchor", disabled: Boolean(busy) }),
						]),
						busy
							? el("div", { class: "x-progress" }, [el("span", { class: "k-spinner" }), el("span", { text: busy === "preview" ? t("helm install --dry-run…") : t("Installing…") })])
							: preview === null
								? el("p", { class: "k-muted k-small", text: t("Preview to see the Kubernetes resources the chart makes with these values.") })
								: yamlBlock(preview),
					]),
				]),
			]),
		);
		const content = app.querySelector(".hm-content");
		if (content) content.scrollTop = scroll;
	}

	kalem.onEditorData(async (next) => {
		data = next;
		form.release = name().replace(/[^a-z0-9-]/gi, "-").toLowerCase();
		form.namespace = next.namespace || "default";
		form.version = next.version ?? "";
		readOnly = await kalem.call("readOnly", { context: next.context });
		render();
		if (!next.path) versions = await kalem.call("versions", { chart: next.chart }).catch(() => []);
		if (!form.version && versions[0]) form.version = versions[0].version;
		readme = (await kalem.call("show", { chart: chart(), version: form.version, what: "readme" }).catch(() => "")) || null;
		await loadValues();
	});
}

/** A chart in the open folders rendered with its values, as helm template does, and linted. */
export function startTemplate(kalem, t, app) {
	let data = null;
	let files = [];
	const form = { release: "preview", namespace: "default", valuesFile: "", values: "" };
	let output = null;
	let lint = null;
	let busy = false;

	async function render_() {
		busy = true;
		draw();
		const dir = data.path;
		const sep = dir.includes("\\") ? "\\" : "/";
		try {
			[output, lint] = await Promise.all([
				kalem.call("template", { path: dir, release: form.release, namespace: form.namespace, valuesFile: form.valuesFile ? `${dir}${sep}${form.valuesFile}` : "", values: form.values }),
				kalem.call("lint", { path: dir, valuesFile: form.valuesFile ? `${dir}${sep}${form.valuesFile}` : "" }),
			]);
		} catch (failure) {
			output = { ok: false, text: failure.message };
		}
		busy = false;
		draw();
	}

	function draw() {
		if (held(draw)) return;
		if (!data) return;
		const pre = output?.ok ? el("pre", { class: "k-code hm-yaml hm-rendered" }) : null;
		if (pre) pre.append(highlightYaml(output.text));
		const count = output?.ok ? (output.text.match(/^kind:/gm) ?? []).length : 0;
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar hm-head" }, [
				icon("package"),
				el("strong", { class: "x-title", text: data.path.split(/[\\/]/).pop() }),
				el("span", { class: "k-muted k-small k-mono", text: data.path }),
				el("span", { class: "k-spacer" }),
				busy ? el("span", { class: "k-spinner" }) : button(t("Render"), () => void render_(), "small primary", "refresh"),
			]),
			el("div", { class: "hm-install-form hm-template-form" }, [
				el("label", { class: "hm-field" }, [
					el("span", { class: "k-muted k-small", text: t("Values file") }),
					el("select", { class: "k-select", "aria-label": t("Values file"), onchange: (event) => ((form.valuesFile = event.target.value), void render_()) }, [el("option", { value: "", text: t("The chart's defaults only") }), ...files.map((file) => el("option", { value: file, selected: file === form.valuesFile, text: file }))]),
				]),
				el("label", { class: "hm-field" }, [el("span", { class: "k-muted k-small", text: t("Release name") }), el("input", { class: "k-input k-mono", "aria-label": t("Release name"), value: form.release, onchange: (event) => ((form.release = event.target.value), void render_()) })]),
				el("label", { class: "hm-field" }, [el("span", { class: "k-muted k-small", text: t("Namespace") }), el("input", { class: "k-input k-mono", "aria-label": t("Namespace"), value: form.namespace, onchange: (event) => ((form.namespace = event.target.value), void render_()) })]),
				el("details", { class: "hm-extra" }, [el("summary", { text: t("More values (YAML)") }), el("textarea", { class: "k-textarea k-mono hm-extra-area", "aria-label": t("More values"), value: form.values, oninput: (event) => (form.values = event.target.value), onchange: () => void render_() })]),
			]),
			lint ? el("div", { class: `hm-check ${lint.ok ? "ok" : "error"} hm-lint`, role: "status" }, [el("strong", { text: lint.ok ? t("Lint passed") : t("Lint found problems") }), lint.ok ? null : el("pre", { class: "x-pre", text: lint.text })]) : null,
			el("div", { class: "hm-content x-scroll" }, [
				output === null
					? el("div", { class: "k-empty" }, [el("span", { class: "k-spinner" })])
					: output.ok
						? el("div", {}, [el("p", { class: "k-muted k-small", text: t("{0} resources", count) }), pre])
						: el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("pre", { class: "hm-error-text", text: output.text })]),
			]),
		);
	}

	kalem.onEditorData(async (next) => {
		data = next;
		form.namespace = next.namespace && next.namespace !== "*" ? next.namespace : "default";
		const charts = await kalem.call("localCharts").catch(() => []);
		files = charts.find((each) => each.path === next.path)?.valuesFiles.filter((file) => file !== "values.yaml") ?? [];
		await render_();
	});
}
