import { copyText, el, icon } from "./dom.js";
import { renderBody } from "./highlight.js";
import { translator } from "./i18n.js";
import {
	base64Decode,
	base64Encode,
	CLAIM_NAMES,
	decodeJwt,
	describeMoment,
	formatJson,
	formatXml,
	generateUuids,
	inspectUuid,
	jsonToXml,
	parseMoment,
	relative,
	utf8,
	verifyJwt,
	xmlToJson,
} from "./tools.js";

const kalem = window.kalem;
const t = translator(kalem.language);
const app = document.getElementById("app");
document.documentElement.lang = kalem.language;

const TOOLS = [
	{ id: "jwt", title: "JWT", icon: "key" },
	{ id: "base64", title: "Base64", icon: "binary" },
	{ id: "convert", title: "JSON ↔ XML", icon: "swap" },
	{ id: "time", title: t("Timestamp"), icon: "clock" },
	{ id: "uuid", title: "UUID", icon: "fingerprint" },
];

const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
let state = {
	tool: "jwt",
	base64: { mode: "encode", urlSafe: false, wrap: false, input: "" },
	convert: { direction: "json-to-xml", indent: "  ", root: "", types: false, input: "" },
	time: { input: "", zone: localZone },
	uuid: { version: 4, count: 5, upper: false, hyphens: true, braces: false },
};
let saveTimer = null;
const save = () => {
	clearTimeout(saveTimer);
	saveTimer = setTimeout(() => void kalem.call("saveState", state), 400);
};
let stopTicking = () => {};

// --- Small parts --------------------------------------------------------------------------

const button = (text, onclick, kind = "", iconName = null, extra = {}) =>
	el("button", { class: `k-button ${kind}`.trim(), type: "button", onclick, ...extra }, [
		iconName ? icon(iconName) : null,
		text ? el("span", { text }) : null,
	]);

function copyButton(get, label = t("Copy")) {
	const target = el("button", {
		class: "k-button small ghost icon dt-copy",
		type: "button",
		title: label,
		"aria-label": label,
		onclick: () => {
			const text = typeof get === "function" ? get() : get;
			if (!text || !copyText(String(text))) return;
			target.classList.add("done");
			target.replaceChildren(icon("check"));
			setTimeout(() => {
				target.classList.remove("done");
				target.replaceChildren(icon("copy"));
			}, 1200);
		},
	}, [icon("copy")]);
	return target;
}

const check = (label, checked, onchange) =>
	el("label", { class: "dt-check" }, [
		el("input", { type: "checkbox", class: "k-check", checked, onchange: (event) => onchange(event.target.checked) }),
		el("span", { text: label }),
	]);

const segmented = (options, current, onchange, label) =>
	el("div", { class: "k-segmented dt-segmented", role: "group", "aria-label": label }, options.map(([value, text]) =>
		el("button", {
			type: "button",
			"aria-pressed": String(value === current),
			onclick: () => onchange(value),
			text,
		}),
	));

const textarea = (label, value, oninput, extra = {}) =>
	el("textarea", {
		class: "k-textarea k-mono dt-area",
		spellcheck: "false",
		"aria-label": label,
		value,
		oninput: (event) => oninput(event.target.value),
		...extra,
	});

const panel = (title, children, actions = []) =>
	el("section", { class: "dt-panel" }, [
		el("div", { class: "dt-panel-head" }, [el("h3", { class: "k-section-title", text: title }), el("span", { class: "k-spacer" }), ...actions]),
		...children,
	]);

const errorBox = (message) => el("div", { class: "k-notice error dt-error", role: "alert", text: message });

function code(text, type) {
	const target = el("pre", { class: "k-code wrap dt-code" });
	renderBody(target, text, type);
	return target;
}

const kv = (rows) =>
	el("table", { class: "k-table dt-kv" }, [
		el("tbody", {}, rows.filter(Boolean).map(([name, value, extra]) =>
			el("tr", { "data-row": name }, [
				el("th", { scope: "row", text: name }),
				el("td", { class: "k-mono" }, [el("span", { class: "dt-value", text: String(value) }), extra ? el("span", { class: "k-muted dt-extra", text: extra }) : null]),
				el("td", { class: "dt-copy-cell" }, [copyButton(String(value))]),
			]),
		)),
	]);

// --- JWT ------------------------------------------------------------------------------------

function jwtTool() {
	let token = "";
	let key = "";
	let keyIsBase64 = false;
	const output = el("div", { class: "dt-output" });
	const verdict = el("div", { class: "dt-verdict", role: "status" });

	const update = () => {
		if (token.trim() === "") {
			output.replaceChildren(el("div", { class: "k-empty" }, [
				el("div", { class: "k-empty-icon" }, [icon("key")]),
				el("strong", { text: t("Paste a JWT") }),
				el("span", { text: t("Its header and payload are shown here, its times as dates. Nothing leaves this computer.") }),
			]));
			verdict.replaceChildren();
			return;
		}
		let decoded;
		try {
			decoded = decodeJwt(token);
		} catch (error) {
			output.replaceChildren(errorBox(t(error.message)));
			verdict.replaceChildren();
			return;
		}
		const { header, payload } = decoded;
		const status =
			decoded.status === "expired"
				? el("span", { class: "k-badge error", text: t("Expired {0}", relative(payload.exp * 1000, Date.now(), kalem.language)) })
				: decoded.status === "early"
					? el("span", { class: "k-badge warn", text: t("Not valid until {0}", new Date(payload.nbf * 1000).toLocaleString(kalem.language)) })
					: decoded.expiresIn === null
						? el("span", { class: "k-badge info", text: t("Does not expire") })
						: el("span", { class: "k-badge ok", text: t("Valid, expires {0}", relative(payload.exp * 1000, Date.now(), kalem.language)) });
		const claims = Object.entries(payload).map(([name, value]) => {
			const time = decoded.times[name];
			return [
				name,
				typeof value === "object" ? JSON.stringify(value) : value,
				[CLAIM_NAMES[name] ? t(CLAIM_NAMES[name]) : "", time ? `${new Date(time).toLocaleString(kalem.language)} (${relative(Date.parse(time), Date.now(), kalem.language)})` : ""].filter(Boolean).join(" · "),
			];
		});
		output.replaceChildren(
			el("div", { class: "dt-badges" }, [
				status,
				el("span", { class: "k-badge", text: header.alg ?? "?" }),
				header.kid ? el("span", { class: "k-badge", title: t("Key ID"), text: `kid ${header.kid}` }) : null,
			]),
			el("div", { class: "dt-parts k-mono" }, [
				el("span", { class: "dt-part-header", text: decoded.parts[0] }),
				".",
				el("span", { class: "dt-part-payload", text: decoded.parts[1] }),
				".",
				el("span", { class: "dt-part-signature", text: decoded.parts[2] }),
			]),
			panel(t("Header"), [code(JSON.stringify(header, null, 2), "json")], [copyButton(() => JSON.stringify(header, null, 2))]),
			panel(t("Payload"), [code(JSON.stringify(payload, null, 2), "json")], [copyButton(() => JSON.stringify(payload, null, 2))]),
			panel(t("Claims"), [kv(claims)]),
		);
		void verify();
	};

	let checking = 0;
	async function verify() {
		const run = ++checking;
		if (token.trim() === "" || key.trim() === "") {
			verdict.replaceChildren(el("span", { class: "k-muted k-small", text: t("Give the secret (HS256…) or the public key (RS256, ES256…; PEM or JWK) to check the signature.") }));
			return;
		}
		try {
			const valid = await verifyJwt(token, key, { secretIsBase64: keyIsBase64 });
			if (run !== checking) return;
			verdict.replaceChildren(
				el("span", { class: `k-badge ${valid ? "ok" : "error"} dt-signature`, "data-valid": String(valid), text: valid ? t("Signature is valid") : t("Signature is not valid for this key") }),
			);
		} catch (error) {
			if (run !== checking) return;
			verdict.replaceChildren(el("span", { class: "k-badge warn dt-signature", "data-valid": "unknown", text: t(error.message) }));
		}
	}

	update();
	return el("div", { class: "dt-split" }, [
		el("div", { class: "dt-input" }, [
			panel(t("Token"), [
				textarea(t("Token"), token, (value) => {
					token = value;
					update();
				}, { placeholder: "eyJhbGciOi…", class: "k-textarea k-mono dt-area dt-token" }),
			]),
			panel(t("Signature"), [
				textarea(t("Secret or public key"), key, (value) => {
					key = value;
					void verify();
				}, { placeholder: t("Secret, or -----BEGIN PUBLIC KEY-----, or a JWK"), class: "k-textarea k-mono dt-area dt-key" }),
				check(t("The secret is Base64"), keyIsBase64, (value) => {
					keyIsBase64 = value;
					void verify();
				}),
				verdict,
			]),
		]),
		output,
	]);
}

// --- Base64 ---------------------------------------------------------------------------------

function base64Tool() {
	const options = state.base64;
	const output = el("div", { class: "dt-output" });
	const counts = el("span", { class: "k-muted k-small" });
	let result = "";

	const update = () => {
		save();
		counts.textContent = t("{0} characters, {1} bytes", options.input.length, utf8(options.input).length);
		if (options.input === "") {
			result = "";
			output.replaceChildren(el("div", { class: "k-empty" }, [el("span", { text: options.mode === "encode" ? t("Type or paste text to encode.") : t("Paste Base64 or Base64URL to decode.") })]));
			return;
		}
		try {
			if (options.mode === "encode") {
				result = base64Encode(options.input, { urlSafe: options.urlSafe, wrap: options.wrap ? 76 : 0 });
				output.replaceChildren(panel(t("Base64"), [el("pre", { class: "k-code wrap dt-code dt-result", text: result })], [copyButton(() => result)]));
			} else {
				const decoded = base64Decode(options.input);
				result = decoded.binary ? decoded.hex : decoded.text;
				output.replaceChildren(
					panel(decoded.binary ? t("Not text: {0} bytes (hex)", decoded.bytes.length) : t("Text"), [
						decoded.binary ? el("pre", { class: "k-code wrap dt-code dt-result", text: result }) : code(result, ""),
					], [copyButton(() => result)]),
				);
				output.querySelector(".dt-code")?.classList.add("dt-result");
			}
		} catch (error) {
			result = "";
			output.replaceChildren(errorBox(t(error.message)));
		}
	};

	const input = textarea(t("Input"), options.input, (value) => {
		options.input = value;
		update();
	}, { class: "k-textarea k-mono dt-area dt-base64-input" });
	update();
	return el("div", { class: "dt-tool" }, [
		el("div", { class: "dt-options" }, [
			segmented([["encode", t("Encode")], ["decode", t("Decode")]], options.mode, (mode) => {
				options.mode = mode;
				render();
			}, t("Direction")),
			options.mode === "encode" ? check(t("URL-safe (Base64URL)"), options.urlSafe, (value) => { options.urlSafe = value; update(); }) : null,
			options.mode === "encode" ? check(t("Lines of 76 (MIME)"), options.wrap, (value) => { options.wrap = value; update(); }) : null,
			el("span", { class: "k-spacer" }),
			button(t("Swap"), () => {
				if (!result) return;
				options.input = result;
				options.mode = options.mode === "encode" ? "decode" : "encode";
				render();
			}, "small ghost", "swap", { title: t("Use the result as the input, the other way round") }),
		]),
		el("div", { class: "dt-split" }, [el("div", { class: "dt-input" }, [panel(t("Input"), [input], [counts])]), output]),
	]);
}

// --- JSON ↔ XML -----------------------------------------------------------------------------

function convertTool() {
	const options = state.convert;
	const output = el("div", { class: "dt-output" });
	let result = "";
	const from = () => (options.direction === "xml-to-json" || options.direction === "format-xml" ? "xml" : "json");

	const update = () => {
		save();
		if (options.input.trim() === "") {
			result = "";
			output.replaceChildren(el("div", { class: "k-empty" }, [el("span", { text: from() === "json" ? t("Paste JSON.") : t("Paste XML.") })]));
			return;
		}
		try {
			if (options.direction === "json-to-xml") result = jsonToXml(options.input, { root: options.root.trim(), indent: options.indent });
			else if (options.direction === "xml-to-json") result = JSON.stringify(xmlToJson(options.input, { types: options.types }), null, options.indent === "" ? undefined : options.indent);
			else if (options.direction === "format-json") result = formatJson(options.input, options.indent);
			else result = formatXml(options.input, options.indent);
			const type = options.direction === "json-to-xml" || options.direction === "format-xml" ? "xml" : "json";
			const target = el("pre", { class: "k-code wrap dt-code dt-result" });
			if (options.indent === "") target.textContent = result;
			else renderBody(target, result, type);
			output.replaceChildren(panel(type === "xml" ? "XML" : "JSON", [target], [
				button(t("Use as input"), () => {
					options.input = result;
					if (options.direction === "json-to-xml") options.direction = "xml-to-json";
					else if (options.direction === "xml-to-json") options.direction = "json-to-xml";
					render();
				}, "small ghost", "swap"),
				copyButton(() => result),
			]));
		} catch (error) {
			result = "";
			output.replaceChildren(errorBox(from() === "json" && error instanceof SyntaxError ? t("This is not valid JSON: {0}", error.message) : t(error.message)));
		}
	};

	update();
	return el("div", { class: "dt-tool" }, [
		el("div", { class: "dt-options" }, [
			segmented(
				[["json-to-xml", "JSON → XML"], ["xml-to-json", "XML → JSON"], ["format-json", t("Format JSON")], ["format-xml", t("Format XML")]],
				options.direction,
				(direction) => {
					options.direction = direction;
					render();
				},
				t("Conversion"),
			),
			el("select", {
				class: "k-select dt-indent",
				"aria-label": t("Indent"),
				onchange: (event) => {
					options.indent = event.target.value === "tab" ? "\t" : event.target.value === "none" ? "" : " ".repeat(Number(event.target.value));
					update();
				},
			}, [["2", t("2 spaces")], ["4", t("4 spaces")], ["tab", t("Tabs")], ["none", t("One line")]].map(([value, text]) =>
				el("option", {
					value,
					text,
					selected: (value === "tab" && options.indent === "\t") || (value === "none" && options.indent === "") || (/^\d$/.test(value) && options.indent === " ".repeat(Number(value))),
				}),
			)),
			options.direction === "json-to-xml"
				? el("input", {
						class: "k-input dt-root",
						"aria-label": t("Root element"),
						placeholder: t("Root element (optional)"),
						value: options.root,
						oninput: (event) => {
							options.root = event.target.value;
							update();
						},
					})
				: null,
			options.direction === "xml-to-json" ? check(t("Numbers and true/false as such"), options.types, (value) => { options.types = value; update(); }) : null,
		]),
		el("p", { class: "k-muted k-small dt-hint", text: options.direction === "json-to-xml" || options.direction === "xml-to-json" ? t('Attributes are written "@name", text beside elements "#text", and repeated elements become arrays.') : "" }),
		el("div", { class: "dt-split" }, [
			el("div", { class: "dt-input" }, [
				panel(from() === "json" ? "JSON" : "XML", [
					textarea(t("Input"), options.input, (value) => {
						options.input = value;
						update();
					}, { class: "k-textarea k-mono dt-area dt-convert-input", placeholder: from() === "json" ? '{ "order": { "@id": 7, "item": [1, 2] } }' : '<order id="7"><item>1</item></order>' }),
				]),
			]),
			output,
		]),
	]);
}

// --- Timestamps -----------------------------------------------------------------------------

function zones() {
	try {
		const all = Intl.supportedValuesOf("timeZone");
		return ["UTC", ...all.filter((zone) => zone !== "UTC")];
	} catch {
		return ["UTC", localZone];
	}
}

function timeTool() {
	const options = state.time;
	const nowValues = el("div", { class: "dt-now-values" });
	const output = el("div", { class: "dt-output" });

	const tick = () => {
		const now = Date.now();
		nowValues.replaceChildren(
			...[
				[t("Seconds"), Math.floor(now / 1000)],
				[t("Milliseconds"), now],
				["ISO 8601", new Date(now).toISOString()],
			].map(([label, value]) =>
				el("div", { class: "dt-now-item" }, [
					el("span", { class: "k-muted k-small", text: label }),
					el("strong", { class: "k-mono", text: String(value) }),
					copyButton(String(value)),
				]),
			),
		);
	};

	const update = () => {
		save();
		let moment;
		try {
			moment = parseMoment(options.input);
		} catch (error) {
			output.replaceChildren(errorBox(t("Not a date or a Unix time: {0}", options.input.trim())));
			return;
		}
		const out = describeMoment(moment.ms, { timeZone: options.zone, language: kalem.language });
		const unit = { now: t("now"), seconds: t("Unix time in seconds"), milliseconds: t("Unix time in milliseconds"), microseconds: t("Unix time in microseconds"), nanoseconds: t("Unix time in nanoseconds"), date: t("a date") }[moment.unit];
		output.replaceChildren(
			el("p", { class: "k-muted k-small dt-read-as", text: t("Read as {0}", unit) }),
			kv([
				["UTC", out.iso, options.zone === "UTC" ? out.readable : ""],
				options.zone === "UTC" ? null : [options.zone, out.zoned, out.readable],
				[t("Unix seconds"), out.seconds],
				[t("Unix milliseconds"), out.milliseconds],
				[t("Unix microseconds"), out.microseconds],
				["RFC 2822", out.rfc2822],
				[t("Relative"), out.relative],
				[t("Day of the year"), out.dayOfYear, t("ISO week {0}", out.isoWeek)],
			]),
		);
	};

	tick();
	const timer = setInterval(() => {
		if (document.hidden) return;
		tick();
		if (options.input.trim() === "" || /^now$/i.test(options.input.trim())) update();
	}, 1000);
	stopTicking = () => clearInterval(timer);
	update();
	return el("div", { class: "dt-tool" }, [
		el("div", { class: "dt-now k-card" }, [el("span", { class: "k-section-title", text: t("Now") }), nowValues]),
		el("div", { class: "dt-options" }, [
			el("input", {
				class: "k-input k-mono dt-time-input",
				"aria-label": t("Unix time or date"),
				placeholder: t("1700000000, 1700000000000, 2026-11-29T10:00:00+03:00… (empty: now)"),
				value: options.input,
				oninput: (event) => {
					options.input = event.target.value;
					update();
				},
			}),
			el("select", {
				class: "k-select dt-zone",
				"aria-label": t("Time zone"),
				onchange: (event) => {
					options.zone = event.target.value;
					update();
				},
			}, zones().map((zone) => el("option", { value: zone, selected: zone === options.zone, text: zone === localZone ? `${zone} (${t("this computer")})` : zone }))),
		]),
		output,
	]);
}

// --- UUID -----------------------------------------------------------------------------------

function uuidTool() {
	const options = state.uuid;
	const list = el("textarea", { class: "k-textarea k-mono dt-area dt-uuids", readonly: true, "aria-label": t("UUIDs") });
	const inspected = el("div", { class: "dt-inspected" });
	const generate = () => {
		save();
		list.value = generateUuids(options).join("\n");
	};
	const inspect = (value) => {
		if (value.trim() === "") {
			inspected.replaceChildren(el("p", { class: "k-muted k-small", text: t("Paste a UUID to see its version, and the time it was made for versions 1, 6 and 7.") }));
			return;
		}
		try {
			const info = inspectUuid(value);
			inspected.replaceChildren(kv([
				[t("UUID"), info.canonical],
				[t("Version"), info.version, t(info.name)],
				info.variant ? [t("Variant"), info.variant] : null,
				info.time ? [t("Made at"), info.time, new Date(info.time).toLocaleString(kalem.language)] : null,
			]));
		} catch (error) {
			inspected.replaceChildren(errorBox(t(error.message)));
		}
	};
	generate();
	inspect("");
	return el("div", { class: "dt-split" }, [
		el("div", { class: "dt-input" }, [
			panel(t("Make"), [
				el("div", { class: "dt-options" }, [
					segmented([[4, t("v4 · random")], [7, t("v7 · by time")]], options.version, (version) => {
						options.version = version;
						render();
					}, t("Version")),
					el("label", { class: "dt-count" }, [
						el("span", { class: "k-muted k-small", text: t("How many") }),
						el("input", {
							class: "k-input",
							type: "number",
							min: "1",
							max: "1000",
							"aria-label": t("How many"),
							value: String(options.count),
							onchange: (event) => {
								options.count = Math.max(1, Math.min(1000, Number(event.target.value) || 1));
								generate();
							},
						}),
					]),
				]),
				el("div", { class: "dt-options" }, [
					check(t("Upper case"), options.upper, (value) => { options.upper = value; generate(); }),
					check(t("Hyphens"), options.hyphens, (value) => { options.hyphens = value; generate(); }),
					check(t("Braces"), options.braces, (value) => { options.braces = value; generate(); }),
					el("span", { class: "k-spacer" }),
					button(t("Make again"), generate, "small primary", "refresh"),
				]),
				list,
			], [copyButton(() => list.value, t("Copy all"))]),
		]),
		el("div", { class: "dt-output" }, [
			panel(t("Look into a UUID"), [
				el("input", {
					class: "k-input k-mono dt-uuid-input",
					"aria-label": t("UUID to look into"),
					placeholder: "123e4567-e89b-12d3-a456-426614174000",
					oninput: (event) => inspect(event.target.value),
				}),
				inspected,
			]),
		]),
	]);
}

// --- The pane -------------------------------------------------------------------------------

const BUILD = { jwt: jwtTool, base64: base64Tool, convert: convertTool, time: timeTool, uuid: uuidTool };

function render() {
	stopTicking();
	stopTicking = () => {};
	app.replaceChildren(
		el("div", { class: "k-toolbar dt-toolbar", role: "tablist", "aria-label": t("Developer Tools") }, TOOLS.map((tool) =>
			el("button", {
				type: "button",
				class: "dt-tab",
				role: "tab",
				"data-tool": tool.id,
				"aria-selected": String(state.tool === tool.id),
				onclick: () => {
					state.tool = tool.id;
					save();
					render();
				},
			}, [icon(tool.icon), el("span", { text: tool.title })]),
		)),
		el("div", { class: "dt-body k-scroll", role: "tabpanel" }, [BUILD[state.tool]()]),
	);
}

kalem.onMessage((message) => {
	if (message.type === "tool" && BUILD[message.tool]) {
		state.tool = message.tool;
		render();
	}
});

/** What was saved; asked again a few times, as the first call can come before Kalem listens. */
async function loadSaved() {
	for (let attempt = 0; attempt < 6; attempt++) {
		try {
			return await kalem.call("loadState");
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
		}
	}
	return {};
}

app.classList.add("dt");
void loadSaved()
	.then((saved) => {
		for (const key of ["base64", "convert", "time", "uuid"]) state[key] = { ...state[key], ...(saved?.[key] ?? {}) };
		if (BUILD[saved?.tool]) state.tool = saved.tool;
	})
	.finally(render);
