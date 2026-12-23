import { button, el, held, mount } from "./dom.js";

/** Whether a saved password is encrypted on this computer. */
let encrypts = false;
const asked = window.kalem.call("encryptsSecrets").then((answer) => (encrypts = answer === true)).catch(() => {});

let nextField = 0;

/**
 * A connection's form, built from its fields:
 * `{ key, label, type: text|number|password|check|select|textarea, options, placeholder, hint, show(values) }`.
 * `onTest(values)` and `onSave(values)` may throw: the message is shown under the buttons.
 * `onSave` gives the connection's id; "Save and connect" then calls `onConnect` with it.
 */
export function connectionForm({ t, title, fields, values: initial, onSave, onConnect, onTest, onCancel }) {
	const values = { ...initial };
	const prefix = `xf${++nextField}`;
	const root = el("form", { class: "x-form", novalidate: true });
	let result = null;
	let busy = false;

	function field(spec) {
		if (spec.show && !spec.show(values)) return null;
		const id = `${prefix}-${spec.key}`;
		const label = typeof spec.label === "function" ? spec.label(values) : spec.label;
		const value = values[spec.key];
		const set = (next) => {
			values[spec.key] = next;
		};
		if (spec.type === "check")
			return el("label", { class: "k-check x-check" }, [
				el("input", {
					type: "checkbox",
					checked: value === true,
					onchange: (event) => {
						set(event.target.checked);
						draw();
					},
				}),
				el("span", { text: label }),
				spec.key === "savePassword" ? el("span", { class: "k-small k-muted", text: encrypts ? t("Kept encrypted on this computer") : t("Kept with Kalem's data, not encrypted") }) : null,
			]);
		let input;
		if (spec.type === "select") {
			input = el(
				"select",
				{
					class: "k-select",
					id,
					onchange: (event) => {
						set(event.target.value);
						spec.onChange?.(values, event.target.value);
						draw();
					},
				},
				spec.options.map((option) => el("option", { value: option.value, text: option.label, selected: option.value === value })),
			);
		} else if (spec.type === "textarea") {
			input = el("textarea", { class: "k-textarea k-mono x-textarea", id, rows: spec.rows ?? 3, placeholder: (typeof spec.placeholder === "function" ? spec.placeholder(values) : spec.placeholder) ?? "", oninput: (event) => set(event.target.value) });
			input.value = value ?? "";
		} else {
			input = el("input", {
				class: `k-input${spec.mono ? " k-mono" : ""}`,
				id,
				type: spec.type === "password" ? "password" : spec.type === "number" ? "number" : "text",
				value: value ?? "",
				placeholder: (typeof spec.placeholder === "function" ? spec.placeholder(values) : spec.placeholder) ?? "",
				autocomplete: "off",
				spellcheck: "false",
				oninput: (event) => set(event.target.value),
			});
		}
		return el("div", { class: `x-field${spec.wide === false ? " narrow" : ""}` }, [
			el("label", { for: id, text: label }),
			input,
			spec.hint ? el("div", { class: "k-small k-muted", text: typeof spec.hint === "function" ? spec.hint(values) : spec.hint }) : null,
		]);
	}

	async function act(run) {
		busy = true;
		result = { pending: true };
		draw();
		try {
			const text = await run({ ...values });
			result = text ? { ok: true, text } : null;
		} catch (error) {
			result = { ok: false, text: error.message };
		}
		busy = false;
		if (root.isConnected) draw();
	}

	const save = async (values) => {
		await onSave(values);
	};

	function draw() {
		if (held(draw)) return;
		const focused = document.activeElement?.id;
		mount(root,
			el("div", { class: "x-form-title", text: title }),
			...fields.map(field),
			el("div", { class: "x-form-actions" }, [
				onTest ? button(t("Test"), () => act(onTest), "", null, { disabled: busy }) : null,
				el("span", { class: "k-spacer" }),
				button(t("Cancel"), () => onCancel(), "ghost"),
				onConnect ? button(t("Save"), () => act(save), "", null, { disabled: busy }) : null,
				button(onConnect ? t("Save and connect") : t("Save"), null, "primary", null, { disabled: busy, type: "submit" }),
			]),
			result
				? el("div", { class: `x-test-result${result.pending ? "" : result.ok ? " ok" : " error"}`, role: "status" }, [
						result.pending ? el("span", { class: "k-spinner" }) : null,
						el("span", { text: result.pending ? t("Connecting…") : result.text }),
					])
				: null,
		);
		if (focused) document.getElementById(focused)?.focus();
	}
	root.addEventListener("submit", (event) => {
		event.preventDefault();
		act(async (values) => {
			const id = await onSave(values);
			onConnect?.(id);
		});
	});
	draw();
	void asked.then(() => root.isConnected && draw());
	return root;
}
