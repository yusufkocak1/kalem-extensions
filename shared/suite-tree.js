/** The test suites' list: groups, drag and drop, a filter, and what ties a suite to Jira, Confluence and the assistant. */
import { askFirst } from "./confirm.js";
import { el, icon, keepScroll } from "./highlight.js";
import { fillCounts } from "./plural.js";
import { childrenOf, groupOf, inOrder, isWithin, lineOf, moveGroup, pathOf, place, removeGroup, suitesWithin } from "./suite-groups.js";
import { addLink, linkFromText, linkName, linksOf, sameLink } from "./suite-links.js";

const FILTER_FROM = 8;
const MAX_INDENT = 6;

/**
 * `model` has the suites, `selected`, `collapsed` and `results` as they are now, and keeps what changes:
 * `save(suite)`, `saveOrder()`, `saveGroups()`. `css` starts the class names of the client's own style.
 */
export function createSuiteTree({ kalem, t, css, model, words, statusDot, stepGlyph, uniqueName, newSuite, newId, run, openImport, onError }) {
	let groups = [];
	let canPick = false;
	let canRefer = false;
	let filter = "";
	/** The row being dragged, as `{ kind, group | suite, testCase, step }`. */
	let dragged = null;
	let linking = null;
	const nodes = new WeakMap();

	const iconButton = (name, label, onclick) =>
		el("button", { type: "button", class: "k-button ghost icon small", title: label, "aria-label": label, onclick: (event) => (event.stopPropagation(), onclick?.(event)) }, [icon(name)]);
	const select = (next) => model.select(next);
	const fold = (text) => String(text ?? "").toLocaleLowerCase(kalem.language);

	// --- Groups ----------------------------------------------------------------------------

	const groupIn = (id) => groups.find((each) => each.id === id) ?? null;
	/** The group what is selected is in, for what is made next. */
	const currentGroup = () => (model.selected?.groupId ? (groupIn(model.selected.groupId)?.id ?? null) : groupOf(groups, model.suites.find((each) => each.id === model.selected?.suiteId)));
	/** Opens the groups around a suite or a group, so that it is in sight. */
	function reveal(id) {
		for (const group of lineOf(groups, id)) {
			if (!group.closed) continue;
			group.closed = false;
			model.saveGroups();
		}
	}
	function addGroup(parent) {
		const group = { id: newId(), name: uniqueName(t("New group"), groups), parent, closed: false };
		groups.push(group);
		if (parent !== null) reveal(parent);
		model.saveGroups();
		return group;
	}
	function openNewGroup(group) {
		select({ groupId: group.id });
		const name = model.main.querySelector(`.${css}-test-name`);
		name?.focus();
		name?.select();
	}
	function putIn(suite, id, beside) {
		if (id === null) delete suite.group;
		else suite.group = id;
		model.suites = place(model.suites, suite, beside);
		model.save(suite);
		model.saveOrder();
	}

	// --- Moving ----------------------------------------------------------------------------

	function moveCase(from, testCase, to, beside) {
		from.cases = from.cases.filter((each) => each !== testCase);
		if (from !== to) testCase.name = uniqueName(testCase.name, to.cases);
		to.cases = place(to.cases, testCase, beside);
		model.save(from);
		model.save(to);
		if (model.selected?.caseId === testCase.id) model.selected = { ...model.selected, suiteId: to.id };
	}
	function moveStep({ suite, testCase, step }, to, beside) {
		if (testCase !== to.testCase) {
			const uses = (each, other) => (each.transfers ?? []).some((one) => one.source === other.id || one.targetStep === other.id);
			const tied = testCase.steps.find((each) => each !== step && (uses(each, step) || uses(step, each)));
			if (tied) throw new Error(fillCounts(t("“{name}” is tied to “{other}” by a property transfer: change that first."), { name: step.name, other: tied.name }));
			testCase.steps = testCase.steps.filter((each) => each !== step);
			step.name = uniqueName(step.name, to.testCase.steps);
		}
		to.testCase.steps = place(to.testCase.steps, step, beside);
		model.save(suite);
		model.save(to.suite);
		if (model.selected?.stepId === step.id) model.selected = { suiteId: to.suite.id, caseId: to.testCase.id, stepId: step.id };
	}

	/** What dropping `from` at `part` (0 the top edge, 1 the bottom) of a row does; null where it cannot be dropped. */
	function dropOn(from, target, part) {
		const half = part < 0.5 ? "before" : "after";
		if (from.kind === "group") {
			if (target.kind === "end") return { how: "into", run: () => (groups = moveGroup(groups, from.group, null)) };
			if (target.kind !== "group" || isWithin(groups, target.group.id, from.group.id)) return null;
			if (part > 0.25 && part < 0.75) return { how: "into", run: () => (groups = moveGroup(groups, from.group, target.group.id)) };
			return { how: half, run: () => (groups = moveGroup(groups, from.group, target.group.parent, { [half]: target.group })) };
		}
		if (from.kind === "suite") {
			if (target.kind === "end") return { how: "into", run: () => putIn(from.suite, null) };
			if (target.kind === "group") return { how: "into", run: () => putIn(from.suite, target.group.id) };
			if (target.suite === from.suite) return null;
			const how = target.kind === "suite" ? half : "after";
			return { how, run: () => putIn(from.suite, groupOf(groups, target.suite), { [how]: target.suite }) };
		}
		if (from.kind === "case") {
			if (target.kind === "suite") return { how: "into", run: () => moveCase(from.suite, from.testCase, target.suite) };
			if (!target.testCase || target.testCase === from.testCase) return null;
			const how = target.kind === "case" ? half : "after";
			return { how, run: () => moveCase(from.suite, from.testCase, target.suite, { [how]: target.testCase }) };
		}
		if (target.kind === "case") return { how: "into", run: () => moveStep(from, target) };
		if (target.kind !== "step" || target.step === from.step) return null;
		return { how: half, run: () => moveStep(from, target, { [half]: target.step }) };
	}
	function settle(change) {
		try {
			change();
		} catch (error) {
			onError(error);
		}
		model.saveGroups();
		model.selectionMoved();
		model.draw();
	}

	/** Alt with an arrow: one place up or down among those beside it. */
	function nudge(node, by) {
		const key = { group: "group", suite: "suite", case: "testCase", step: "step" }[node.kind];
		const beside =
			node.kind === "group"
				? childrenOf(groups, model.suites, node.group.parent).groups
				: node.kind === "suite"
					? childrenOf(groups, model.suites, groupOf(groups, node.suite)).suites
					: node.kind === "case"
						? node.suite.cases
						: node.testCase.steps;
		const next = beside[beside.indexOf(node[key]) + by];
		if (next) settle(dropOn(node, { ...node, [key]: next }, by < 0 ? 0 : 1).run);
	}

	// --- The list --------------------------------------------------------------------------

	const caret = (open, onclick) =>
		el(
			"button",
			{ type: "button", tabindex: "-1", class: `${css}-caret${open ? " open" : ""}`, "aria-label": t(open ? "Collapse" : "Expand"), onclick: (event) => (event.stopPropagation(), onclick()) },
			[icon("chevron")],
		);
	const caretOf = (id) =>
		caret(!model.collapsed.has(id), () => {
			if (!model.collapsed.delete(id)) model.collapsed.add(id);
			draw();
		});

	function row(node, { level, depth, glyph, name, dot, selectedNow, onclick, actions = [], data, muted, opener, links = [], count, expanded }) {
		const item = el(
			"li",
			{
				class: `k-list-item ${css}-test-row level-${level}${muted ? ` ${css}-muted` : ""}`,
				"aria-selected": String(selectedNow),
				"aria-expanded": expanded === undefined ? undefined : String(expanded),
				draggable: "true",
				onclick,
				...data,
			},
			[
				opener ?? el("span", { class: `${css}-caret-space` }),
				glyph,
				el("span", { class: "k-name", text: name, title: name }),
				links.length > 0 ? el("span", { class: "st-linked", title: links.map((each) => `${linkName(each)} ${each.kind === "jira" ? each.title : ""}`.trim()).join("\n") }, [icon("link")]) : null,
				count === undefined ? null : el("span", { class: "st-count", text: String(count) }),
				el("span", { class: "k-actions" }, actions),
				dot,
			],
		);
		if (depth > 0) item.style.marginLeft = `${Math.min(depth, MAX_INDENT) * 12}px`;
		nodes.set(item, node);
		return item;
	}

	const groupDot = (own) => {
		const states = own.map((each) => model.results.get(each.id)?.status).filter(Boolean);
		const status = states.some((each) => each === "fail" || each === "error") ? "error" : states.length > 0 && states.length === own.length ? "ok" : "";
		return el("span", { class: `k-dot ${status}` });
	};

	function rows() {
		const sought = fold(filter.trim());
		const about = (each) => sought !== "" && [each.name, ...linksOf(each.links).flatMap((link) => [link.key, link.title])].some((text) => text && fold(text).includes(sought));
		const items = [];
		const drawCase = (suite, testCase, depth) => {
			items.push(
				row({ kind: "case", suite, testCase }, {
					level: 1,
					depth,
					dot: statusDot(testCase.id),
					glyph: el("span", { class: `${css}-case-icon` }, [icon("check")]),
					name: testCase.name,
					muted: testCase.disabled,
					links: linksOf(testCase.links),
					selectedNow: model.selected?.caseId === testCase.id && !model.selected.stepId,
					onclick: () => select({ suiteId: suite.id, caseId: testCase.id }),
					data: { "data-case": testCase.name },
					opener: caretOf(testCase.id),
					actions: [iconButton("play", t("Run"), () => run(suite, { caseId: testCase.id }))],
				}),
			);
			if (model.collapsed.has(testCase.id)) return;
			for (const step of testCase.steps)
				items.push(
					row({ kind: "step", suite, testCase, step }, {
						level: 2,
						depth,
						dot: statusDot(step.id),
						glyph: stepGlyph(step.type),
						name: step.name,
						muted: step.disabled,
						selectedNow: model.selected?.stepId === step.id,
						onclick: () => select({ suiteId: suite.id, caseId: testCase.id, stepId: step.id }),
						data: { "data-step": step.name },
					}),
				);
		};
		/** `all`: something above it is what was looked for, so all of it is shown. */
		const drawSuite = (suite, depth, all) => {
			const found = sought === "" || all || about(suite) ? null : suite.cases.filter(about);
			if (found?.length === 0) return;
			items.push(
				row({ kind: "suite", suite }, {
					level: 0,
					depth,
					dot: statusDot(suite.id),
					glyph: el("span", { class: `${css}-suite-icon` }, [icon("list")]),
					name: suite.name,
					links: linksOf(suite.links),
					selectedNow: model.selected?.suiteId === suite.id && !model.selected.caseId,
					onclick: () => select({ suiteId: suite.id }),
					data: { "data-suite": suite.name },
					opener: caretOf(suite.id),
					actions: [iconButton("play", t("Run"), () => run(suite, {}))],
				}),
			);
			if (found !== null) for (const testCase of found) drawCase(suite, testCase, depth);
			else if (!model.collapsed.has(suite.id)) for (const testCase of suite.cases) drawCase(suite, testCase, depth);
		};
		const drawLevel = (id, depth, all) => {
			const inside = childrenOf(groups, model.suites, id);
			for (const group of inside.groups) {
				const own = suitesWithin(groups, model.suites, group.id);
				const whole = all || about(group);
				const at = items.length;
				const open = sought !== "" || !group.closed;
				const toggle = () => {
					group.closed = !group.closed;
					model.saveGroups();
				};
				if (open) drawLevel(group.id, depth + 1, whole);
				if (sought !== "" && !whole && items.length === at) continue;
				items.splice(
					at,
					0,
					row({ kind: "group", group }, {
						level: 0,
						depth,
						dot: groupDot(own),
						glyph: el("span", { class: "st-group-icon" }, [icon("folder")]),
						name: group.name,
						count: own.length,
						expanded: open,
						selectedNow: model.selected?.groupId === group.id,
						onclick: () => {
							if (sought === "") toggle();
							select({ groupId: group.id });
						},
						data: { "data-group": group.name },
						opener: caret(open, () => {
							toggle();
							draw();
						}),
					}),
				);
			}
			for (const suite of inside.suites) drawSuite(suite, depth, all);
		};
		drawLevel(null, 0, false);
		return items;
	}

	const head = el("div", { class: `${css}-tests-head` }, [
		el("strong", { text: t("Test suites") }),
		el("span", { class: "k-spacer" }),
		el(
			"button",
			{
				type: "button",
				class: "k-button ghost small",
				onclick: () => {
					const suite = newSuite();
					const group = currentGroup();
					if (group !== null) suite.group = group;
					model.suites.push(suite);
					model.save(suite);
					select({ suiteId: suite.id });
				},
			},
			[icon("plus"), document.createTextNode(t("New suite"))],
		),
		iconButton("newFolder", t("New group"), () => openNewGroup(addGroup(model.selected?.groupId ? currentGroup() : null))),
		iconButton("download", words.import, () => openImport()),
	]);
	const filterInput = el("input", { type: "search", class: "k-input st-filter", placeholder: t("Search: name, issue or page"), "aria-label": t("Search the test suites"), spellcheck: "false" });
	filterInput.addEventListener("input", () => {
		filter = filterInput.value;
		draw();
	});
	const body = el("div", { class: "st-body" });
	const side = el("div", { class: "st-side" }, [head, filterInput, body]);

	function draw() {
		const cases = model.suites.reduce((n, each) => n + 1 + each.cases.length, groups.length);
		filterInput.hidden = filter === "" && cases < FILTER_FROM;
		if (model.suites.length === 0 && groups.length === 0) {
			body.replaceChildren(
				el("div", { class: `k-empty ${css}-side-empty` }, [el("span", { class: "k-empty-icon" }, [icon("check")]), el("strong", { text: t("No test suites yet") }), el("p", { text: words.empty })]),
			);
			return;
		}
		const items = rows();
		keepScroll(body, `.${css}-tests-list`, () =>
			body.replaceChildren(
				el("div", { class: `k-scroll k-grow ${css}-tests-list` }, [
					el("ul", { class: `k-list ${css}-test-tree` }, items),
					items.length === 0 ? el("p", { class: "k-muted k-small st-none", text: t("No test suite or case matches.") }) : null,
				]),
			),
		);
	}

	const rowOf = (event) => event.target.closest?.(`.${css}-test-row`);
	const clearMarks = () => {
		for (const each of body.querySelectorAll("[data-drop]")) delete each.dataset.drop;
	};
	/** The place under the pointer: its element and what dropping there does. */
	function landing(event) {
		const item = rowOf(event);
		const list = body.querySelector(`.${css}-tests-list`);
		const element = item ?? list;
		if (dragged === null || !element) return null;
		const box = element.getBoundingClientRect();
		const drop = dropOn(dragged, item ? nodes.get(item) : { kind: "end" }, item ? (event.clientY - box.top) / box.height : 1);
		return drop && { element, ...drop };
	}
	body.addEventListener("dragstart", (event) => {
		const item = rowOf(event);
		if (!item) return;
		dragged = nodes.get(item);
		event.dataTransfer.effectAllowed = "move";
		event.dataTransfer.setData("application/x-kalem-test", "");
		item.classList.add("st-dragged");
	});
	body.addEventListener("dragover", (event) => {
		clearMarks();
		const at = landing(event);
		if (at === null) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = "move";
		at.element.dataset.drop = at.how;
	});
	body.addEventListener("dragleave", (event) => {
		if (!body.contains(event.relatedTarget)) clearMarks();
	});
	body.addEventListener("drop", (event) => {
		const at = landing(event);
		if (at === null) return;
		event.preventDefault();
		dragged = null;
		settle(at.run);
	});
	body.addEventListener("dragend", () => {
		dragged = null;
		clearMarks();
		body.querySelector(".st-dragged")?.classList.remove("st-dragged");
	});
	body.addEventListener("keydown", (event) => {
		if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown") || !event.target.matches(`.${css}-test-row`)) return;
		event.preventDefault();
		nudge(nodes.get(event.target), event.key === "ArrowUp" ? -1 : 1);
	});

	// --- In the page -----------------------------------------------------------------------

	const choice = (label, options, value, onchange) => {
		const box = el("select", { class: "k-select", "aria-label": label }, options.map(([key, text]) => el("option", { value: key, text })));
		box.value = value;
		box.addEventListener("change", () => onchange(box.value));
		return el("label", { class: "st-choice" }, [el("span", { class: "k-muted k-small", text: label }), box]);
	};
	const NEW = "+";
	const groupOptions = (without = null) => [
		["", t("No group")],
		...inOrder(groups).filter((each) => without === null || !isWithin(groups, each.id, without)).map((each) => [each.id, pathOf(groups, each.id)]),
	];

	/** A suite's or a test case's links, with the way to add one. */
	function linkRow(suite, owner) {
		const box = el("div", { class: "st-links" });
		const change = (links) => {
			if (links.length === 0) delete owner.links;
			else owner.links = links;
			model.save(suite);
			draw();
			render();
		};
		const add = (link) => change(addLink(linksOf(owner.links), link));
		const chip = (link) => {
			const name = linkName(link);
			const canOpen = canPick || link.url !== "";
			const open = el(
				"button",
				{
					type: "button",
					class: "st-link-name",
					title: [link.title, link.url || (canOpen ? "" : t("Link its address to open it."))].filter(Boolean).join("\n") || name,
					onclick: () => void kalem.call("openTestLink", link).catch(onError),
				},
				[
					el("span", { class: "st-link-kind", text: link.kind === "jira" ? "Jira" : "Confluence" }),
					el("span", { class: "st-link-text", text: link.kind === "jira" ? `${name}${link.title ? ` ${link.title}` : ""}` : name }),
				],
			);
			open.disabled = !canOpen;
			return el("span", { class: "st-link", "data-link": name }, [
				open,
				iconButton("close", fillCounts(t("Remove the link to {name}"), { name }), () => change(linksOf(owner.links).filter((each) => !sameLink(each, link)))),
			]);
		};
		const form = () => {
			const input = el("input", { class: "k-input", placeholder: t("ABC-123, or an issue's or a page's address"), "aria-label": t("Jira issue or Confluence page"), spellcheck: "false" });
			const told = el("span", { class: "k-small st-bad", role: "alert" });
			const stop = () => {
				linking = null;
				render();
			};
			return el(
				"form",
				{
					class: "st-link-form",
					onsubmit: (event) => {
						event.preventDefault();
						const link = linkFromText(input.value);
						if (link === null) {
							told.textContent = t("Give an issue key such as ABC-123, or the address of a Jira issue or a Confluence page.");
							return;
						}
						linking = null;
						add(link);
					},
					onkeydown: (event) => {
						if (event.key === "Escape") stop();
					},
				},
				[input, el("button", { class: "k-button small primary", text: t("Add") }), el("button", { type: "button", class: "k-button small ghost", text: t("Cancel"), onclick: stop }), told],
			);
		};
		async function start() {
			if (!canPick) {
				linking = owner.id;
				render();
				box.querySelector("input")?.focus();
				return;
			}
			try {
				const link = await kalem.call("pickTestLink", owner.name);
				if (link !== null) add(link);
			} catch (error) {
				onError(error);
			}
		}
		const render = () =>
			box.replaceChildren(
				...linksOf(owner.links).map(chip),
				linking === owner.id
					? form()
					: el("button", { type: "button", class: "k-button ghost small", title: t("Link a Jira issue or a Confluence page"), onclick: () => void start() }, [icon("link"), document.createTextNode(t("Link Jira or Confluence"))]),
			);
		render();
		return box;
	}

	/** Under a suite's or a test case's name: where it is, and what it is about. */
	function placeOf(suite, testCase = null) {
		const where = testCase
			? choice(
					t("Test suite"),
					model.suites.map((each) => [each.id, [pathOf(groups, groupOf(groups, each)), each.name].filter(Boolean).join(" / ")]),
					suite.id,
					(id) =>
						settle(() => {
							const to = model.suites.find((each) => each.id === id);
							moveCase(suite, testCase, to);
							model.collapsed.delete(id);
							reveal(groupOf(groups, to));
						}),
				)
			: choice(t("Group"), [...groupOptions(), [NEW, t("New group…")]], groupOf(groups, suite) ?? "", (id) => {
					if (id !== NEW)
						return settle(() => {
							putIn(suite, id || null);
							reveal(id || null);
						});
					const group = addGroup(groupOf(groups, suite));
					putIn(suite, group.id);
					openNewGroup(group);
				});
		return el("div", { class: "st-place" }, [where, linkRow(suite, testCase ?? suite)]);
	}

	/** Adds the group, the suite or the test case to the question being written; null in a Kalem that cannot. */
	const referButton = (at) =>
		canRefer
			? iconButton("sparkle", t("Refer to it in the assistant"), async () => {
					try {
						await model.flush();
						await kalem.call("referToTests", at);
					} catch (error) {
						onError(error);
					}
				})
			: null;

	function groupPage(group) {
		const inside = childrenOf(groups, model.suites, group.id);
		const name = el("input", { class: `k-input ${css}-test-name`, "aria-label": t("Group name"), spellcheck: "false", value: group.name });
		name.addEventListener("input", () => {
			group.name = name.value;
			model.saveGroups();
			draw();
		});
		const open = (glyph, item, at, detail) =>
			el("li", { class: "k-list-item", onclick: () => select(at) }, [glyph, el("span", { class: "k-name", text: item.name }), el("span", { class: "k-muted k-small", text: detail })]);
		const count = (n) => fillCounts(`{n} ${t("test cases")}`, { n });
		const items = [
			...inside.groups.map((each) => open(el("span", { class: "st-group-icon" }, [icon("folder")]), each, { groupId: each.id }, fillCounts(`{n} ${t("test suites")}`, { n: suitesWithin(groups, model.suites, each.id).length }))),
			...inside.suites.map((each) => open(statusDot(each.id), each, { suiteId: each.id }, count(each.cases.length))),
		];
		return [
			el("div", { class: `k-toolbar ${css}-toolbar` }, [
				name,
				el("span", { class: "k-spacer" }),
				iconButton("newFolder", t("New group inside it"), () => openNewGroup(addGroup(group.id))),
				referButton({ groupId: group.id }),
				askFirst(iconButton("trash", t("Delete")), t("Delete the group? Its suites stay."), () => {
					const { groups: left, changed } = removeGroup(groups, model.suites, group);
					groups = left;
					model.saveGroups();
					for (const suite of changed) model.save(suite);
					select(group.parent === null ? null : { groupId: group.parent });
				}),
			]),
			el("div", { class: `k-scroll k-grow ${css}-test-body` }, [
				el("div", { class: "st-place" }, [choice(t("In the group"), groupOptions(group.id), group.parent ?? "", (id) =>
						settle(() => {
							groups = moveGroup(groups, group, id || null);
							reveal(group.parent);
						}))]),
				items.length === 0
					? el("p", { class: "k-muted k-small", text: t("It is empty: drag test suites here, or choose it as a suite's group.") })
					: el("ul", { class: `k-list ${css}-test-list` }, items),
			]),
		];
	}

	return {
		side,
		draw,
		reveal,
		groupIn,
		groupPage,
		placeOf,
		referButton,
		groupOf: (suite) => groupOf(groups, suite),
		labelOf: (suite) => [pathOf(groups, groupOf(groups, suite)), suite.name].filter(Boolean).join(" / "),
		groups: () => groups,
		async load() {
			({ groups, canPick, canRefer } = await kalem.call("suiteGroups"));
		},
	};
}
