import { el } from "./dom.js";

/** A button with a text that asks once more in its place before it runs; `question()` gives what it asks. */
export function askButton(text, question, run) {
	let armed = null;
	const label = el("span", { text });
	const element = el("button", {
		class: "k-button small x-confirm",
		type: "button",
		onclick: () => {
			const asked = armed !== null;
			clearTimeout(armed);
			armed = null;
			element.classList.toggle("armed", !asked);
			label.textContent = asked ? text : question();
			if (asked) return void run();
			armed = setTimeout(() => {
				armed = null;
				element.classList.remove("armed");
				label.textContent = text;
			}, 4000);
		},
	}, [label]);
	return element;
}
