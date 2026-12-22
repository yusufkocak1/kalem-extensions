import { authLabel, normalizeAuth } from "./auth.js";
import { authForm } from "./auth-form.js";
import { el, icon } from "./highlight.js";

/**
 * The one window where credentials are typed. `open({ detail, targets, selected, action })` lists what they
 * can be for (a service or request, each environment); each target is `{ id, label, auth, hint, forWsdl, save }`.
 */
export function createCredentials({ t }) {
	const dialog = el("dialog", { class: "soap-dialog soap-credentials-dialog" });

	function open({ detail, targets, selected = targets[0].id, action = t("Save"), done = () => {} }) {
		const drafts = new Map(
			targets.map((each) => {
				const auth = normalizeAuth(each.auth);
				return [each.id, auth.type === "none" ? { ...auth, type: "basic" } : auth];
			}),
		);
		const typed = (auth) =>
			auth.type === "basic" && auth.username === "" && auth.password === ""
				? normalizeAuth(null)
				: auth;
		const body = el("div", { class: "k-scroll soap-credentials-body" });
		const scope = el(
			"select",
			{ class: "k-select", "aria-label": t("Used for") },
			targets.map((each) => el("option", { value: each.id, text: each.label })),
		);
		scope.value = selected;
		const show = () => {
			const target = targets.find((each) => each.id === scope.value);
			body.replaceChildren(
				...(targets.length > 1
					? [
							el("label", { class: "soap-field soap-credentials-scope" }, [
								el("span", { text: t("Used for") }),
								scope,
							]),
						]
					: []),
				authForm(drafts.get(target.id), () => {}, t, {
					forWsdl: target.forWsdl,
					hint: target.hint,
				}),
			);
		};
		scope.addEventListener("change", show);
		const save = el("button", { type: "submit", class: "k-button primary", text: action });
		const form = el(
			"form",
			{
				class: "soap-dialog-form",
				onsubmit: async (event) => {
					event.preventDefault();
					dialog.close();
					for (const target of targets) {
						const auth = typed(drafts.get(target.id));
						if (JSON.stringify(auth) !== JSON.stringify(normalizeAuth(target.auth)))
							await target.save(auth);
					}
					await done();
				},
			},
			[
				el("header", { class: "soap-dialog-head" }, [
					el("strong", { text: t("Credentials") }),
					el("span", { class: "k-muted k-small k-mono soap-dialog-url", text: detail, title: detail }),
				]),
				body,
				el("footer", { class: "soap-dialog-foot" }, [
					el("button", {
						type: "button",
						class: "k-button ghost",
						onclick: () => dialog.close(),
						text: t("Cancel"),
					}),
					save,
				]),
			],
		);
		show();
		dialog.replaceChildren(form);
		if (!dialog.open) dialog.showModal();
		(body.querySelector("input[data-field]") ?? body.querySelector("select"))?.focus();
	}

	/** The button that opens it, saying what is sent now. */
	function button(onclick) {
		const label = el("span");
		const box = el("button", { type: "button", class: "k-button soap-credentials-button", "aria-label": t("Credentials"), onclick }, [
			icon("key"),
			label,
		]);
		return {
			box,
			show(auth, from = "") {
				const kind = authLabel(auth);
				label.textContent = kind || t("Credentials");
				box.classList.toggle("set", kind !== "");
				box.title = [t("Credentials"), kind, from].filter(Boolean).join(" · ");
			},
		};
	}

	return { dialog, open, button };
}
