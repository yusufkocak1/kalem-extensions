import { askButton } from "./ask.js";
import { confirmButton, el, held, icon, iconButton, mount } from "./dom.js";

/** A consumer group's tab: its members, the offsets it committed and its lag; moving its offsets. */
export function startGroup(kalem, t, app) {
	let target = null;
	let readOnly = false;
	let info = null;
	let error = "";
	let status = "";
	let loading = false;
	const reset = { topic: "", to: "earliest", time: "" };

	kalem.onEditorData(async (data) => {
		target = data;
		readOnly = await kalem.call("readOnly", { id: data.id });
		await load();
	});

	let latest = 0;
	async function load() {
		const mine = ++latest;
		loading = true;
		error = "";
		render();
		try {
			const found = await kalem.call("group", { id: target.id, group: target.group });
			if (mine !== latest) return;
			info = found;
			if (!reset.topic && info.offsets.length > 0) reset.topic = info.offsets[0].topic;
		} catch (failure) {
			if (mine !== latest) return;
			error = failure.message;
		}
		loading = false;
		render();
	}

	function resetForm() {
		const topics = [...new Set(info.offsets.map((row) => row.topic))];
		if (topics.length === 0) return null;
		const move = askButton(t("Move"), () => (reset.to === "latest" ? t("Skip the unread messages?") : t("Move the offsets?")), async () => {
			try {
				await kalem.call("resetOffsets", { id: target.id, group: target.group, topic: reset.topic, to: reset.to, timestamp: reset.time ? Date.parse(reset.time) : 0 });
				status = t("Moved");
				await load();
			} catch (failure) {
				error = failure.message;
				render();
			}
		});
		const allowMove = () => {
			move.disabled = reset.to === "timestamp" && reset.time === "";
			move.title = move.disabled ? t("Give the time first.") : "";
		};
		allowMove();
		return el("div", { class: "kf-controls kf-reset" }, [
			el("strong", { class: "k-small", text: t("Move the offsets") }),
			el("select", { class: "k-select", "aria-label": t("Topic"), onchange: (event) => (reset.topic = event.target.value) }, topics.map((topic) => el("option", { value: topic, text: topic, selected: reset.topic === topic }))),
			el(
				"select",
				{ class: "k-select", "aria-label": t("To"), onchange: (event) => ((reset.to = event.target.value), render()) },
				[
					["earliest", t("To the beginning")],
					["latest", t("To the end (skip everything)")],
					["timestamp", t("To a time")],
				].map(([value, label]) => el("option", { value, text: label, selected: reset.to === value })),
			),
			reset.to === "timestamp" ? el("input", { class: "k-input", type: "datetime-local", step: "1", "aria-label": t("Time"), value: reset.time, oninput: (event) => ((reset.time = event.target.value), allowMove()) }) : null,
			move,
			el("span", { class: "k-spacer" }),
			confirmButton("trash", t("Delete the group"), t("Delete the group?"), async () => {
				try {
					await kalem.call("deleteGroup", { id: target.id, group: target.group });
				} catch (failure) {
					error = failure.message;
					render();
				}
			}, { small: false }),
		]);
	}

	function render() {
		if (held(render)) return;
		if (!target) return;
		const lag = info ? info.offsets.reduce((sum, row) => sum + (row.lag ?? 0), 0) : 0;
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar" }, [
				icon("layers"),
				el("span", { class: "x-title", text: target.group }),
				info ? el("span", { class: `k-badge ${info.state === "STABLE" ? "ok" : info.state === "EMPTY" ? "" : "warn"}`, text: info.state.toLowerCase() }) : null,
				info ? el("span", { class: `k-small ${lag > 0 ? "kf-lag" : "k-muted"}`, text: t("Total lag {0}", lag) }) : null,
				el("span", { class: "k-spacer" }),
				status ? el("span", { class: "k-badge ok", role: "status", text: status }) : null,
				loading ? el("span", { class: "k-spinner" }) : null,
				iconButton("refresh", t("Refresh"), load),
			]),
			error ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: error })]) : null,
			info
				? el("div", { class: "x-scroll" }, [
						el("div", { class: "x-section", text: t("Members ({0})", info.members.length) }),
						info.members.length === 0
							? el("div", { class: "x-empty-small", text: t("No consumer is running in this group.") })
							: el("table", { class: "x-table" }, [
									el("thead", {}, [el("tr", {}, [t("Client"), t("Host"), t("Partitions")].map((name) => el("th", { text: name })))]),
									el("tbody", {}, info.members.map((member) => el("tr", {}, [el("td", { class: "x-mono", text: member.client }), el("td", { text: member.host }), el("td", { class: "wrap", text: member.partitions.join(", ") })]))),
								]),
						el("div", { class: "x-section", text: t("Offsets") }),
						el("table", { class: "x-table kf-offsets" }, [
							el("thead", {}, [el("tr", {}, [t("Topic"), t("Partition"), t("Committed"), t("End offset"), t("Lag"), t("Read by")].map((name, index) => el("th", { class: [1, 2, 3, 4].includes(index) ? "num" : "", text: name })))]),
							el(
								"tbody",
								{},
								info.offsets.map((row) =>
									el("tr", {}, [
										el("td", { text: row.topic }),
										el("td", { class: "num", text: String(row.partition) }),
										el("td", { class: "num", text: row.committed === null ? "-" : String(row.committed) }),
										el("td", { class: "num", text: row.latest === null ? "-" : String(row.latest) }),
										el("td", { class: `num${row.lag > 0 ? " kf-lag" : ""}`, text: row.lag === null ? "-" : String(row.lag) }),
										el("td", { class: "k-muted", text: row.owner ?? "" }),
									]),
								),
							),
						]),
					])
				: null,
			info && !readOnly ? resetForm() : null,
		);
	}
}
