import { normalizeAuth } from "./auth.js";
import { createSharing } from "./case-share-ui.js";
import { askFirst } from "./confirm.js";
import { el, formatSize, highlightGroovy, highlightXml, icon, keepScroll, renderBody } from "./highlight.js";
import { xmlTree } from "./xml-tree.js";
import { scriptProblems } from "./script-step.js";
import { editSuites } from "./test-edits.js";
import { ASSERTION_TYPES, STEP_TYPES, defaultAssertion, newId } from "./testing.js";
import { declarations } from "./xpath.js";
import { fillCounts } from "./plural.js";

const STEP_LABELS = {
	request: "SOAP request",
	transfer: "Property transfer",
	groovy: "Groovy script",
	delay: "Delay",
};

const FOLD_FROM = 40;

const ASSERTION_LABELS = {
	notFault: "Not SOAP fault",
	fault: "SOAP fault",
	contains: "Contains",
	notContains: "Not contains",
	xpath: "XPath match",
	status: "HTTP status",
	sla: "Response SLA",
	script: "Script assertion",
};

const dotKind = (status) =>
	status === "pass" ? "ok" : status === "fail" || status === "error" ? "error" : "";

/**
 * The Tests side of the SOAP client: test suites of test cases, each a list of steps,
 * edited, kept and run as SoapUI does.
 */
export function createTests({
	kalem,
	t,
	operations,
	reveal,
	openImport,
	credentials,
	envs,
	onSelect = () => {},
	onError = () => {},
	confirmRun = async () => true,
}) {
	let suites = [];
	let selected = null;
	const results = new Map();
	const collapsed = new Set();
	let run = null;
	let stepTab = "envelope";
	let resultTab = "assertions";
	let responseMode = "pretty";
	let redrawResult = null;
	let notice = "";

	const side = el("div", { class: "soap-tests-side" });
	const main = el("div", { class: "soap-tests-main" });
	const dialog = el("dialog", { class: "soap-dialog soap-add-dialog" });

	const find = () => {
		const suite = suites.find((each) => each.id === selected?.suiteId) ?? null;
		const testCase = suite?.cases.find((each) => each.id === selected?.caseId) ?? null;
		const step = testCase?.steps.find((each) => each.id === selected?.stepId) ?? null;
		return { suite, testCase, step };
	};

	let saveTimer = 0;
	let saving = Promise.resolve();
	const unsaved = new Set();
	let orderChanged = false;
	/** Writes the suites changed since the last time; those that could not be kept are tried again with the next change. */
	const flush = () => {
		clearTimeout(saveTimer);
		saveTimer = 0;
		saving = saving.then(async () => {
			if (unsaved.size === 0 && !orderChanged) return;
			const changed = suites.filter((each) => unsaved.has(each));
			unsaved.clear();
			orderChanged = false;
			try {
				await kalem.call("saveSuites", { order: suites.map((each) => each.id), changed });
			} catch (error) {
				for (const suite of changed) unsaved.add(suite);
				orderChanged = true;
				onError(error);
			}
		});
		return saving;
	};
	const save = (suite = find().suite) => {
		if (suite) unsaved.add(suite);
		else orderChanged = true;
		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => void flush(), 400);
	};
	const saveOrder = () => save(null);

	const select = (next) => {
		selected = next;
		if (next?.caseId) collapsed.delete(next.suiteId);
		if (next?.stepId) collapsed.delete(next.caseId);
		onSelect(selected);
		draw();
	};

	/** A long list starts folded; what is selected stays in sight. */
	const fold = () => {
		collapsed.clear();
		const rows = suites.reduce(
			(n, suite) => n + 1 + suite.cases.reduce((m, each) => m + 1 + each.steps.length, 0),
			0,
		);
		if (rows <= FOLD_FROM) return;
		for (const suite of suites) {
			if (suite.id !== selected?.suiteId) collapsed.add(suite.id);
			for (const testCase of suite.cases)
				if (testCase.id !== selected?.caseId) collapsed.add(testCase.id);
		}
	};

	const uniqueName = (base, taken) => {
		const names = new Set(taken.map((each) => each.name));
		if (!names.has(base)) return base;
		let n = 2;
		while (names.has(`${base} ${n}`)) n += 1;
		return `${base} ${n}`;
	};

	const newSuite = (name) => ({
		id: newId(),
		name: uniqueName(name || t("TestSuite"), suites),
		properties: [],
		cases: [],
	});
	const newCase = (suite, name) => ({
		id: newId(),
		name: uniqueName(name || t("TestCase"), suite.cases),
		properties: [],
		stopOnFailure: true,
		steps: [],
	});
	const sharing = createSharing({
		kalem,
		t,
		client: "soap",
		types: { stepTypes: STEP_TYPES, assertionTypes: ASSERTION_TYPES },
		newId,
		suites: () => suites,
		newSuite: (name) => {
			const suite = newSuite(name);
			suites.push(suite);
			return suite;
		},
		uniqueName,
		done: (changed, at) => {
			for (const suite of changed) save(suite);
			selected = at ?? selected;
			if (at) for (const id of [at.suiteId, at.caseId]) collapsed.delete(id);
			onSelect(selected);
			reveal();
		},
	});
	const blankStep = (type, testCase) => {
		const name = uniqueName(t(STEP_LABELS[type]), testCase.steps);
		if (type === "delay") return { id: newId(), type, name, ms: 1000 };
		if (type === "groovy") return { id: newId(), type, name, script: "return UUID.randomUUID().toString()\n" };
		if (type === "transfer")
			return {
				id: newId(),
				type,
				name,
				transfers: [
					{
						id: newId(),
						source: testCase.steps.findLast((each) => each.type === "request")?.id ?? "",
						expression: "",
						target: "TestCase",
						property: "",
					},
				],
			};
		return {
			id: newId(),
			type: "request",
			name,
			version: "1.1",
			endpoint: "",
			action: "",
			envelope: "",
			headers: [],
			auth: normalizeAuth(null),
			assertions: [defaultAssertion("notFault")],
		};
	};

	// --- Small parts -----------------------------------------------------------------------

	const statusDot = (id) =>
		run?.active === id
			? el("span", { class: "k-spinner soap-test-spinner" })
			: el("span", {
					class: `k-dot ${dotKind(results.get(id)?.status)}`,
					"data-status": results.get(id)?.status ?? "",
				});

	const stepGlyph = (type) =>
		el("span", {
			class: `soap-op-icon soap-step-${type}`,
			text: { transfer: "⇄", delay: "⏱", groovy: "{}" }[type] ?? "ƒ",
		});

	const button = (label, onclick, { kind = "ghost small", iconName, title } = {}) =>
		el("button", { class: `k-button ${kind}`, onclick, title }, [
			iconName ? icon(iconName) : null,
			label ? document.createTextNode(label) : null,
		]);

	const iconButton = (name, label, onclick) =>
		el(
			"button",
			{ class: "k-button ghost icon small", title: label, "aria-label": label, onclick },
			[icon(name)],
		);

	const textInput = (value, onInput, props = {}) => {
		const input = el("input", {
			class: "k-input",
			spellcheck: "false",
			value: value ?? "",
			...props,
		});
		input.addEventListener("input", () => onInput(input.value));
		return input;
	};

	const field = (label, control) =>
		el("label", { class: "soap-field" }, [el("span", { text: label }), control]);

	/** Key and value rows, changed in place. */
	function kvEditor(rows, placeholder) {
		const box = el("div");
		const render = (focus = -1) => {
			const grid = el("div", { class: "k-kv" }, [
				el("span"),
				el("span", { class: "k-kv-head", text: t("Key") }),
				el("span", { class: "k-kv-head", text: t("Value") }),
				el("span"),
			]);
			[...rows, null].forEach((row, index) => {
				const blank = row === null;
				const check = el("input", { type: "checkbox", "aria-label": t("Enabled") });
				check.checked = blank || row.on !== false;
				check.disabled = blank;
				check.addEventListener("change", () => {
					row.on = check.checked;
					save();
				});
				const key = el("input", {
					class: "k-input",
					value: blank ? "" : row.key,
					placeholder,
					spellcheck: "false",
					"data-col": "key",
				});
				const value = el("input", {
					class: "k-input",
					value: blank ? "" : row.value,
					placeholder: t("Value"),
					spellcheck: "false",
					"data-col": "value",
				});
				const grow = (column) => {
					rows.push({ key: key.value, value: value.value, on: true });
					save();
					render(index * 2 + column);
				};
				key.addEventListener("input", () => {
					if (blank) grow(0);
					else {
						row.key = key.value;
						save();
					}
				});
				value.addEventListener("input", () => {
					if (blank) grow(1);
					else {
						row.value = value.value;
						save();
					}
				});
				const remove = iconButton("close", t("Remove"), () => {
					rows.splice(index, 1);
					save();
					render();
				});
				remove.hidden = blank;
				grid.append(check, key, value, remove);
			});
			box.replaceChildren(grid);
			if (focus >= 0) {
				const input = box.querySelectorAll(".k-kv .k-input")[focus];
				input?.focus();
				input?.setSelectionRange(input.value.length, input.value.length);
			}
		};
		render();
		return box;
	}

	/** A text area over its own colours. */
	function codeEditor(value, onInput, label, highlight = highlightXml) {
		const input = el("textarea", {
			class: "soap-editor-input",
			spellcheck: "false",
			"aria-label": label,
		});
		const shade = el("pre", { class: "k-code soap-editor-shade", "aria-hidden": "true" });
		input.value = value ?? "";
		const paint = () => {
			shade.replaceChildren(highlight(`${input.value}\n`));
			shade.scrollTop = input.scrollTop;
			shade.scrollLeft = input.scrollLeft;
		};
		input.addEventListener("input", () => {
			paint();
			onInput(input.value);
		});
		input.addEventListener("scroll", () => {
			shade.scrollTop = input.scrollTop;
			shade.scrollLeft = input.scrollLeft;
		});
		input.addEventListener("keydown", (event) => {
			if (event.key !== "Tab") return;
			event.preventDefault();
			input.setRangeText("   ", input.selectionStart, input.selectionEnd, "end");
			paint();
			onInput(input.value);
		});
		paint();
		return el("div", { class: "soap-editor" }, [shade, input]);
	}

	// --- Sidebar ---------------------------------------------------------------------------

	function row({ level, id, glyph, name, selectedNow, onclick, actions = [], data, muted, caret }) {
		return el(
			"li",
			{
				class: `k-list-item soap-test-row level-${level}${muted ? " soap-muted" : ""}`,
				"aria-selected": String(selectedNow),
				onclick,
				...data,
			},
			[
				caret ?? el("span", { class: "soap-caret-space" }),
				glyph,
				el("span", { class: "k-name", text: name }),
				el("span", { class: "k-actions" }, actions),
				statusDot(id),
			],
		);
	}

	const caretFor = (id) =>
		el(
			"button",
			{
				class: `soap-caret${collapsed.has(id) ? "" : " open"}`,
				"aria-label": t(collapsed.has(id) ? "Expand" : "Collapse"),
				onclick: (event) => {
					event.stopPropagation();
					if (collapsed.has(id)) collapsed.delete(id);
					else collapsed.add(id);
					drawSide();
				},
			},
			[icon("chevron")],
		);

	function drawSide() {
		const head = el("div", { class: "soap-tests-head" }, [
			el("strong", { text: t("Test suites") }),
			el("span", { class: "k-spacer" }),
			el(
				"button",
				{
					class: "k-button ghost small",
					onclick: () => {
						const suite = newSuite();
						suites.push(suite);
						save(suite);
						select({ suiteId: suite.id });
					},
				},
				[icon("plus"), document.createTextNode(t("New suite"))],
			),
			iconButton("download", t("Import a SoapUI project or a shared test case"), () => openImport()),
		]);
		if (suites.length === 0) {
			side.replaceChildren(
				head,
				el("div", { class: "k-empty soap-side-empty" }, [
					el("span", { class: "k-empty-icon" }, [icon("check")]),
					el("strong", { text: t("No test suites yet") }),
					el("p", {
						text: t(
							"Open an operation and choose Add to test case, or make a suite here and add its steps.",
						),
					}),
				]),
			);
			return;
		}
		const items = [];
		for (const suite of suites) {
			items.push(
				row({
					level: 0,
					id: suite.id,
					glyph: el("span", { class: "soap-suite-icon" }, [icon("list")]),
					name: suite.name,
					selectedNow: selected?.suiteId === suite.id && !selected.caseId,
					onclick: () => select({ suiteId: suite.id }),
					data: { "data-suite": suite.name },
					caret: caretFor(suite.id),
					actions: [
						iconButton("play", t("Run"), (event) => {
							event.stopPropagation();
							void start(suite, {});
						}),
					],
				}),
			);
			if (collapsed.has(suite.id)) continue;
			for (const testCase of suite.cases) {
				items.push(
					row({
						level: 1,
						id: testCase.id,
						glyph: el("span", { class: "soap-case-icon" }, [icon("check")]),
						name: testCase.name,
						muted: testCase.disabled,
						selectedNow: selected?.caseId === testCase.id && !selected.stepId,
						onclick: () => select({ suiteId: suite.id, caseId: testCase.id }),
						data: { "data-case": testCase.name },
						caret: caretFor(testCase.id),
						actions: [
							iconButton("play", t("Run"), (event) => {
								event.stopPropagation();
								void start(suite, { caseId: testCase.id });
							}),
						],
					}),
				);
				if (collapsed.has(testCase.id)) continue;
				for (const step of testCase.steps)
					items.push(
						row({
							level: 2,
							id: step.id,
							glyph: stepGlyph(step.type),
							name: step.name,
							muted: step.disabled,
							selectedNow: selected?.stepId === step.id,
							onclick: () => select({ suiteId: suite.id, caseId: testCase.id, stepId: step.id }),
							data: { "data-step": step.name },
						}),
					);
			}
		}
		keepScroll(side, ".soap-tests-list", () =>
			side.replaceChildren(
				head,
				el("div", { class: "k-scroll k-grow soap-tests-list" }, [
					el("ul", { class: "k-list soap-test-tree" }, items),
				]),
			),
		);
	}

	// --- Running ---------------------------------------------------------------------------

	const runButton = (label, onRun) =>
		run !== null
			? el(
					"button",
					{
						class: "k-button stop soap-run",
						onclick: () => void kalem.call("stopTests", run?.runId),
					},
					[icon("stop"), document.createTextNode(t("Stop"))],
				)
			: el("button", { class: "k-button go soap-run", onclick: onRun }, [
					icon("play"),
					document.createTextNode(label),
				]);

	function absorb(caseResult) {
		results.set(caseResult.caseId, caseResult);
		for (const step of caseResult.steps) results.set(step.stepId, step);
	}

	/** What a step wrote into other steps' requests stays in them, as in SoapUI; one edited since is left as it is. */
	function takeEnvelopes(caseId, result) {
		const suite = suites.find((each) => each.id === run.suiteId);
		const steps = suite?.cases.find((each) => each.id === caseId)?.steps ?? [];
		let taken = false;
		for (const [id, envelope] of Object.entries(result.envelopes ?? {})) {
			const step = steps.find((each) => each.id === id);
			if (!step || step.envelope === envelope || step.envelope !== run.envelopes.get(id)) continue;
			step.envelope = envelope;
			run.envelopes.set(id, envelope);
			taken = true;
		}
		if (taken) save(suite);
		return taken;
	}

	async function start(suite, only) {
		if (run !== null) return;
		if (!(await confirmRun())) return;
		notice = "";
		const runId = newId();
		const envelopes = new Map(suite.cases.flatMap((each) => each.steps.map((step) => [step.id, step.envelope])));
		run = { runId, active: null, stepOnly: Boolean(only.stepId), suiteId: suite.id, envelopes };
		draw();
		try {
			await flush();
			const result = await kalem.call("runTests", { suite, only, runId });
			for (const caseResult of result.cases) {
				for (const step of caseResult.steps) takeEnvelopes(caseResult.caseId, step);
				if (only.stepId) for (const step of caseResult.steps) results.set(step.stepId, step);
				else absorb(caseResult);
			}
			if (!only.caseId) results.set(suite.id, result);
		} catch (error) {
			notice = error.message;
		} finally {
			run = null;
			draw();
		}
	}

	/** The assistant's edits, made on what is here too, so that neither is lost. */
	async function takeEdits(input) {
		try {
			const result = editSuites(suites, input);
			for (const each of unsaved)
				if (each.id === result.suite.id) unsaved.delete(each);
			suites = result.suites;
			save(result.suite);
		} catch {
			await flush();
			suites = await kalem.call("suites");
		}
		draw();
	}

	kalem.onMessage((message) => {
		if (message?.type === "tests-edited") return void takeEdits(message.input);
		if (message?.type !== "test-progress" || message.runId !== run?.runId) return;
		if (message.event === "start") run.active = message.stepId;
		let taken = false;
		if (message.event === "step") {
			results.set(message.step.stepId, message.step);
			taken = takeEnvelopes(message.caseId, message.step);
			run.active = null;
		}
		if (message.event === "case" && !run.stepOnly) absorb(message.result);
		drawSide();
		if (find().step && redrawResult && !taken) redrawResult();
		else drawMain();
	});

	// --- Suite -----------------------------------------------------------------------------

	const nameInput = (item, label) =>
		textInput(
			item.name,
			(value) => {
				item.name = value;
				save();
				drawSide();
			},
			{ class: "k-input soap-test-name", "aria-label": label },
		);

	const section = (title, children, extra = []) =>
		el("section", { class: "soap-test-section" }, [
			el("div", { class: "soap-test-section-head" }, [
				el("p", { class: "k-section-title", text: title }),
				el("span", { class: "k-spacer" }),
				...extra,
			]),
			...children,
		]);

	const summary = (result, items, label) => {
		if (!result) return null;
		const passed = result[items].filter((each) => each.status === "pass").length;
		return el("div", { class: "soap-test-summary" }, [
			el("span", {
				class: `k-badge ${result.status === "pass" ? "ok" : result.status === "fail" ? "error" : ""} soap-test-verdict`,
				text: t(
					result.status === "pass" ? "Passed" : result.status === "fail" ? "Failed" : "Skipped",
				),
			}),
			el("span", {
				class: "k-muted k-small",
				text: `${fillCounts(t(label), { n: String(passed), total: String(result[items].length) })} · ${result.time} ms`,
			}),
		]);
	};

	function drawSuite(suite) {
		const remove = askFirst(iconButton("trash", t("Delete")), t("Delete the suite?"), () => {
			suites = suites.filter((each) => each !== suite);
			saveOrder();
			select(null);
		});
		const cases = el(
			"ul",
			{ class: "k-list soap-test-list" },
			suite.cases.map((testCase) => {
				const result = results.get(testCase.id);
				return el(
					"li",
					{
						class: `k-list-item${testCase.disabled ? " soap-muted" : ""}`,
						"data-case": testCase.name,
						onclick: () => select({ suiteId: suite.id, caseId: testCase.id }),
					},
					[
						statusDot(testCase.id),
						el("span", { class: "k-name", text: testCase.name }),
						el("span", {
							class: "k-muted k-small",
							text: [`${fillCounts(`{n} ${t("steps")}`, { n: testCase.steps.length })}`, result ? `${result.time} ms` : ""]
								.filter(Boolean)
								.join(" · "),
						}),
					],
				);
			}),
		);
		return [
			el("div", { class: "k-toolbar soap-toolbar" }, [
				nameInput(suite, t("Test suite name")),
				el("span", { class: "k-spacer" }),
				runButton(t("Run suite"), () => void start(suite, {})),
				iconButton("share", t("Share"), () => sharing.share(suite)),
				remove,
			]),
			el("div", { class: "k-scroll k-grow soap-test-body" }, [
				summary(results.get(suite.id), "cases", "{n} of {total} test cases passed"),
				section(
					t("Test cases"),
					suite.cases.length === 0
						? [el("p", { class: "k-muted k-small", text: t("No test cases yet.") })]
						: [cases],
					[
						button(
							t("New test case"),
							() => {
								const testCase = newCase(suite);
								suite.cases.push(testCase);
								save();
								select({ suiteId: suite.id, caseId: testCase.id });
							},
							{ iconName: "plus" },
						),
					],
				),
				section(t("Properties"), [
					el("p", {
						class: "k-muted k-small",
						text: t("Used in its steps as ${#TestSuite#name}, or ${name}."),
					}),
					kvEditor(suite.properties, "name"),
				]),
			]),
		];
	}

	// --- Test case -------------------------------------------------------------------------

	function drawCase(suite, testCase) {
		const stopBox = el("input", { type: "checkbox" });
		stopBox.checked = testCase.stopOnFailure !== false;
		stopBox.addEventListener("change", () => {
			testCase.stopOnFailure = stopBox.checked;
			save();
		});
		const enabledBox = el("input", { type: "checkbox" });
		enabledBox.checked = !testCase.disabled;
		enabledBox.addEventListener("change", () => {
			testCase.disabled = !enabledBox.checked;
			save();
			drawSide();
		});
		const remove = askFirst(iconButton("trash", t("Delete")), t("Delete the test case?"), () => {
			suite.cases = suite.cases.filter((each) => each !== testCase);
			save();
			select({ suiteId: suite.id });
		});

		const move = (index, by) => {
			const [step] = testCase.steps.splice(index, 1);
			testCase.steps.splice(index + by, 0, step);
			save();
			draw();
		};
		const steps = el(
			"ul",
			{ class: "k-list soap-test-list soap-steps" },
			testCase.steps.map((step, index) => {
				const result = results.get(step.id);
				const on = el("input", { type: "checkbox", "aria-label": t("Enabled") });
				on.checked = !step.disabled;
				on.addEventListener("click", (event) => event.stopPropagation());
				on.addEventListener("change", () => {
					step.disabled = !on.checked;
					save();
					draw();
				});
				const up = iconButton("up", t("Move up"), (event) => {
					event.stopPropagation();
					move(index, -1);
				});
				up.disabled = index === 0;
				const down = iconButton("down", t("Move down"), (event) => {
					event.stopPropagation();
					move(index, 1);
				});
				down.disabled = index === testCase.steps.length - 1;
				return el(
					"li",
					{
						class: `k-list-item soap-step-row${step.disabled ? " soap-muted" : ""}`,
						"data-step": step.name,
						onclick: () => select({ suiteId: suite.id, caseId: testCase.id, stepId: step.id }),
					},
					[
						el("span", { class: "soap-step-index k-muted", text: String(index + 1) }),
						stepGlyph(step.type),
						el("span", { class: "soap-step-name" }, [
							el("span", { class: "k-name", text: step.name }),
							el("span", { class: "k-muted k-small", text: t(STEP_LABELS[step.type]) }),
						]),
						el("span", {
							class: `soap-step-message k-small ${result?.status === "fail" || result?.status === "error" ? "soap-bad" : "k-muted"}`,
							text: result?.message ?? "",
							title: result?.message ?? "",
						}),
						el("span", {
							class: "k-muted k-small soap-step-time",
							text: result?.time !== undefined ? `${result.time} ms` : "",
						}),
						statusDot(step.id),
						el("span", { class: "soap-step-tools" }, [
							on,
							up,
							down,
							askFirst(iconButton("trash", t("Delete")), t("Delete?"), () => {
								testCase.steps.splice(index, 1);
								save();
								draw();
							}),
						]),
					],
				);
			}),
		);

		const kind = el("select", { class: "k-select soap-add-step", "aria-label": t("Step to add") }, [
			el("optgroup", { label: t("Steps") }, [
				el("option", { value: "request", text: t("Empty SOAP request") }),
				el("option", { value: "transfer", text: t("Property transfer") }),
				el("option", { value: "groovy", text: t("Groovy script") }),
				el("option", { value: "delay", text: t("Delay") }),
			]),
		]);
		const available = operations();
		if (available.length > 0)
			kind.append(
				el(
					"optgroup",
					{ label: t("From the loaded WSDL") },
					available.map((each, index) => el("option", { value: `op:${index}`, text: each.label })),
				),
			);
		const addStep = button(
			t("Add step"),
			() => {
				const step = kind.value.startsWith("op:")
					? { ...available[Number(kind.value.slice(3))].make(), id: newId() }
					: blankStep(kind.value, testCase);
				step.name = uniqueName(step.name, testCase.steps);
				testCase.steps.push(step);
				save();
				select({ suiteId: suite.id, caseId: testCase.id, stepId: step.id });
			},
			{ kind: "small", iconName: "plus" },
		);

		return [
			el("div", { class: "k-toolbar soap-toolbar" }, [
				nameInput(testCase, t("Test case name")),
				el("span", { class: "k-spacer" }),
				el("label", { class: "k-check soap-test-check" }, [
					enabledBox,
					el("span", { text: t("Enabled") }),
				]),
				el("label", { class: "k-check soap-test-check" }, [
					stopBox,
					el("span", { text: t("Stop on failure") }),
				]),
				runButton(t("Run test case"), () => void start(suite, { caseId: testCase.id })),
				iconButton("share", t("Share"), () => sharing.share(suite, testCase)),
				remove,
			]),
			el("div", { class: "k-scroll k-grow soap-test-body" }, [
				summary(results.get(testCase.id), "steps", "{n} of {total} steps passed"),
				section(
					t("Test steps"),
					[
						testCase.steps.length === 0
							? el("p", { class: "k-muted k-small", text: t("No steps yet.") })
							: steps,
					],
					[kind, addStep],
				),
				section(t("Properties"), [
					el("p", {
						class: "k-muted k-small",
						text: t(
							"Used in its steps as ${#TestCase#name}, or ${name}; property transfers and Groovy scripts set them.",
						),
					}),
					kvEditor(testCase.properties, "name"),
				]),
			]),
		];
	}

	// --- Steps -----------------------------------------------------------------------------

	function stepToolbar(suite, testCase, step, extra = []) {
		return el("div", { class: "k-toolbar soap-toolbar" }, [
			el("span", {
				class: "soap-toolbar-path k-muted k-small",
				text: `${suite.name} › ${testCase.name} ›`,
			}),
			nameInput(step, t("Step name")),
			el("span", { class: "k-spacer" }),
			...extra,
			askFirst(iconButton("trash", t("Delete")), t("Delete the step?"), () => {
				testCase.steps = testCase.steps.filter((each) => each !== step);
				save();
				select({ suiteId: suite.id, caseId: testCase.id });
			}),
		]);
	}

	/** A script's editor, and a notice of what in it Kalem cannot run. */
	function scriptEditor(holder, label) {
		const problems = el("div", { class: "k-notice warn soap-script-problems" });
		const check = () => {
			const found = scriptProblems(holder.script ?? "", t);
			problems.hidden = found.length === 0;
			problems.replaceChildren(icon("alert"), el("span", { text: found.join(" · ") }));
		};
		let timer;
		const editor = codeEditor(
			holder.script,
			(value) => {
				holder.script = value;
				save();
				clearTimeout(timer);
				timer = setTimeout(check, 400);
			},
			label,
			highlightGroovy,
		);
		check();
		return { editor, problems };
	}

	function assertionCard(step, assertion, render) {
		const on = el("input", { type: "checkbox", "aria-label": t("Enabled") });
		on.checked = assertion.on !== false;
		on.addEventListener("change", () => {
			assertion.on = on.checked;
			save();
		});
		const set = (key) => (value) => {
			assertion[key] = value;
			save();
		};
		const fields = [];
		if (assertion.type === "contains" || assertion.type === "notContains") {
			const ignore = el("input", { type: "checkbox" });
			ignore.checked = assertion.ignoreCase === true;
			ignore.addEventListener("change", () => {
				assertion.ignoreCase = ignore.checked;
				save();
			});
			fields.push(
				field(
					t("Content"),
					textInput(assertion.token, set("token"), { "aria-label": t("Content") }),
				),
				el("label", { class: "k-check" }, [ignore, el("span", { text: t("Ignore case") })]),
			);
		} else if (assertion.type === "xpath") {
			const expression = el("textarea", {
				class: "k-textarea k-mono soap-xpath",
				spellcheck: "false",
				placeholder: "//ns1:AddResult",
				"aria-label": t("XPath"),
			});
			expression.value = assertion.expression ?? "";
			expression.addEventListener("input", () => set("expression")(expression.value));
			const last = results.get(step.id)?.response?.body;
			const declare = button(
				t("Declare"),
				() => {
					const lines = declarations(last);
					if (lines === "") return;
					expression.value = `${lines}\n${expression.value.replace(/declare\s+namespace[^;]*;\s*/g, "")}`;
					set("expression")(expression.value);
				},
				{ title: t("Adds the last response's namespaces") },
			);
			declare.disabled = !last;
			fields.push(
				field(t("XPath"), expression),
				el("div", { class: "soap-assert-tools" }, [
					declare,
					el("span", {
						class: "k-muted k-small",
						text: t("A default namespace is ns1, ns2… in the order it appears."),
					}),
				]),
				field(
					t("Expected"),
					textInput(assertion.expected, set("expected"), { "aria-label": t("Expected") }),
				),
			);
		} else if (assertion.type === "status") {
			fields.push(
				field(
					t("Valid codes"),
					textInput(assertion.codes, set("codes"), {
						placeholder: "200, 201",
						"aria-label": t("Valid codes"),
					}),
				),
			);
		} else if (assertion.type === "sla") {
			fields.push(
				field(
					t("At most (ms)"),
					textInput(String(assertion.ms ?? ""), set("ms"), { "aria-label": t("At most (ms)") }),
				),
			);
		} else if (assertion.type === "script") {
			const { editor, problems } = scriptEditor(assertion, t("Script assertion"));
			fields.push(
				el("p", {
					class: "k-muted k-small",
					text: t("It fails when an assert fails. log, context and messageExchange are here as in SoapUI."),
				}),
				el("div", { class: "soap-assert-script" }, [editor]),
				problems,
			);
		}
		const result = results.get(step.id)?.assertions?.find((each) => each.id === assertion.id);
		return el("div", { class: "soap-assert-card", "data-assertion": assertion.type }, [
			el("div", { class: "soap-assert-head" }, [
				on,
				el("strong", { text: t(ASSERTION_LABELS[assertion.type]) }),
				el("span", { class: "k-spacer" }),
				result
					? el("span", {
							class: `k-badge ${result.status === "pass" ? "ok" : "error"}`,
							text: t(result.status === "pass" ? "Passed" : "Failed"),
						})
					: null,
				iconButton("close", t("Remove"), () => {
					step.assertions = step.assertions.filter((each) => each !== assertion);
					save();
					render();
				}),
			]),
			...fields,
		]);
	}

	function assertionsEditor(step) {
		const box = el("div", { class: "soap-pad soap-asserts" });
		const render = () => {
			const kind = el(
				"select",
				{ class: "k-select", "aria-label": t("Assertion to add") },
				ASSERTION_TYPES.map((type) =>
					el("option", { value: type, text: t(ASSERTION_LABELS[type]) }),
				),
			);
			box.replaceChildren(
				el("div", { class: "soap-assert-add" }, [
					kind,
					button(
						t("Add assertion"),
						() => {
							step.assertions = [...(step.assertions ?? []), defaultAssertion(kind.value)];
							save();
							render();
							drawStepTabs();
						},
						{ kind: "small", iconName: "plus" },
					),
				]),
				...((step.assertions ?? []).length === 0
					? [
							el("p", {
								class: "k-muted k-small",
								text: t("No assertions: the step passes when it gets an answer."),
							}),
						]
					: step.assertions.map((each) => assertionCard(step, each, render))),
			);
		};
		render();
		return box;
	}

	let drawStepTabs = () => {};
	let redrawKey = () => {};

	/** A response node's actions in a step's result: assert its value, or pass it on as a property. */
	function treeActions(step, node) {
		const actions = [];
		if (node.leaf)
			actions.push(
				{
					label: t("Assert this value"),
					short: t("Assert"),
					icon: "check",
					run: (info) => {
						step.assertions = [
							...(step.assertions ?? []),
							{ ...defaultAssertion("xpath"), expression: info.xpath, expected: info.value },
						];
						save();
						stepTab = "assertions";
						draw();
					},
				},
				{
					label: t("Transfer to a property"),
					short: t("Transfer"),
					icon: "download",
					run: (info) => {
						const { testCase } = find();
						if (!testCase) return;
						const at = testCase.steps.indexOf(step);
						const transfer = {
							id: newId(),
							source: step.id,
							expression: info.xpath,
							target: "TestCase",
							property: info.name,
						};
						const next = testCase.steps[at + 1];
						if (next?.type === "transfer") next.transfers.push(transfer);
						else {
							const added = {
								id: newId(),
								type: "transfer",
								name: uniqueName(t("Transfer {name}").replace("{name}", info.name), testCase.steps),
								transfers: [transfer],
							};
							testCase.steps.splice(at + 1, 0, added);
						}
						save();
						select({ suiteId: selected.suiteId, caseId: testCase.id, stepId: testCase.steps[at + 1].id });
					},
				},
			);
		actions.push({
			label: t("Copy XPath"),
			short: "XPath",
			run: (info) => void navigator.clipboard.writeText(info.xpath).catch(() => {}),
		});
		return actions;
	}

	function resultPane(step) {
		const head = el("div", { class: "soap-response-head" });
		const tabs = el("div", { class: "k-tabs", role: "tablist" });
		const body = el("div", { class: "soap-pane-body k-scroll" });
		const draw_ = () => {
			const result = results.get(step.id);
			tabs.hidden = true;
			if (run?.active === step.id) {
				head.replaceChildren(
					el("span", { class: "k-spinner" }),
					el("span", { class: "k-muted", text: t("Running") }),
				);
				body.replaceChildren();
				return;
			}
			if (!result) {
				head.replaceChildren(el("span", { class: "k-section-title", text: t("Result") }));
				body.replaceChildren(
					el("div", { class: "k-empty" }, [
						el("span", { class: "k-empty-icon" }, [icon("play")]),
						el("strong", { text: t("Run the step") }),
						el("p", { text: t("Its response and its assertions' results show here.") }),
					]),
				);
				return;
			}
			const verdict = el("span", {
				class: `k-badge ${dotKind(result.status) || ""} soap-test-verdict`,
				text: t(
					result.status === "pass"
						? "Passed"
						: result.status === "error"
							? "Request failed"
							: result.status === "fail"
								? "Failed"
								: "Skipped",
				),
			});
			if (!result.response) {
				head.replaceChildren(verdict);
				body.replaceChildren(
					el("div", { class: "soap-pad" }, [
						el("div", { class: `k-notice ${result.status === "skip" ? "" : "error"}` }, [
							icon("alert"),
							el("span", { text: result.message ?? "" }),
						]),
					]),
				);
				return;
			}
			const { response } = result;
			head.replaceChildren(
				verdict,
				el("span", {
					class: `k-badge ${response.status < 400 ? "ok" : "error"} soap-status`,
					text: `${response.status} ${response.statusText}`.trim(),
				}),
				el("span", { class: "soap-metric" }, [
					el("span", { class: "k-muted", text: `${t("Time")} ` }),
					el("strong", { text: `${response.time} ms` }),
				]),
				el("span", { class: "soap-metric" }, [
					el("span", { class: "k-muted", text: `${t("Size")} ` }),
					el("strong", { text: formatSize(response.size) }),
				]),
			);
			tabs.hidden = false;
			const failed = (result.assertions ?? []).filter((each) => each.status === "fail").length;
			tabs.replaceChildren(
				...[
					["assertions", t("Assertions"), failed],
					["response", t("Response"), 0],
					["request", t("Request"), 0],
				].map(([id, label, count]) =>
					el(
						"button",
						{
							class: "k-tab",
							role: "tab",
							"aria-selected": String(resultTab === id),
							onclick: () => {
								resultTab = id;
								draw_();
							},
						},
						[
							document.createTextNode(label),
							count > 0 ? el("span", { class: "k-tab-count", text: String(count) }) : null,
						],
					),
				),
			);
			if (resultTab === "assertions") {
				body.replaceChildren(
					el(
						"ul",
						{ class: "k-list soap-assert-results" },
						(result.assertions ?? []).length === 0
							? [el("li", { class: "k-list-item", text: t("No assertions.") })]
							: result.assertions.map((each) =>
									el("li", { class: "k-list-item", "data-status": each.status }, [
										el("span", { class: `k-dot ${dotKind(each.status)}` }),
										el("strong", { text: t(ASSERTION_LABELS[each.type] ?? each.type) }),
										el("span", { class: "k-name k-muted", text: each.message }),
										each.log?.length > 0
											? el("pre", { class: "k-code wrap soap-assert-log", text: each.log.map((one) => one.text).join("\n") })
											: null,
									]),
								),
					),
				);
			} else if (resultTab === "response") {
				let pre = el("pre", { class: "k-code wrap soap-response" });
				if (responseMode === "pretty") renderBody(pre, response.body, "xml");
				else if (responseMode === "raw") pre.textContent = response.body;
				else pre = xmlTree(response.body, { t, actions: (node) => treeActions(step, node) });
				body.replaceChildren(
					...(response.fault
						? [
								el("div", { class: "k-notice error soap-fault" }, [
									icon("alert"),
									el("div", {}, [
										el("strong", { text: response.fault.code || t("SOAP fault") }),
										el("div", { text: response.fault.message }),
									]),
								]),
							]
						: []),
					el("div", { class: "soap-pad soap-pretty-line" }, [
						el(
							"div",
							{ class: "k-segmented" },
							["pretty", "raw", "tree"].map((mode) =>
								el(
									"button",
									{
										type: "button",
										"aria-pressed": String(mode === responseMode),
										onclick: () => {
											responseMode = mode;
											draw_();
										},
									},
									[document.createTextNode(t({ pretty: "Pretty", raw: "Raw", tree: "Tree" }[mode]))],
								),
							),
						),
					]),
					pre,
				);
			} else {
				const pre = el("pre", { class: "k-code wrap soap-response" });
				renderBody(pre, result.request?.envelope ?? "", "xml");
				body.replaceChildren(
					el("div", { class: "soap-pad" }, [
						el("div", { class: "k-mono k-small", text: `POST ${result.request?.endpoint ?? ""}` }),
						el("table", { class: "k-table" }, [
							el(
								"tbody",
								{},
								Object.entries(response.sentHeaders ?? {}).map(([name, value]) =>
									el("tr", {}, [
										el("td", { class: "k-mono soap-header-name", text: name }),
										el("td", { class: "k-mono", text: name === "Authorization" ? "•••" : value }),
									]),
								),
							),
						]),
					]),
					pre,
				);
			}
		};
		draw_();
		redrawResult = draw_;
		return el("section", { class: "soap-pane soap-response-pane" }, [head, tabs, body]);
	}

	function drawRequestStep(suite, testCase, step) {
		const set = (key) => (value) => {
			step[key] = value;
			save();
		};
		const version = el("select", { class: "k-select soap-version", "aria-label": "SOAP" }, [
			el("option", { value: "1.1", text: "SOAP 1.1" }),
			el("option", { value: "1.2", text: "SOAP 1.2" }),
		]);
		version.value = step.version === "1.2" ? "1.2" : "1.1";
		version.addEventListener("change", () => set("version")(version.value));
		const tabs = el("div", { class: "k-tabs", role: "tablist" });
		const body = el("div", { class: "soap-pane-body" });
		const drawBody = () => {
			if (stepTab === "envelope")
				body.replaceChildren(codeEditor(step.envelope, set("envelope"), t("Envelope")));
			else if (stepTab === "headers")
				body.replaceChildren(
					el("div", { class: "soap-pad k-scroll" }, [
						el("p", { class: "k-section-title", text: t("Extra headers") }),
						kvEditor(step.headers, "X-Correlation-Id"),
					]),
				);
			else
				body.replaceChildren(el("div", { class: "k-scroll soap-fill" }, [assertionsEditor(step)]));
		};
		drawStepTabs = () => {
			tabs.replaceChildren(
				...[
					["envelope", t("Envelope")],
					["headers", t("Headers")],
					["assertions", t("Assertions")],
				].map(([id, label]) =>
					el(
						"button",
						{
							class: "k-tab",
							role: "tab",
							"data-tab": id,
							"aria-selected": String(stepTab === id),
							onclick: () => {
								stepTab = id;
								drawStepTabs();
								drawBody();
							},
						},
						[
							document.createTextNode(label),
							id === "assertions"
								? el("span", { class: "k-tab-count", text: String((step.assertions ?? []).length) })
								: null,
						],
					),
				),
			);
		};
		drawStepTabs();
		drawBody();
		step.auth = normalizeAuth(step.auth, step);
		delete step.username;
		delete step.password;
		const key = credentials.button(() =>
			credentials.open({
				detail: step.name,
				targets: [
					{
						id: "own",
						label: t("This step"),
						auth: step.auth,
						hint: t("${properties} work here too, e.g. ${#TestSuite#token}."),
						save: (next) => {
							step.auth = next;
							save(suite);
							showKey();
						},
					},
					...envs.credentialTargets(),
				],
				selected: envs.credentialTarget() ?? "own",
			}),
		);
		const showKey = () => {
			const target = envs.credentialTargets().find((each) => each.id === envs.credentialTarget());
			key.show(target?.auth ?? step.auth, target?.label ?? "");
		};
		showKey();
		redrawKey = showKey;
		return [
			stepToolbar(suite, testCase, step, [
				runButton(t("Run step"), () => void start(suite, { caseId: testCase.id, stepId: step.id })),
			]),
			el("div", { class: "soap-line" }, [
				el("div", { class: "soap-request-line" }, [
					el("div", { class: "k-group" }, [
						version,
						textInput(step.endpoint, set("endpoint"), {
							class: "k-input k-mono",
							placeholder: "https://…/Service",
							"aria-label": t("Endpoint"),
						}),
					]),
					key.box,
				]),
				el("label", { class: "soap-action-field k-mono" }, [
					el("span", { class: "k-muted", text: "SOAPAction" }),
					textInput(step.action, set("action"), {
						class: "k-input k-mono",
						"aria-label": "SOAPAction",
					}),
				]),
			]),
			el("div", { class: "k-split soap-split" }, [
				el("section", { class: "soap-pane" }, [tabs, body]),
				resultPane(step),
			]),
		];
	}

	function lastResultNotice(step) {
		const result = results.get(step.id);
		if (!result) return null;
		return el(
			"div",
			{ class: `k-notice ${result.status === "pass" ? "" : "error"} soap-step-result` },
			[
				el("span", { class: `k-dot ${dotKind(result.status)}` }),
				el("span", { text: result.message || t(result.status === "pass" ? "Passed" : "Failed") }),
			],
		);
	}

	function drawTransferStep(suite, testCase, step) {
		const sources = testCase.steps
			.slice(0, testCase.steps.indexOf(step))
			.filter((each) => each.type === "request" || each.type === "groovy");
		const list = el("div", { class: "soap-transfers" });
		const render = () => {
			list.replaceChildren(
				...step.transfers.map((transfer, index) => {
					const source = el("select", { class: "k-select", "aria-label": t("Source step") }, [
						el("option", { value: "", text: "—" }),
						...sources.map((each) => el("option", { value: each.id, text: each.name })),
					]);
					source.value = transfer.source;
					source.addEventListener("change", () => {
						transfer.source = source.value;
						save();
					});
					const target = el("select", { class: "k-select", "aria-label": t("Target") }, [
						el("option", { value: "TestCase", text: t("Test case property") }),
						el("option", { value: "TestSuite", text: t("Test suite property") }),
						el("option", { value: "Request", text: t("SOAP request (XPath)") }),
					]);
					target.value = transfer.target ?? "TestCase";
					target.addEventListener("change", () => {
						transfer.target = target.value;
						save();
						render();
					});
					const toStep = el("select", { class: "k-select", "aria-label": t("Target step") }, [
						el("option", { value: "", text: "—" }),
						...testCase.steps
							.filter((each) => each.type === "request")
							.map((each) => el("option", { value: each.id, text: each.name })),
					]);
					toStep.value = transfer.targetStep ?? "";
					toStep.addEventListener("change", () => {
						transfer.targetStep = toStep.value;
						save();
					});
					const toPath = el("textarea", {
						class: "k-textarea k-mono soap-xpath",
						spellcheck: "false",
						placeholder: "//ns1:orderId",
						"aria-label": t("Target XPath"),
					});
					toPath.value = transfer.targetPath ?? "";
					toPath.addEventListener("input", () => {
						transfer.targetPath = toPath.value;
						save();
					});
					const expression = el("textarea", {
						class: "k-textarea k-mono soap-xpath",
						spellcheck: "false",
						placeholder: "//ns1:orderId",
						"aria-label": t("XPath"),
					});
					expression.value = transfer.expression ?? "";
					expression.addEventListener("input", () => {
						transfer.expression = expression.value;
						save();
					});
					const done = results.get(step.id)?.transfers?.[index];
					return el("div", { class: "soap-assert-card", "data-transfer": String(index) }, [
						el("div", { class: "soap-assert-head" }, [
							el("strong", { text: `${t("Transfer")} ${index + 1}` }),
							el("span", { class: "k-spacer" }),
							done ? el("span", { class: "k-badge ok k-mono", text: done.value }) : null,
							iconButton("close", t("Remove"), () => {
								step.transfers.splice(index, 1);
								save();
								render();
							}),
						]),
						el("div", { class: "soap-transfer-grid" }, [
							field(t("Source step"), source),
							field(t("XPath"), expression),
							field(t("Target"), target),
							...(transfer.target === "Request"
								? [field(t("Target step"), toStep), field(t("Target XPath"), toPath)]
								: [
										field(
											t("Property"),
											textInput(
												transfer.property,
												(value) => {
													transfer.property = value;
													save();
												},
												{ "aria-label": t("Property") },
											),
										),
									]),
						]),
					]);
				}),
			);
		};
		render();
		return [
			stepToolbar(suite, testCase, step),
			el("div", { class: "k-scroll k-grow soap-test-body" }, [
				lastResultNotice(step),
				section(
					t("Transfers"),
					[
						el("p", {
							class: "k-muted k-small",
							text: t(
								"Takes a value from an earlier request's response with an XPath, or a Groovy script's result, and sets a property, for the steps after it to use as ${name}, or writes it into a later request.",
							),
						}),
						sources.length === 0
							? el("div", { class: "k-notice warn" }, [
									icon("alert"),
									el("span", {
										text: t("There is no SOAP request or Groovy script before this step to take a value from."),
									}),
								])
							: null,
						list,
					],
					[
						button(
							t("Add transfer"),
							() => {
								step.transfers.push({
									id: newId(),
									source: sources.at(-1)?.id ?? "",
									expression: "",
									target: "TestCase",
									property: "",
								});
								save();
								render();
							},
							{ iconName: "plus" },
						),
					],
				),
			]),
		];
	}

	function scriptResultPane(step) {
		const head = el("div", { class: "soap-response-head" });
		const body = el("div", { class: "soap-pane-body k-scroll" });
		const draw_ = () => {
			const result = results.get(step.id);
			if (run?.active === step.id) {
				head.replaceChildren(
					el("span", { class: "k-spinner" }),
					el("span", { class: "k-muted", text: t("Running") }),
				);
				body.replaceChildren();
				return;
			}
			if (!result) {
				head.replaceChildren(el("span", { class: "k-section-title", text: t("Result") }));
				body.replaceChildren(
					el("div", { class: "k-empty" }, [
						el("span", { class: "k-empty-icon" }, [icon("play")]),
						el("strong", { text: t("Run the step") }),
						el("p", { text: t("What it returns, the properties it sets and its log show here.") }),
					]),
				);
				return;
			}
			const passed = result.status === "pass";
			head.replaceChildren(
				el("span", {
					class: `k-badge ${dotKind(result.status)} soap-test-verdict`,
					text: t(passed ? "Passed" : result.status === "skip" ? "Skipped" : "Failed"),
				}),
				el("span", { class: "soap-metric k-muted k-small", text: result.time === undefined ? "" : `${result.time} ms` }),
			);
			const part = (title, content) =>
				el("div", { class: "soap-script-part" }, [el("p", { class: "k-section-title", text: title }), content]);
			body.replaceChildren(
				el("div", { class: "soap-pad soap-script-result" }, [
					passed
						? null
						: el("div", { class: `k-notice ${result.status === "skip" ? "" : "error"}` }, [
								icon("alert"),
								el("span", { text: result.message ?? "" }),
							]),
					result.result
						? part(
								`\${${step.name}#result}`,
								el("pre", { class: "k-code wrap", "data-part": "result", text: result.result }),
							)
						: null,
					result.sets?.length > 0
						? part(
								t("Properties it set"),
								el("table", { class: "k-table", "data-part": "sets" }, [
									el(
										"tbody",
										{},
										result.sets.map((each) =>
											el("tr", {}, [
												el("td", { class: "k-mono soap-header-name", text: `${each.target} › ${each.property}` }),
												el("td", { class: "k-mono", text: each.value }),
											]),
										),
									),
								]),
							)
						: null,
					result.log?.length > 0
						? part(
								t("Log"),
								el(
									"pre",
									{ class: "k-code wrap", "data-part": "log" },
									result.log.map((each) =>
										el("div", { class: ["error", "fatal"].includes(each.level) ? "soap-bad" : "", text: each.text }),
									),
								),
							)
						: null,
				]),
			);
		};
		draw_();
		redrawResult = draw_;
		return el("section", { class: "soap-pane soap-response-pane" }, [head, body]);
	}

	function drawScriptStep(suite, testCase, step) {
		const { editor, problems } = scriptEditor(step, t("Groovy script"));
		return [
			stepToolbar(suite, testCase, step, [
				runButton(t("Run step"), () => void start(suite, { caseId: testCase.id, stepId: step.id })),
			]),
			el("div", { class: "k-split soap-split" }, [
				el("section", { class: "soap-pane" }, [
					el("p", {
						class: "k-muted k-small soap-script-hint",
						text: t(
							"log, context and testRunner are here as in SoapUI. Later steps use what it returns as ${name#result}.",
						).replace("name#", () => `${step.name}#`),
					}),
					el("div", { class: "soap-pane-body" }, [editor]),
					problems,
				]),
				scriptResultPane(step),
			]),
		];
	}

	function drawDelayStep(suite, testCase, step) {
		return [
			stepToolbar(suite, testCase, step),
			el("div", { class: "k-scroll k-grow soap-test-body" }, [
				lastResultNotice(step),
				el("div", { class: "soap-pad soap-auth" }, [
					field(
						t("Wait (ms)"),
						textInput(
							String(step.ms ?? ""),
							(value) => {
								step.ms = value;
								save();
							},
							{ "aria-label": t("Wait (ms)"), inputmode: "numeric" },
						),
					),
				]),
			]),
		];
	}

	// --- The page --------------------------------------------------------------------------

	let lastShown = "";
	function drawMain() {
		redrawResult = null;
		redrawKey = () => {};
		const { suite, testCase, step } = find();
		const banner = notice
			? el("div", { class: "soap-pad" }, [
					el("div", { class: "k-notice error" }, [icon("alert"), el("span", { text: notice })]),
				])
			: null;
		let content;
		if (step) {
			content =
				step.type === "transfer"
					? drawTransferStep(suite, testCase, step)
					: step.type === "groovy"
						? drawScriptStep(suite, testCase, step)
						: step.type === "delay"
						? drawDelayStep(suite, testCase, step)
						: drawRequestStep(suite, testCase, step);
		} else if (testCase) content = drawCase(suite, testCase);
		else if (suite) content = drawSuite(suite);
		else {
			content = [
				el("div", { class: "k-empty" }, [
					el("span", { class: "k-empty-icon" }, [icon("check")]),
					el("strong", { text: t("Pick a test suite") }),
					el("p", {
						text: t(
							"A suite holds test cases; each runs its steps in order, checks their responses with assertions and passes values on with property transfers.",
						),
					}),
				]),
			];
		}
		const shown = [selected?.suiteId, selected?.caseId, selected?.stepId].join("/");
		const fill = () => main.replaceChildren(...[banner, ...content].filter(Boolean));
		if (shown === lastShown) keepScroll(main, ".soap-test-body", fill);
		else fill();
		lastShown = shown;
	}

	function draw() {
		drawSide();
		drawMain();
	}

	// --- Add to test case ------------------------------------------------------------------

	/** SoapUI's "Add to TestCase": the request goes into a suite's case, new or not. */
	function addToCase(step, { suiteName, caseName }) {
		const NEW = "";
		const suiteSelect = el("select", { class: "k-select", "aria-label": t("Test suite") });
		const caseSelect = el("select", { class: "k-select", "aria-label": t("Test case") });
		const suiteNew = textInput(suiteName, () => {}, { "aria-label": t("New test suite's name") });
		const caseNew = textInput(caseName, () => {}, { "aria-label": t("New test case's name") });
		const stepName = textInput(step.name, () => {}, { "aria-label": t("Step name") });
		const fillCases = () => {
			const suite = suites.find((each) => each.id === suiteSelect.value);
			caseSelect.replaceChildren(
				...(suite?.cases ?? []).map((each) => el("option", { value: each.id, text: each.name })),
				el("option", { value: NEW, text: t("New test case…") }),
			);
			const fallback =
				suite?.cases.find((each) => each.id === selected?.caseId) ?? suite?.cases.at(-1);
			caseSelect.value = fallback?.id ?? NEW;
			suiteNew.closest(".soap-field")?.toggleAttribute("hidden", suiteSelect.value !== NEW);
			caseNew.closest(".soap-field")?.toggleAttribute("hidden", caseSelect.value !== NEW);
		};
		suiteSelect.replaceChildren(
			...suites.map((each) => el("option", { value: each.id, text: each.name })),
			el("option", { value: NEW, text: t("New test suite…") }),
		);
		suiteSelect.value =
			suites.find((each) => each.id === selected?.suiteId)?.id ?? suites.at(-1)?.id ?? NEW;
		suiteSelect.addEventListener("change", fillCases);
		caseSelect.addEventListener("change", () =>
			caseNew.closest(".soap-field")?.toggleAttribute("hidden", caseSelect.value !== NEW),
		);
		const add = el("button", { class: "k-button primary" }, [document.createTextNode(t("Add"))]);
		add.addEventListener("click", () => {
			let suite = suites.find((each) => each.id === suiteSelect.value);
			if (!suite) {
				suite = newSuite(suiteNew.value.trim());
				suites.push(suite);
			}
			let testCase = suite.cases.find((each) => each.id === caseSelect.value);
			if (!testCase) {
				testCase = newCase(suite, caseNew.value.trim());
				suite.cases.push(testCase);
			}
			const added = {
				...step,
				id: newId(),
				name: uniqueName(stepName.value.trim() || step.name, testCase.steps),
			};
			testCase.steps.push(added);
			collapsed.delete(suite.id);
			collapsed.delete(testCase.id);
			save(suite);
			dialog.close();
			selected = { suiteId: suite.id, caseId: testCase.id, stepId: added.id };
			onSelect(selected);
			stepTab = "assertions";
			reveal();
		});
		dialog.replaceChildren(
			el("header", { class: "soap-dialog-head" }, [
				el("strong", { text: t("Add to test case") }),
				el("span", {
					class: "k-muted k-small",
					text: t("The request, as it is now, becomes a step of the test case."),
				}),
			]),
			el("div", { class: "soap-pad soap-add-body" }, [
				field(t("Test suite"), suiteSelect),
				field(t("New test suite's name"), suiteNew),
				field(t("Test case"), caseSelect),
				field(t("New test case's name"), caseNew),
				field(t("Step name"), stepName),
			]),
			el("footer", { class: "soap-dialog-foot" }, [
				el("button", { class: "k-button ghost", onclick: () => dialog.close() }, [
					document.createTextNode(t("Cancel")),
				]),
				add,
			]),
		);
		fillCases();
		if (!dialog.open) dialog.showModal();
		stepName.focus();
	}

	return {
		side,
		main,
		dialogs: [dialog, sharing.dialog],
		takeFile: sharing.take,
		draw,
		addToCase,
		flush,
		environmentChanged: () => redrawKey(),
		/** Shows the suites as kept after a project came in. */
		show(next, suiteId) {
			suites = next;
			unsaved.clear();
			selected = suiteId === null ? null : { suiteId };
			fold();
			onSelect(selected);
			reveal();
		},
		projects: () => new Set(suites.map((each) => each.project).filter(Boolean)),
		async load(at = null) {
			suites = await kalem.call("suites");
			selected = at;
			if (find().suite === null) selected = null;
			fold();
		},
	};
}
