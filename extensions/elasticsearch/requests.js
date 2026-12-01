/** Requests as Kibana's Dev Tools console writes them: `METHOD /path`, then an optional JSON body. */

const METHOD = /^(GET|POST|PUT|DELETE|HEAD|PATCH)\s+(\S+)\s*$/i;

/** Every request in a console text, with the line each starts at. */
export function parseConsole(text) {
	const lines = String(text ?? "").split(/\r?\n/);
	const out = [];
	let current = null;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		const match = METHOD.exec(line.trim());
		if (match && !line.startsWith(" ") && !line.startsWith("\t")) {
			if (current) out.push(current);
			current = { method: match[1].toUpperCase(), path: match[2].startsWith("/") ? match[2] : `/${match[2]}`, lines: [], start: index, end: index };
		} else if (current && !/^\s*(?:#|\/\/)/.test(line)) {
			current.lines.push(line);
			if (line.trim() !== "") current.end = index;
		}
	}
	if (current) out.push(current);
	return out.map(({ lines: body, ...request }) => {
		const text = body.join("\n").trim();
		return { ...request, body: text === "" ? undefined : bulkOrJson(text) };
	});
}

/** A body of several JSON lines (_bulk, _msearch) is sent as lines; one JSON value as it is. */
function bulkOrJson(text) {
	try {
		return JSON.stringify(JSON.parse(text));
	} catch {
		const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
		return `${lines.map((line) => line.trim()).join("\n")}\n`;
	}
}

/** The request at a line of the console text. */
export function requestAt(text, line) {
	const requests = parseConsole(text);
	return requests.find((request) => line >= request.start && line <= Math.max(request.end, request.start)) ?? requests.filter((request) => request.start <= line).at(-1) ?? requests[0];
}

const READING_POST = /\/(?:_search|_msearch|_count|_mget|_validate\/query|_explain(?:\/[^/]+)?|_field_caps|_analyze|_sql(?:\/translate)?|_eql\/search|_async_search|_terms_enum|_render\/template|_search\/template|_knn_search|_pit|_rank_eval|_termvectors(?:\/[^/]+)?|_mtermvectors|_query|_plugins\/_sql|_plugins\/_ppl|_opendistro\/_sql)(?:\?|$)/;

/** Whether a request only reads: GET and HEAD, and the POSTs that search or count. */
export function isReading(method, path) {
	const upper = String(method).toUpperCase();
	if (upper === "GET" || upper === "HEAD") return true;
	if (upper !== "POST") return false;
	const clean = String(path).split("?")[0];
	return READING_POST.test(clean) || /\/_search\/scroll$/.test(clean);
}
