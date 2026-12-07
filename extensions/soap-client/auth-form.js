import { AUTH_TYPES, WSSE_PASSWORD_TYPES } from "./auth.js";
import { el } from "./highlight.js";

const TYPE_LABELS = {
	none: "No auth",
	basic: "Basic",
	bearer: "Bearer token",
	apikey: "API key (header)",
	wsse: "WS-Security UsernameToken",
};

/** The auth editor: `auth` is changed in place and `onChange` told after each edit. */
export function authForm(auth, onChange, t, { forWsdl = false, hint = "" } = {}) {
	const box = el("div", { class: "soap-pad soap-auth" });
	const changed = () => onChange(auth);

	const input = (field, props = {}) => {
		const control = el("input", {
			class: "k-input",
			spellcheck: "false",
			value: auth[field],
			"data-field": field,
			...props,
		});
		control.addEventListener("input", () => {
			auth[field] = control.value;
			changed();
		});
		return control;
	};
	const field = (label, control) =>
		el("label", { class: "soap-field" }, [el("span", { text: label }), control]);
	const secret = (field) => {
		const control = input(field, { type: "password", autocomplete: "new-password" });
		const toggle = el("button", {
			type: "button",
			class: "k-button ghost small soap-reveal",
			text: t("Show"),
			onclick: () => {
				const hidden = control.type === "password";
				control.type = hidden ? "text" : "password";
				toggle.textContent = t(hidden ? "Hide" : "Show");
			},
		});
		return el("div", { class: "soap-secret" }, [control, toggle]);
	};

	const draw = () => {
		const type = el("select", { class: "k-select", "aria-label": t("Auth type") });
		for (const id of AUTH_TYPES)
			type.append(el("option", { value: id, text: t(TYPE_LABELS[id]) }));
		type.value = auth.type;
		type.addEventListener("change", () => {
			auth.type = type.value;
			changed();
			draw();
		});
		const parts = [field(t("Type"), type)];
		const note = (text) => parts.push(el("p", { class: "k-muted k-small", text: t(text) }));
		switch (auth.type) {
			case "basic":
				note("Sent as an Authorization header with each call.");
				parts.push(
					field(t("Username"), input("username", { autocomplete: "off" })),
					field(t("Password"), secret("password")),
				);
				break;
			case "bearer":
				note("Sent as “Authorization: Bearer …” with each call.");
				parts.push(field(t("Token"), secret("token")));
				break;
			case "apikey":
				note("Sent as a header of its own with each call.");
				parts.push(
					field(t("Header"), input("key", { placeholder: "X-API-Key" })),
					field(t("Value"), secret("value")),
				);
				break;
			case "wsse": {
				note(
					forWsdl
						? "Put in each call's envelope as a wsse:Security header; loading the WSDL goes without it."
						: "Put in the envelope as a wsse:Security header, made anew for each call (nonce, created, digest).",
				);
				const passwordType = el("select", {
					class: "k-select",
					"aria-label": t("Password type"),
				});
				for (const id of WSSE_PASSWORD_TYPES)
					passwordType.append(el("option", { value: id, text: id }));
				passwordType.value = auth.passwordType;
				passwordType.addEventListener("change", () => {
					auth.passwordType = passwordType.value;
					changed();
				});
				const timestamp = el("input", { type: "checkbox", "data-field": "timestamp" });
				timestamp.checked = auth.timestamp;
				const ttl = input("ttl", { inputmode: "numeric", "aria-label": t("Seconds") });
				ttl.disabled = !auth.timestamp;
				timestamp.addEventListener("change", () => {
					auth.timestamp = timestamp.checked;
					ttl.disabled = !timestamp.checked;
					changed();
				});
				parts.push(
					field(t("Username"), input("username", { autocomplete: "off" })),
					field(t("Password"), secret("password")),
					field(t("Password type"), passwordType),
					el("div", { class: "soap-ttl" }, [
						el("label", { class: "soap-import-check" }, [
							timestamp,
							el("span", { text: t("Timestamp, expires after (s)") }),
						]),
						ttl,
					]),
				);
				break;
			}
			default:
				note(
					forWsdl
						? "The WSDL and its calls go without credentials."
						: "This request sends no credentials.",
				);
		}
		if (auth.type !== "none" && hint !== "") note(hint);
		box.replaceChildren(...parts);
	};
	draw();
	return box;
}
