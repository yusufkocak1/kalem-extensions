import assert from "node:assert/strict";
import test from "node:test";
import { childrenOf, cleanGroups, inOrder, keepOrder, keepPlaces, lineOf, moveGroup, pathOf, place, removeGroup, suitesWithin } from "../shared/suite-groups.js";
import { outlineSuites } from "../shared/suite-host.js";
import { addLink, linkFromText, linkName, linksOf, linkText } from "../shared/suite-links.js";

const names = (items) => items.map((each) => each.name);
const start = () => cleanGroups([
	{ id: "a", name: "Booking" },
	{ id: "b", name: "Payment" },
	{ id: "a1", name: "Refund", parent: "a", closed: true },
]);
const suites = () => [
	{ id: "1", name: "One", cases: [] },
	{ id: "2", name: "Two", group: "a", cases: [] },
	{ id: "3", name: "Three", group: "a1", cases: [] },
	{ id: "4", name: "Four", group: "gone", cases: [] },
];

test("groups that lost their parent or hold each other come to the top", () => {
	const groups = cleanGroups([{ id: "x", name: "X", parent: "gone" }, { id: "y", name: "Y", parent: "z" }, { id: "z", name: "Z", parent: "y" }, { name: "no id" }, null]);
	assert.deepEqual(groups.map((each) => [each.id, each.parent]), [["x", null], ["y", null], ["z", "y"]]);
	assert.deepEqual(cleanGroups(undefined), []);
});

test("what is in a group, the way to it and all inside it", () => {
	const groups = start();
	assert.deepEqual(names(childrenOf(groups, suites(), null).suites), ["One", "Four"]);
	assert.deepEqual(names(childrenOf(groups, suites(), "a").groups), ["Refund"]);
	assert.deepEqual(names(suitesWithin(groups, suites(), "a")), ["Two", "Three"]);
	assert.equal(pathOf(groups, "a1"), "Booking / Refund");
	assert.deepEqual(lineOf(groups, null), []);
	assert.deepEqual(names(inOrder(groups)), ["Booking", "Refund", "Payment"]);
});

test("a group moves into another and beside one, but never into itself", () => {
	let groups = start();
	const [booking, payment] = groups;
	assert.equal(moveGroup(groups, booking, "a1"), groups);
	groups = moveGroup(groups, payment, null, { before: booking });
	assert.deepEqual(names(inOrder(groups)), ["Payment", "Booking", "Refund"]);
	groups = moveGroup(groups, payment, "a", { after: groups.find((each) => each.id === "a1") });
	assert.deepEqual(names(inOrder(groups)), ["Booking", "Refund", "Payment"]);
	assert.deepEqual(place([1, 2, 3], 1, { after: 3 }), [2, 3, 1]);
	assert.deepEqual(place([1, 2, 3], 1), [2, 3, 1]);
});

test("what a removed group held goes to the group it was in", () => {
	const groups = start();
	const own = suites();
	const inner = removeGroup(groups, own, groups[2]);
	assert.deepEqual(names(inner.changed), ["Three"]);
	assert.equal(own[2].group, "a");
	const outer = removeGroup(inner.groups, own, inner.groups[0]);
	assert.deepEqual(names(outer.groups), ["Payment"]);
	assert.ok(!("group" in own[1]) && !("group" in own[2]));
});

test("a project read again stays in its groups, with its links and in its place", () => {
	const link = { kind: "jira", key: "AB-1", title: "", url: "" };
	const before = [
		{ id: "1", name: "S", project: "P", group: "a", links: [link], cases: [{ id: "c", name: "C", links: [link] }] },
		{ id: "2", name: "Other", cases: [] },
	];
	const [again, added] = keepPlaces(before, [{ id: "9", name: "S", project: "P", cases: [{ id: "d", name: "C" }, { id: "e", name: "E" }] }, { id: "8", name: "New", project: "P", cases: [] }]);
	assert.deepEqual([again.id, again.group, again.links, again.cases[0].links, again.cases[1].links, added.group], ["9", "a", [link], [link], undefined, undefined]);
	assert.deepEqual(names(keepOrder(before, [before[1], again, added])), ["S", "Other", "New"]);
});

test("issue keys and the addresses of issues and pages are links", () => {
	assert.deepEqual(linkFromText(" web-12 "), { kind: "jira", key: "WEB-12", title: "", url: "" });
	assert.equal(linkFromText("https://acme.atlassian.net/browse/WEB-12?focusedId=1").key, "WEB-12");
	assert.equal(linkFromText("https://acme.atlassian.net/jira/software/projects/WEB/boards/1?selectedIssue=WEB-7").key, "WEB-7");
	const page = linkFromText("https://acme.atlassian.net/wiki/spaces/DEV/pages/123456/Refund+rules");
	assert.deepEqual([page.kind, page.id, linkName(page)], ["confluence", "123456", "Refund rules"]);
	assert.equal(linkFromText("https://wiki.acme.com/pages/viewpage.action?pageId=77").id, "77");
	assert.equal(linkName(linkFromText("https://wiki.acme.com/display/DEV/Release+notes")), "Release notes");
	for (const bad of ["", "WEB", "javascript:alert(1)//browse/WEB-1", "https://acme.com/", "file:///pages/1"]) assert.equal(linkFromText(bad), null, bad);
});

test("links are cleaned, and one is there once", () => {
	const raw = [{ kind: "jira", key: "WEB-1", url: "javascript:alert(1)", title: 5 }, { kind: "jira", key: "no key" }, { kind: "confluence" }, null];
	assert.deepEqual(linksOf(raw), [{ kind: "jira", key: "WEB-1", title: "5", url: "" }]);
	const once = addLink(linksOf(raw), { kind: "jira", key: "WEB-1", title: "Refunds", url: "https://j/browse/WEB-1" });
	assert.deepEqual(once, [{ kind: "jira", key: "WEB-1", title: "Refunds", url: "https://j/browse/WEB-1" }]);
	assert.equal(linkText(once[0]), "Jira issue WEB-1 “Refunds” <https://j/browse/WEB-1>");
});

test("the assistant's list has the groups, and can be of one", () => {
	const call = (step) => step.url;
	const own = suites();
	own[1].cases = [{ name: "Pays", steps: [{ name: "Go", type: "request", url: "http://x", assertions: [{}] }] }];
	const all = outlineSuites(start(), own, call);
	assert.match(all, /^# Group Booking\n\nTwo\n {2}Pays\n {4}- Go \[request\] http:\/\/x, 1 assertions\n\n# Group Booking \/ Refund\n\nThree/);
	assert.match(all, /# In no group\n\nOne\n\n+Four/);
	assert.ok(!outlineSuites(start(), own, call, { group: "Booking" }).includes("One"));
	assert.match(outlineSuites(start(), own, call, { group: "None" }), /There are: Booking, Booking \/ Refund, Payment/);
	assert.ok(!outlineSuites([], own, call).includes("#"));
});
