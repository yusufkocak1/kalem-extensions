/** The windows that give a test case to someone else and patch one's own with what comes back. */

import { fillCounts as fill } from "./plural.js";
import { compareCases, findCase, findSuite, newCaseFrom, patchCase, readCases, shown, withNewIds, writeCases } from "./case-file.js";
import { el, icon } from "./highlight.js";

const PARTS = {
	name: "Name",
	disabled: "Turned off",
	stopOnFailure: "Stop on failure",
	links: "Links",
	method: "Method",
	url: "Address",
	endpoint: "Endpoint",
	action: "SOAPAction",
	version: "SOAP version",
	envelope: "Envelope",
	headers: "Headers",
	body: "Body",
	auth: "Auth",
	script: "Groovy script",
	ms: "Wait (ms)",
	assertion: "Assertion",
	transfer: "Transfer",
	property: "Property",
	suiteProperty: "Suite property",
	step: "Step",
	order: "Order of the steps",
};
const STATES = {
	yours: ["Only yours differs", "The sender did not change this since the test case was last shared, so yours stays unless you choose it."],
	both: ["Changed on both sides", "You and the sender both changed this. Choose it to take the sender's."],
};
const MAX_LINES = 30;

/** A changed value as lines to read; a password in it as dots. */
function linesOf(part, value) {
	if (value === undefined || value === null || value === "") return [];
	const rows = (items) => items.map((row) => `${row.on === false ? "# " : ""}${row.key}: ${row.value}`);
	if (part === "order") return value.map((name, index) => `${index + 1}. ${name}`);
	if (part === "links") return value.map((link) => [link.key, link.title, link.url].filter(Boolean).join(" "));
	if (part === "headers") return rows(value);
	if (part === "property" || part === "suiteProperty") return rows([value]);
	if (part === "auth") return [value.type, value.username, value.key, value.password || value.token || value.value ? "•••" : ""].filter(Boolean);
	if (part === "body") return value.mode === "form" ? rows(value.form ?? []) : value.mode === "none" ? [] : [value.mode, ...String(value.text).split("\n")];
	if (part === "assertion") {
		const { id: _id, type, on, ...rest } = value;
		return [`${on === false ? "# " : ""}${type}`, ...Object.entries(rest).filter(([, each]) => each !== "" && each !== false).flatMap(([key, each]) => `${key}: ${each}`.split("\n"))];
	}
	if (part === "transfer") return [`${value.expression || "…"} → ${value.target === "Request" ? value.targetPath : value.property}`];
	if (part === "step") return [value.type === "request" ? [value.method, value.url ?? value.endpoint].filter(Boolean).join(" ") : value.type === "groovy" ? value.script : value.type === "delay" ? `${value.ms} ms` : (value.transfers ?? []).flatMap((each) => linesOf("transfer", each)).join("\n")].join("\n").split("\n");
	return String(value).split("\n");
}

/** The lines two values do not share, past the ones they start and end with. */
function differing(from, to) {
	let start = 0;
	while (start < from.length && start < to.length && from[start] === to[start]) start += 1;
	let end = 0;
	while (end < from.length - start && end < to.length - start && from[from.length - 1 - end] === to[to.length - 1 - end]) end += 1;
	return [from.slice(start, from.length - end), to.slice(start, to.length - end)];
}

/**
 * `suites()` are those here; `newSuite(name)` adds one; `done(suites, at)` keeps and shows what changed.
 * `kalem.call("saveCaseFile", { name, text })` writes a file and gives where, or null when it was cancelled.
 */
export function createSharing({ kalem, t, client, types, newId, suites, newSuite, uniqueName, done }) {
	const dialog = el("dialog", { class: "share-dialog" });
	const button = (label, onclick, kind = "") => el("button", { type: "button", class: `k-button ${kind}`, onclick }, [document.createTextNode(label)]);
	const notice = (kind, text) => el("div", { class: `k-notice ${kind}`, role: kind === "error" ? "alert" : "status" }, [icon(kind === "ok" ? "check" : "alert"), el("span", { text })]);
	const check = (label, checked, onchange, props = {}) => {
		const box = el("input", { type: "checkbox", ...props });
		box.checked = checked;
		box.addEventListener("change", () => onchange(box.checked));
		return el("label", { class: "share-check" }, [box, el("span", { text: label })]);
	};
	const frame = (title, detail, body, foot) => {
		dialog.replaceChildren(
			el("header", { class: "share-head" }, [el("strong", { text: title }), el("span", { class: "k-muted k-small", text: detail })]),
			el("div", { class: "share-body k-scroll" }, body),
			el("footer", { class: "share-foot" }, foot),
		);
		if (!dialog.open) dialog.showModal();
	};

	// --- Giving ----------------------------------------------------------------------------

	function share(suite, testCase = null) {
		const cases = testCase ? [testCase] : suite.cases;
		const name = testCase?.name ?? suite.name;
		let secrets = false;
		const told = el("div", { class: "share-told" });
		const about = el("p", { class: "k-muted k-small" });
		const written = () => writeCases(client, suite, cases, { secrets });
		const describe = () => {
			const { hidden } = written();
			about.textContent = secrets
				? t("The passwords and tokens go into the file as they are. Give it only to someone who may have them.")
				: hidden === 0
					? t("There is no password or token in its settings. What is written in a body or a script goes as it is.")
					: fill(t("Passwords and tokens stay out ({n}): the other side fills in its own. What is written in a body or a script goes as it is."), { n: hidden });
		};
		const say = (kind, text) => told.replaceChildren(notice(kind, text));
		const save = button(
			t("Save to a folder…"),
			async () => {
				save.disabled = true;
				try {
					const path = await kalem.call("saveCaseFile", { name, text: written().text });
					if (path !== null) say("ok", fill(t("Saved: {path}"), { path }));
				} catch (error) {
					say("error", error.message);
				} finally {
					save.disabled = false;
				}
			},
			"primary",
		);
		const copy = button(t("Copy"), async () => {
			try {
				await navigator.clipboard.writeText(written().text);
				say("ok", t("Copied. The other side pastes it into Import."));
			} catch (error) {
				say("error", error.message);
			}
		});
		describe();
		frame(
			fill(t("Share “{name}”"), { name }),
			testCase ? fill(t("Test case, {n} steps"), { n: testCase.steps.length }) : fill(t("Test suite, {n} test cases"), { n: cases.length }),
			[
				el("p", { text: t("The other side opens the file with Import. If the test case is there already, only the differences come, each to be taken or left.") }),
				check(t("With passwords and tokens"), false, (checked) => {
					secrets = checked;
					describe();
				}),
				about,
				told,
			],
			[button(t("Close"), () => dialog.close(), "ghost"), copy, save],
		);
	}

	// --- Taking ----------------------------------------------------------------------------

	function changeRow(change, chosen, redraw) {
		const box = el("input", { type: "checkbox", "data-change": change.id });
		box.checked = chosen.has(change.id);
		box.addEventListener("change", () => {
			if (box.checked) chosen.add(change.id);
			else chosen.delete(change.id);
			redraw();
		});
		const what = PARTS[change.part] ? t(PARTS[change.part]) : change.part;
		const [removed, added] = differing(linesOf(change.part, shown(change.part, change.from)), linesOf(change.part, shown(change.part, change.to)));
		const lines = (items, sign) => [
			...items.slice(0, MAX_LINES).map((text) => el("div", { class: `share-line ${sign === "+" ? "added" : "removed"}`, text: `${sign} ${text}` })),
			...(items.length > MAX_LINES ? [el("div", { class: "k-muted k-small", text: fill(t("{n} more lines"), { n: items.length - MAX_LINES }) })] : []),
		];
		const state = STATES[change.state];
		const name = change.part === "name" || change.name === change.step ? "" : change.name;
		return el("li", { class: "share-change", "data-state": change.state, "data-part": change.part, "data-kind": change.kind }, [
			el("label", { class: "share-change-head" }, [
				box,
				el("span", { class: `k-badge ${{ add: "ok", remove: "error" }[change.kind] ?? ""}`, text: t({ add: "Added", remove: "Removed" }[change.kind] ?? "Changed") }),
				el("strong", { text: name ? `${what}: ${name}` : what }),
				state ? el("span", { class: "k-badge warn", text: t(state[0]), title: t(state[1]) }) : null,
			]),
			removed.length + added.length > 0 ? el("div", { class: "share-lines k-mono" }, [...lines(removed, "−"), ...lines(added, "+")]) : null,
		]);
	}

	function changeList(entry, redraw) {
		const { changes } = entry.compared;
		if (changes.length === 0) return [notice("ok", t("Yours is the same: there is nothing to change."))];
		const groups = new Map();
		for (const change of changes) groups.set(change.step ?? "", [...(groups.get(change.step ?? "") ?? []), change]);
		return [...groups].map(([step, items]) =>
			el("section", { class: "share-group", "data-group": step }, [
				el("p", { class: "k-section-title", text: step === "" ? t("Test case") : step }),
				el("ul", {}, items.map((change) => changeRow(change, entry.chosen, redraw))),
			]),
		);
	}

	function take(text) {
		let file;
		try {
			file = readCases(text, client, types);
		} catch (error) {
			frame(t("Import a test case"), "", [notice("error", t(error.message))], [button(t("Close"), () => dialog.close(), "ghost")]);
			return;
		}
		const all = suites();
		const entries = file.cases.map((incoming) => {
			const found = findCase(all, file, incoming);
			const entry = { incoming, mode: found ? "patch" : "new", ...found };
			aim(entry);
			return entry;
		});
		/** Compares with the test case the file's goes over; the sender's changes are chosen. */
		function aim(entry) {
			if (entry.mode !== "patch") return;
			entry.compared = compareCases(file, entry.incoming, entry.suite, entry.testCase);
			entry.chosen = new Set(entry.compared.changes.filter((each) => each.state === "take").map((each) => each.id));
		}
		const body = el("div", { class: "share-cases" });
		const apply = button("", () => void run(), "primary");
		const home = findSuite(all, file);
		const label = () => {
			const chosen = entries.reduce((n, each) => n + (each.mode === "patch" ? each.chosen.size : 0), 0);
			const added = entries.filter((each) => each.mode === "new").length;
			apply.disabled = chosen + added === 0;
			apply.textContent =
				added === 0 ? fill(t("Apply {n} changes"), { n: chosen }) : chosen === 0 ? fill(t("Add {n} test cases"), { n: added }) : fill(t("Apply {n} changes, add {m} test cases"), { n: chosen, m: added });
		};
		const targetOf = (entry) => {
			const select = el("select", { class: "k-select", "aria-label": t("What to do with it") }, [
				...all.flatMap((suite, at) => suite.cases.map((each, index) => el("option", { value: `${at}/${index}`, text: fill(t("Patch {name}"), { name: `${suite.name} › ${each.name}` }) }))),
				el("option", { value: "new", text: t("Add as a new test case") }),
				el("option", { value: "skip", text: t("Leave it out") }),
			]);
			select.value = entry.mode === "patch" ? `${all.indexOf(entry.suite)}/${entry.suite.cases.indexOf(entry.testCase)}` : entry.mode;
			select.addEventListener("change", () => {
				if (["new", "skip"].includes(select.value)) entry.mode = select.value;
				else {
					const [suite, testCase] = select.value.split("/").map(Number);
					Object.assign(entry, { mode: "patch", suite: all[suite], testCase: all[suite].cases[testCase] });
				}
				aim(entry);
				draw();
			});
			return select;
		};
		function draw() {
			body.replaceChildren(
				...entries.map((entry) =>
					el("section", { class: "share-case", "data-case": entry.incoming.name }, [
						el("div", { class: "share-case-head" }, [
							el("strong", { text: entry.incoming.name }),
							el("span", { class: "k-muted k-small", text: fill(t("{n} steps"), { n: entry.incoming.steps.length }) }),
							el("span", { class: "k-spacer" }),
							targetOf(entry),
						]),
						...(entry.mode === "patch"
							? changeList(entry, label)
							: entry.mode === "new"
								? [el("p", { class: "k-muted k-small", text: fill(t(home ? "It goes into the test suite “{name}”." : "It goes into a new test suite, “{name}”."), { name: (home ?? file.suite).name }) })]
								: []),
					]),
				),
			);
			label();
		}
		async function run() {
			const touched = new Set();
			let at = null;
			let suite = home;
			for (const entry of entries) {
				if (entry.mode === "patch" && entry.chosen.size > 0) {
					// An earlier entry can have changed the same test case.
					const index = entry.suite.cases.findIndex((each) => each.id === entry.testCase.id);
					entry.suite.cases[index] = patchCase(file, entry.compared, entry.chosen, entry.suite, entry.suite.cases[index]);
					touched.add(entry.suite);
					at ??= { suiteId: entry.suite.id, caseId: entry.testCase.id };
				}
				if (entry.mode === "new") {
					if (suite === null) {
						suite = newSuite(file.suite.name);
						if (file.suite.id !== "" && !suites().some((each) => each.id === file.suite.id)) suite.id = file.suite.id;
					}
					const known = suites().some((each) => each.cases.some((one) => one.id === entry.incoming.id));
					const added = newCaseFrom(file, known ? withNewIds(entry.incoming, newId) : entry.incoming, suite);
					added.name = uniqueName(added.name, suite.cases);
					suite.cases.push(added);
					touched.add(suite);
					at ??= { suiteId: suite.id, caseId: added.id };
				}
			}
			dialog.close();
			done([...touched], at);
		}
		draw();
		frame(
			t("Import a test case"),
			t("The sender's changes are chosen; what only you changed stays as it is. Passwords and tokens stay your own."),
			[...(entries.some((each) => each.incoming.steps.some((step) => step.type === "groovy")) ? [notice("warn", t("It has Groovy scripts, which run when you run the test case: take them only from someone you trust."))] : []), body],
			[button(t("Cancel"), () => dialog.close(), "ghost"), apply],
		);
	}

	return { dialog, share, take };
}
