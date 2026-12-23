import { isCaseFile } from "./case-file.js";
import { el, formatSize, icon } from "./highlight.js";
import { parseSoapImport } from "./import.js";
import { isSoapUiProject, parseSoapUiProject } from "./soapui.js";

const FORMATS = {
	curl: "cURL",
	fetch: "fetch",
	powershell: "PowerShell",
	http: "HTTP",
	har: "HAR",
	wsdl: "WSDL",
	envelope: "SOAP envelope",
	soapui: "SoapUI",
};
const BROWSER = new Set(["curl", "fetch", "powershell", "http", "har"]);
const LONG_TEXT = 100_000;

/** The import window: a file or pasted text, what was found in it, and one button to take it. */
export function createImport({ t, matchingOperation, known, onWsdl, onCalls, onProject, onCases }) {
	const dialog = el("dialog", { class: "soap-dialog soap-import-dialog" });
	let source = { text: "", name: "" };
	let browserHeaders = false;
	let found = { format: null, calls: [] };

	const input = el("textarea", {
		class: "k-textarea k-mono soap-import-input",
		spellcheck: "false",
		"aria-label": t("Text to import"),
		placeholder: `curl 'https://…/Service' -H 'SOAPAction: "…"' --data-raw '<soapenv:Envelope …>'`,
	});
	const fileInput = el("input", {
		type: "file",
		hidden: true,
		accept: ".wsdl,.xml,.har,.json,.txt,.sh",
		"aria-label": t("Choose a file"),
	});
	const pickButton = el(
		"button",
		{ type: "button", class: "k-button", onclick: () => fileInput.click() },
		[icon("file"), document.createTextNode(t("Choose file…"))],
	);
	const paste = el("div", { class: "soap-import-paste" }, [
		el("div", { class: "soap-import-file" }, [
			pickButton,
			el("span", { class: "k-muted k-small", text: t("or drop it here, or paste its text below") }),
		]),
		input,
	]);
	const chipName = el("strong", { class: "soap-import-chip-name" });
	const chipDetail = el("span", { class: "k-muted k-small" });
	const chip = el("div", { class: "soap-import-chip" }, [
		icon("file"),
		chipName,
		chipDetail,
		el("span", { class: "k-spacer" }),
		el(
			"button",
			{
				type: "button",
				class: "k-button ghost small",
				onclick: () => {
					take("");
					input.focus();
				},
			},
			[document.createTextNode(t("Choose another"))],
		),
	]);
	const keepBox = el("input", { type: "checkbox" });
	keepBox.addEventListener("change", () => {
		browserHeaders = keepBox.checked;
		update();
	});
	const headersOption = el("label", { class: "soap-import-check" }, [
		keepBox,
		el("span", { text: t("Keep the browser's own headers (sec-*, user-agent…)") }),
	]);
	const preview = el("div", { class: "soap-import-preview" });
	const failure = el("div", { class: "k-notice error soap-import-failure", role: "alert", hidden: true });
	const cancelButton = el("button", { class: "k-button ghost", onclick: () => dialog.close() }, [
		document.createTextNode(t("Cancel")),
	]);
	const openButton = el("button", { class: "k-button primary", onclick: () => void run() });

	function take(text, name = "") {
		if (isCaseFile(text)) {
			dialog.close();
			onCases(text);
			return;
		}
		source = { text, name };
		input.value = text.length > LONG_TEXT ? "" : text;
		update();
	}
	async function readFile(file) {
		preview.replaceChildren(
			el("div", { class: "soap-import-found" }, [
				el("span", { class: "k-spinner" }),
				el("span", { class: "k-muted", text: t("Reading {name}").replace("{name}", file.name) }),
			]),
		);
		take(await file.text(), file.name);
	}
	fileInput.addEventListener("change", () => {
		const file = fileInput.files?.[0];
		if (file) void readFile(file).finally(() => (fileInput.value = ""));
	});
	input.addEventListener("input", () => take(input.value));
	input.addEventListener("paste", (event) => {
		const text = event.clipboardData?.getData("text/plain") ?? "";
		if (text.length <= LONG_TEXT) return;
		event.preventDefault();
		take(text);
	});
	dialog.addEventListener("dragover", (event) => {
		event.preventDefault();
		dialog.classList.add("dropping");
	});
	dialog.addEventListener("dragleave", (event) => {
		if (!dialog.contains(event.relatedTarget)) dialog.classList.remove("dropping");
	});
	dialog.addEventListener("drop", (event) => {
		dialog.classList.remove("dropping");
		const file = event.dataTransfer?.files?.[0];
		if (!file) return;
		event.preventDefault();
		void readFile(file);
	});

	const badge = (text) => el("span", { class: "k-badge ok", text });
	const notice = (text, kind = "warn") =>
		el("div", { class: `k-notice ${kind}` }, [icon("alert"), el("span", { text })]);
	const foldedList = (heading, hint, lines) =>
		lines.length === 0
			? null
			: el("details", { class: "soap-import-skipped" }, [
					el("summary", {}, [
						icon("chevron"),
						el("strong", { text: heading }),
						el("span", { class: "k-badge warn", text: String(lines.length) }),
						el("span", { class: "k-muted k-small", text: hint }),
					]),
					el(
						"ul",
						{},
						lines.map((each) => el("li", { class: "k-small", text: each })),
					),
				]);

	function projectPreview(project) {
		if (project.error !== undefined) return [notice(t(project.error))];
		const cases = project.suites.reduce((n, suite) => n + suite.cases.length, 0);
		const steps = project.suites.reduce(
			(n, suite) => n + suite.cases.reduce((m, testCase) => m + testCase.steps.length, 0),
			0,
		);
		return [
			el("div", { class: "soap-import-found" }, [
				badge("SoapUI"),
				el("strong", { text: project.name }),
				el("span", {
					class: "k-muted k-small soap-import-counts",
					text: t("{suites} test suites, {cases} test cases, {steps} steps, {calls} requests")
						.replace("{suites}", String(project.suites.length))
						.replace("{cases}", String(cases))
						.replace("{steps}", String(steps))
						.replace("{calls}", String(project.calls.length)),
				}),
			]),
			known(project.name)
				? notice(
						t(
							"This project was imported before: importing it again replaces its suites and requests, with the changes made to them here.",
						),
					)
				: null,
			el(
				"ul",
				{ class: "k-list soap-import-list" },
				project.suites.map((suite) =>
					el("li", { class: "k-list-item" }, [
						el("span", { class: "soap-suite-icon" }, [icon("list")]),
						el("span", { class: "k-name", text: suite.name, title: suite.name }),
						el("span", {
							class: "k-muted k-small soap-import-meta",
							text: `${suite.cases.length} ${t("test cases")} · ${suite.cases.reduce((n, each) => n + each.steps.length, 0)} ${t("steps")}`,
						}),
					]),
				),
			),
			foldedList(
				t("Groovy scripts"),
				t("imported, but Kalem cannot run these as they are"),
				project.groovy,
			),
			foldedList(t("Other parts"), t("left out, each with its reason"), project.skipped),
		];
	}

	function callsPreview(match) {
		return [
			el("div", { class: "soap-import-found" }, [
				badge(FORMATS[found.format] ?? found.format),
				el("span", {
					class: "k-muted k-small",
					text:
						match !== null
							? t("Opens in the loaded WSDL's {name} operation.").replace(
									"{name}",
									match.operation.name,
								)
							: t("Kept under Imported requests."),
				}),
			]),
			el(
				"ul",
				{ class: "k-list soap-import-list" },
				found.calls.map((call) =>
					el("li", { class: "k-list-item", title: call.endpoint }, [
						el("span", { class: "soap-op-icon", text: "ƒ" }),
						el("span", { class: "k-name", text: call.name }),
						el("span", {
							class: "k-muted k-small soap-import-meta",
							text: [`SOAP ${call.version}`, call.endpoint || t("no endpoint")].join(" · "),
						}),
					]),
				),
			),
		];
	}

	function update() {
		const { text } = source;
		const empty = text.trim() === "";
		found = isSoapUiProject(text)
			? { format: "soapui", calls: [], project: parseSoapUiProject(text, t) }
			: parseSoapImport(text, { browserHeaders });
		failure.hidden = true;
		const whole = found.format === "soapui" || found.format === "wsdl" || text.length > LONG_TEXT;
		paste.hidden = whole;
		chip.hidden = !whole;
		chipName.textContent = source.name || t("Pasted text");
		chipDetail.textContent = formatSize(new Blob([text]).size);
		headersOption.hidden = !BROWSER.has(found.format);
		const count = found.calls.length;
		const match = count === 1 ? matchingOperation(found.calls[0]) : null;
		let label = "";
		let shown;
		if (empty)
			shown = [
				el("p", {
					class: "k-muted k-small",
					text: t(
						"In the browser's DevTools, Network tab: right-click the call › Copy › Copy as cURL, then paste it here. A WSDL's text or a bare envelope works too.",
					),
				}),
			];
		else if (found.format === "soapui") {
			shown = projectPreview(found.project);
			if (found.project.error === undefined)
				label = t(known(found.project.name) ? "Replace the project" : "Import the project");
		} else if (found.format === "wsdl") {
			label = t("Open the WSDL");
			shown = [
				el("div", { class: "soap-import-found" }, [
					badge("WSDL"),
					el("span", {
						class: "k-muted k-small",
						text: t("Its services and operations open as if loaded from an address."),
					}),
				]),
			];
		} else if (count === 0)
			shown = [
				notice(
					found.error === "none-soap"
						? t("No SOAP call here: the requests found carry no SOAP envelope.")
						: (found.error ?? t("This is not a SOAP call or a WSDL Kalem can read.")),
				),
			];
		else {
			label =
				match !== null
					? t("Open in {name}").replace("{name}", match.operation.name)
					: count > 1
						? t("Add {n} requests").replace("{n}", String(count))
						: t("Open");
			shown = callsPreview(match);
		}
		openButton.hidden = label === "";
		openButton.replaceChildren(document.createTextNode(label));
		preview.replaceChildren(...shown.filter(Boolean));
	}

	async function run() {
		const label = [...openButton.childNodes];
		openButton.disabled = true;
		openButton.replaceChildren(el("span", { class: "k-spinner" }), ...label);
		failure.hidden = true;
		try {
			if (found.format === "soapui") await onProject(found.project);
			else if (found.format === "wsdl")
				await onWsdl(found.wsdl, source.name.replace(/\.(wsdl|xml)$/i, ""));
			else await onCalls(found.calls);
			dialog.close();
			source = { text: "", name: "" };
			found = { format: null, calls: [] };
		} catch (error) {
			failure.replaceChildren(icon("alert"), el("span", { text: t(error.message) }));
			failure.hidden = false;
		} finally {
			openButton.disabled = false;
			openButton.replaceChildren(...label);
		}
	}

	dialog.append(
		el("header", { class: "soap-dialog-head" }, [
			el("strong", { text: t("Import") }),
			el("span", {
				class: "k-muted k-small",
				text: t(
					"cURL (bash or cmd), fetch, PowerShell, a raw HTTP request, HAR, a WSDL, an envelope, a SoapUI project or a test case shared from Kalem.",
				),
			}),
		]),
		el("div", { class: "soap-import-body k-scroll" }, [
			paste,
			chip,
			fileInput,
			headersOption,
			preview,
		]),
		failure,
		el("footer", { class: "soap-dialog-foot" }, [cancelButton, openButton]),
	);

	return {
		dialog,
		open() {
			take("");
			if (!dialog.open) dialog.showModal();
			input.focus();
		},
	};
}
