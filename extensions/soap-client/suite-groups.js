/**
 * The groups test suites are kept in, one inside another, and what moves among them. A group is
 * `{ id, name, parent, closed }`, a suite names its own in `group`; both stand in the order of their lists. Pure.
 */

const byId = (groups, id) => groups.find((each) => each.id === id);

/** Groups as they may be used: a parent that is gone, or inside its own group, is none. */
export function cleanGroups(raw) {
	const groups = (Array.isArray(raw) ? raw : [])
		.filter((each) => typeof each?.id === "string" && each.id !== "")
		.map(({ id, name, parent, closed }) => ({ id, name: String(name ?? ""), parent: typeof parent === "string" ? parent : null, closed: closed === true }));
	for (const group of groups) {
		const seen = new Set([group.id]);
		for (let up = group.parent; up !== null; up = byId(groups, up).parent) {
			if (!byId(groups, up) || seen.has(up)) {
				group.parent = null;
				break;
			}
			seen.add(up);
		}
	}
	return groups;
}

/** The group a suite is in; null for none, or one that is gone. */
export const groupOf = (groups, suite) => (byId(groups, suite?.group) ? suite.group : null);

/** What is directly in a group, or at the top with null. */
export const childrenOf = (groups, suites, id) => ({
	groups: groups.filter((each) => each.parent === id),
	suites: suites.filter((each) => groupOf(groups, each) === id),
});

/** The group and those above it, the top one first. */
export function lineOf(groups, id) {
	const line = [];
	for (let group = byId(groups, id); group; group = byId(groups, group.parent)) line.unshift(group);
	return line;
}
export const pathOf = (groups, id) => lineOf(groups, id).map((each) => each.name).join(" / ");
export const isWithin = (groups, id, ancestor) => lineOf(groups, id).some((each) => each.id === ancestor);
/** Every suite in the group and in the groups inside it. */
export const suitesWithin = (groups, suites, id) => suites.filter((each) => isWithin(groups, groupOf(groups, each), id));
/** The groups as a list, each after the one it is in. */
export const inOrder = (groups, parent = null) => groups.filter((each) => each.parent === parent).flatMap((each) => [each, ...inOrder(groups, each.id)]);

/** Puts `item` before or after `next` in the list, or last without it. */
export function place(items, item, { before, after } = {}) {
	const rest = items.filter((each) => each !== item);
	const next = before ?? after;
	const at = next ? rest.indexOf(next) : -1;
	rest.splice(at < 0 ? rest.length : before ? at : at + 1, 0, item);
	return rest;
}

/** The groups with one moved into `parent` (null for the top); they stay as they are when that is inside it. */
export function moveGroup(groups, group, parent, beside) {
	if (parent !== null && isWithin(groups, parent, group.id)) return groups;
	group.parent = parent;
	return place(groups, group, beside);
}

/** The groups without one; what was in it goes to the group it was in. Gives the suites that changed. */
export function removeGroup(groups, suites, group) {
	const inside = childrenOf(groups, suites, group.id);
	for (const each of inside.groups) each.parent = group.parent;
	for (const each of inside.suites) {
		if (group.parent === null) delete each.group;
		else each.group = group.parent;
	}
	return { groups: groups.filter((each) => each !== group), changed: inside.suites };
}

/** A project's suites read again, in the groups and with the links the ones before them had. */
export function keepPlaces(before, suites) {
	return suites.map((suite) => {
		const was = before.find((each) => each.name === suite.name);
		if (!was) return suite;
		return {
			...suite,
			...(was.group ? { group: was.group } : {}),
			...(was.links ? { links: was.links } : {}),
			cases: suite.cases.map((testCase) => {
				const links = was.cases?.find((each) => each.name === testCase.name)?.links;
				return links ? { ...testCase, links } : testCase;
			}),
		};
	});
}

/** The suites in the order they stood in, new ones last. */
export function keepOrder(before, suites) {
	const at = (suite) => {
		const index = before.findIndex((each) => each.name === suite.name && each.project === suite.project);
		return index < 0 ? before.length : index;
	};
	return suites.toSorted((a, b) => at(a) - at(b));
}
