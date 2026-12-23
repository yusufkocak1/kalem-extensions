import { el, icon } from "./highlight.js";
import { LIMITS, percentile } from "./loadtest.js";
import { fillCounts } from "./plural.js";

const SVG = "http://www.w3.org/2000/svg";
const svg = (tag, attrs = {}) => {
	const node = document.createElementNS(SVG, tag);
	for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
	return node;
};

const niceStep = (raw) => {
	const power = 10 ** Math.floor(Math.log10(raw || 1));
	return [1, 2, 2.5, 5, 10].map((each) => each * power).find((each) => each >= raw) ?? raw;
};

/** Samples grouped into time slots: p50 and p95 of the calls started in each, and their errors. */
export function bucketsOf(samples, slotMs) {
	const slots = new Map();
	for (const sample of samples) {
		const slot = Math.floor(sample.at / slotMs);
		if (!slots.has(slot)) slots.set(slot, []);
		slots.get(slot).push(sample);
	}
	return [...slots.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([slot, items]) => {
			const times = items.map((each) => each.ms).sort((a, b) => a - b);
			return {
				from: slot * slotMs,
				count: items.length,
				errors: items.filter((each) => !each.ok).length,
				p50: percentile(times, 50),
				p95: percentile(times, 95),
			};
		});
}

/** A load test of the current request: N users × M calls, with live response times. */
export function createLoadTest({ kalem, t, request, confirm, title }) {
	const dialog = el("dialog", { class: "soap-dialog soap-load-dialog" });
	const plan = { users: 5, iterations: 20, thinkMs: 0 };
	let run = null;

	const number = (key, label, max) => {
		const input = el("input", {
			class: "k-input k-mono",
			type: "number",
			min: key === "thinkMs" ? "0" : "1",
			max: String(max),
			value: String(plan[key]),
			"aria-label": label,
		});
		input.addEventListener("change", () => {
			plan[key] = Math.min(max, Math.max(Number(input.min), Math.round(Number(input.value) || 0)));
			input.value = String(plan[key]);
			drawTotal();
		});
		return el("label", { class: "k-field" }, [el("span", { class: "k-label", text: label }), input]);
	};
	const total = el("span", { class: "k-muted k-small soap-load-total" });
	const drawTotal = () =>
		(total.textContent = fillCounts(t("{n} calls in all"), { n: (plan.users * plan.iterations).toLocaleString(kalem.language) }));
	const startButton = el("button", { class: "k-button primary", onclick: () => void start() }, [
		icon("play"),
		document.createTextNode(t("Start")),
	]);
	const stopButton = el("button", { class: "k-button", hidden: true, onclick: () => void stop() }, [
		icon("stop"),
		document.createTextNode(t("Stop")),
	]);
	const progress = el("div", { class: "soap-load-progress", role: "progressbar", "aria-label": t("Progress") }, [
		el("span"),
	]);
	const status = el("span", { class: "k-small k-muted soap-load-status" });
	const tiles = el("div", { class: "soap-load-tiles" });
	const chart = el("div", { class: "soap-load-chart" });
	const reasons = el("div", { class: "soap-load-reasons" });
	const notice = el("div", { class: "k-notice error", hidden: true });

	const ms = (value) => `${Math.round(value).toLocaleString(kalem.language)} ms`;
	function drawTiles(stats) {
		const tile = (label, value, kind = "") =>
			el("div", { class: `soap-load-tile ${kind}` }, [
				el("span", { class: "soap-load-value", text: value }),
				el("span", { class: "soap-load-label", text: label }),
			]);
		tiles.replaceChildren(
			tile(t("Calls"), stats.count.toLocaleString(kalem.language)),
			tile(
				t("Errors"),
				`${stats.errors.toLocaleString(kalem.language)} · ${(stats.errorRate * 100).toFixed(stats.errorRate > 0 && stats.errorRate < 0.01 ? 2 : 1)}%`,
				stats.errors > 0 ? "error" : "",
			),
			tile(t("Calls / second"), stats.perSecond.toFixed(1)),
			tile("p50", ms(stats.p50)),
			tile("p90", ms(stats.p90)),
			tile("p95", ms(stats.p95)),
			tile("p99", ms(stats.p99)),
			tile(t("Min / avg / max"), `${stats.min} / ${stats.avg} / ${stats.max}`),
		);
		reasons.replaceChildren(
			...(stats.reasons.length === 0
				? []
				: [
						el("p", { class: "k-section-title", text: t("Errors") }),
						el(
							"ul",
							{ class: "soap-load-reason-list" },
							stats.reasons.map((each) =>
								el("li", {}, [
									el("span", { class: "k-badge error", text: `×${each.count}` }),
									el("span", { class: "k-mono k-small", text: each.reason }),
								]),
							),
						),
					]),
		);
	}

	function drawChart() {
		const samples = run?.samples ?? [];
		if (samples.length === 0) {
			chart.replaceChildren(
				el("div", { class: "k-empty soap-load-empty" }, [
					el("span", { class: "k-empty-icon" }, [icon("play")]),
					el("p", { text: t("Response times show here while the test runs.") }),
				]),
			);
			return;
		}
		const width = Math.max(220, chart.clientWidth || 640);
		const height = 220;
		const pad = { left: 56, right: 16, top: 12, bottom: 28 };
		const span = Math.max(1, samples.reduce((max, each) => Math.max(max, each.at), 0));
		const slot = Math.max(100, niceStep(span / 60));
		const buckets = bucketsOf(samples, slot);
		const top = niceStep(Math.max(1, ...buckets.map((each) => each.p95)) / 4) * 4;
		const x = (at) => pad.left + ((at + slot / 2) / (Math.ceil((span + 1) / slot) * slot)) * (width - pad.left - pad.right);
		const y = (value) => pad.top + (1 - value / top) * (height - pad.top - pad.bottom);
		const root = svg("svg", {
			viewBox: `0 0 ${width} ${height}`,
			width,
			height,
			role: "img",
			"aria-label": t("p95 response time over the test"),
		});
		for (let i = 0; i <= 4; i++) {
			const value = (top / 4) * i;
			root.append(
				svg("line", { class: "soap-load-grid", x1: pad.left, x2: width - pad.right, y1: y(value), y2: y(value) }),
			);
			const label = svg("text", { class: "soap-load-axis", x: pad.left - 8, y: y(value) + 4, "text-anchor": "end" });
			label.textContent = `${Math.round(value)} ms`;
			root.append(label);
		}
		const seconds = (at) => (span < 1000 ? `${Math.round(at).toLocaleString(kalem.language)} ms` : `${(at / 1000).toFixed(slot < 1000 ? 1 : 0)} s`);
		for (const at of [0, span]) {
			const label = svg("text", {
				class: "soap-load-axis",
				x: at === 0 ? pad.left : width - pad.right,
				y: height - 8,
				"text-anchor": at === 0 ? "start" : "end",
			});
			label.textContent = seconds(at);
			root.append(label);
		}
		const points = buckets.map((each) => `${x(each.from).toFixed(1)},${y(each.p95).toFixed(1)}`);
		root.append(svg("polyline", { class: "soap-load-line", points: points.join(" ") }));
		if (buckets.length === 1)
			root.append(svg("circle", { class: "soap-load-dot", cx: x(buckets[0].from), cy: y(buckets[0].p95), r: 4 }));
		for (const each of buckets.filter((bucket) => bucket.errors > 0))
			root.append(svg("circle", { class: "soap-load-error", cx: x(each.from), cy: y(each.p95), r: 4.5 }));
		const hair = svg("line", { class: "soap-load-hair", y1: pad.top, y2: height - pad.bottom, visibility: "hidden" });
		const hit = svg("rect", { x: pad.left, y: 0, width: width - pad.left - pad.right, height, fill: "transparent" });
		root.append(hair, hit);
		const tip = el("div", { class: "soap-load-tip", hidden: true });
		const show = (event) => {
			const box = root.getBoundingClientRect();
			const px = event.clientX - box.left;
			const near = buckets.reduce((best, each) => (Math.abs(x(each.from) - px) < Math.abs(x(best.from) - px) ? each : best));
			hair.setAttribute("x1", x(near.from));
			hair.setAttribute("x2", x(near.from));
			hair.setAttribute("visibility", "visible");
			tip.replaceChildren(
				el("strong", { text: `${ms(near.p95)}` }),
				el("span", { class: "k-muted", text: ` p95 · ${seconds(near.from)}–${seconds(near.from + slot)}` }),
				el("br"),
				el("span", { text: `p50 ${ms(near.p50)} · ${fillCounts(t("{n} calls"), { n: near.count })}` }),
				...(near.errors > 0
					? [el("br"), el("span", { class: "soap-load-tip-error", text: fillCounts(t("{n} errors"), { n: near.errors }) })]
					: []),
			);
			tip.hidden = false;
			const left = Math.min(Math.max(0, x(near.from) + 12), width - 200);
			tip.style.left = `${left}px`;
		};
		hit.addEventListener("pointermove", show);
		hit.addEventListener("pointerleave", () => {
			hair.setAttribute("visibility", "hidden");
			tip.hidden = true;
		});
		chart.replaceChildren(
			el("div", { class: "soap-load-chart-head" }, [
				el("strong", { class: "k-small", text: t("p95 response time") }),
				el("span", { class: "k-muted k-small", text: t("per {slot}, by when each call started").replace("{slot}", slot >= 1000 ? `${slot / 1000} s` : `${slot} ms`) }),
				...(buckets.some((each) => each.errors > 0)
					? [
							el("span", { class: "soap-load-key" }, [
								el("span", { class: "soap-load-key-dot" }),
								el("span", { class: "k-muted k-small", text: t("had errors") }),
							]),
						]
					: []),
			]),
			el("div", { class: "soap-load-plot" }, [root, tip]),
		);
	}

	function drawRunning() {
		const running = run !== null && !run.done;
		startButton.hidden = running;
		stopButton.hidden = !running;
		for (const input of dialog.querySelectorAll(".soap-load-plan input")) input.disabled = running;
		const done = run?.samples.length ?? 0;
		const all = run ? run.plan.users * run.plan.iterations : 0;
		progress.firstChild.style.width = all ? `${(done / all) * 100}%` : "0";
		status.textContent = run
			? run.done
				? run.stopped
					? fillCounts(t("Stopped after {n} calls."), { n: done })
					: fillCounts(t("Done: {n} calls."), { n: done })
				: `${done} / ${all} · ${run.endpoint}`
			: "";
	}

	kalem.onMessage((message) => {
		if (message?.type !== "load-progress" || message.runId !== run?.id) return;
		if (message.error) {
			notice.replaceChildren(icon("alert"), el("span", { text: message.error }));
			notice.hidden = false;
		}
		if (message.samples) run.samples.push(...message.samples);
		if (message.stats) drawTiles(message.stats);
		if (message.done) {
			run.done = true;
			run.stopped = message.stopped === true;
		}
		drawRunning();
		drawChart();
	});

	async function start() {
		notice.hidden = true;
		const current = request();
		if (!(await confirm(current))) return;
		const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
		run = { id, plan: { ...plan }, samples: [], done: false, endpoint: "" };
		tiles.replaceChildren();
		reasons.replaceChildren();
		drawRunning();
		try {
			const started = await kalem.call("loadTest", { runId: id, plan, request: current });
			run.endpoint = started.environment ? `${started.endpoint} (${started.environment})` : started.endpoint;
		} catch (error) {
			run.done = true;
			notice.replaceChildren(icon("alert"), el("span", { text: error.message }));
			notice.hidden = false;
		}
		drawRunning();
		drawChart();
	}

	const stop = () => run && kalem.call("stopLoad", run.id);

	function open() {
		drawTotal();
		dialog.replaceChildren(
			el("header", { class: "soap-dialog-head" }, [
				el("strong", { text: `${t("Load test")} · ${title()}` }),
				el("span", {
					class: "k-muted k-small",
					text: t("Each user sends the request again and again, with the environment and credentials as they are now."),
				}),
			]),
			el("div", { class: "soap-load-body k-scroll" }, [
				el("div", { class: "soap-load-plan" }, [
					number("users", t("Users at once"), LIMITS.users),
					number("iterations", t("Calls per user"), LIMITS.iterations),
					number("thinkMs", t("Pause between calls (ms)"), LIMITS.thinkMs),
					total,
				]),
				el("div", { class: "soap-load-run" }, [progress, status]),
				notice,
				tiles,
				chart,
				reasons,
			]),
			el("footer", { class: "soap-dialog-foot" }, [
				el("button", { class: "k-button ghost", onclick: () => dialog.close() }, [document.createTextNode(t("Close"))]),
				stopButton,
				startButton,
			]),
		);
		drawRunning();
		if (!dialog.open) dialog.showModal();
		drawChart();
	}

	return { dialog, open };
}
