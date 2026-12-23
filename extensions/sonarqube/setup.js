/** Opens the extension's own settings; not shown by a Kalem that has no way to. */
const can = window.kalem.call("canOpenSettings").catch(() => false);
let able = false;
void can.then((answer) => (able = answer === true));

export function settingsButton(text) {
	const button = document.createElement("button");
	button.type = "button";
	button.className = "k-button small open-settings";
	button.textContent = text;
	button.style.flex = "none";
	const draw = () => (button.style.display = able ? "" : "none");
	draw();
	void can.then(draw);
	button.addEventListener("click", () => void window.kalem.call("openSettings"));
	return button;
}
