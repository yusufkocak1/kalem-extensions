import { el } from "./highlight.js";

/** A handle on the sidebar's edge: dragged, or moved with the arrow keys; a double click resets it. */
export function resizer(layout, { label, min, max, initial, onChange }) {
	const handle = el("div", {
		class: "soap-resizer",
		role: "separator",
		"aria-orientation": "vertical",
		"aria-label": label,
		tabindex: "0",
	});
	const width = () => layout.firstElementChild.getBoundingClientRect().width;
	const set = (wanted) => {
		const next = Math.round(Math.max(min, Math.min(max(), wanted)));
		layout.style.setProperty("--soap-side", `${next}px`);
		onChange(next);
	};
	handle.addEventListener("pointerdown", (event) => {
		event.preventDefault();
		handle.setPointerCapture(event.pointerId);
		const from = event.clientX - width();
		const move = (moved) => set(moved.clientX - from);
		handle.addEventListener("pointermove", move);
		handle.addEventListener("lostpointercapture", () => handle.removeEventListener("pointermove", move), {
			once: true,
		});
	});
	handle.addEventListener("keydown", (event) => {
		const by = { ArrowLeft: -16, ArrowRight: 16 }[event.key];
		if (by === undefined) return;
		event.preventDefault();
		set(width() + by);
	});
	handle.addEventListener("dblclick", () => set(initial));
	layout.firstElementChild.after(handle);
}
