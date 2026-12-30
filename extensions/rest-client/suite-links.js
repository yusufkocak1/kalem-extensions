/** The Jira issues and Confluence pages a test suite or a test case is about. Pure. */

const KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;
const PAGE = /\/pages\/|[?&]pageId=\d|\/display\/[^/]+\/[^/]+|\/x\/[\w-]+\/?$/;

const web = (value) => (/^https?:\/\/\S+$/i.test(String(value ?? "").trim()) ? String(value).trim().slice(0, 2000) : "");
const keyIn = (address) => {
	try {
		const url = new URL(address);
		const key = url.searchParams.get("selectedIssue") ?? /\/(?:browse|issues)\/([^/]+)\/?$/.exec(url.pathname)?.[1] ?? "";
		return KEY.test(key) ? key : "";
	} catch {
		return "";
	}
};
// Issue keys are ASCII; a Turkish upper case would give İ for i.
const upper = (key) => key.replace(/[a-z]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) - 32));

/** An issue key, or the address of an issue or a page, as a link; null for anything else. */
export function linkFromText(text) {
	const given = String(text ?? "").trim();
	const url = web(given);
	const key = KEY.test(given) ? given : keyIn(url);
	if (key !== "") return { kind: "jira", key: upper(key), title: "", url };
	if (url === "" || !PAGE.test(url)) return null;
	const id = /[?&]pageId=(\d+)/.exec(url)?.[1] ?? /\/pages\/(?:edit(?:-v2)?\/)?(\d+)/.exec(url)?.[1] ?? "";
	return { kind: "confluence", id, title: "", url };
}

/** The links of a suite or a test case, whoever wrote them. */
export const linksOf = (raw) =>
	(Array.isArray(raw) ? raw : []).flatMap((each) => {
		const title = String(each?.title ?? "").slice(0, 300);
		const url = web(each?.url);
		if (each?.kind === "jira" && KEY.test(String(each.key))) return [{ kind: "jira", key: upper(String(each.key)), title, url }];
		const id = /^\d{1,20}$/.test(String(each?.id ?? "")) ? String(each.id) : "";
		return each?.kind === "confluence" && (id || url) ? [{ kind: "confluence", id, title, url }] : [];
	});

export const sameLink = (a, b) => a.kind === b.kind && (a.kind === "jira" ? a.key === b.key : a.id && b.id ? a.id === b.id : a.url === b.url);

/** The links with one added; one there already takes the title and address it lacked. */
export function addLink(links, link) {
	const known = links.find((each) => sameLink(each, link));
	if (!known) return [...links, link];
	return links.map((each) => (each === known ? { ...each, title: link.title || each.title, url: link.url || each.url, ...(each.kind === "confluence" ? { id: each.id || link.id } : {}) } : each));
}

const pageName = ({ title, url, id }) => {
	if (title) return title;
	try {
		const last = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? "").replaceAll("+", " ");
		if (last && !/^\d+$|\.action$/.test(last)) return last;
	} catch {}
	return id || url;
};
export const linkName = (link) => (link.kind === "jira" ? link.key : pageName(link));
/** A link as the assistant reads it, to look it up with its own Jira and Confluence tools. */
export const linkText = (link) =>
	(link.kind === "jira" ? `Jira issue ${link.key}` : `Confluence page${link.id ? ` ${link.id}` : ""}`) + (link.title ? ` “${link.title}”` : "") + (link.url ? ` <${link.url}>` : "");
