/** Makes a button ask `question` in its own place: only a second click within a few seconds runs it. */
export function askFirst(button, question, run) {
	const content = [...button.childNodes];
	const label = button.getAttribute("aria-label");
	let timer = null;
	const reset = () => {
		clearTimeout(timer);
		timer = null;
		button.classList.remove("ask-first");
		button.replaceChildren(...content);
		if (label === null) button.removeAttribute("aria-label");
		else button.setAttribute("aria-label", label);
	};
	button.addEventListener("click", (event) => {
		event.stopPropagation();
		if (timer !== null) {
			reset();
			run(event);
			return;
		}
		timer = setTimeout(reset, 4000);
		button.classList.add("ask-first");
		button.replaceChildren(document.createTextNode(question));
		button.setAttribute("aria-label", question);
	});
	return button;
}
