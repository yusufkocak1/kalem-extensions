import { normalizeAuth } from "./auth.js";
import { expandEnvironment, newEnvId, normalizeEnvironment, rebase, valuesOfEnvironment } from "./env.js";
import { el, icon } from "./highlight.js";

const EDIT = "__edit";

/** Key/value rows edited in place; a blank row at the end grows the list. */
export function rowsEditor(rows, onChange, t, placeholder = "") {
	const box = el("div", { class: "k-kv" });
	const draw = (focus = -1) => {
		box.replaceChildren(
			el("span"),
			el("span", { class: "k-kv-head", text: t("Key") }),
			el("span", { class: "k-kv-head", text: t("Value") }),
			el("span"),
		);
		[...rows, null].forEach((row, index) => {
			const blank = row === null;
			const check = el("input", { type: "checkbox", disabled: blank, "aria-label": t("On") });
			check.checked = blank || row.on !== false;
			check.addEventListener("change", () => {
				row.on = check.checked;
				onChange();
			});
			const key = el("input", { class: "k-input", value: row?.key ?? "", placeholder, spellcheck: "false", "data-col": "key" });
			const value = el("input", { class: "k-input", value: row?.value ?? "", placeholder: t("Value"), spellcheck: "false", "data-col": "value" });
			key.addEventListener("input", () => {
				if (blank) {
					rows.push({ key: key.value, value: value.value, on: true });
					onChange();
					draw(index);
					return;
				}
				row.key = key.value;
				onChange();
			});
			value.addEventListener("input", () => {
				if (blank) {
					rows.push({ key: key.value, value: value.value, on: true });
					onChange();
					draw(index);
					box.querySelectorAll('[data-col="value"]')[index]?.focus();
					return;
				}
				row.value = value.value;
				onChange();
			});
			const remove = el(
				"button",
				{
					type: "button",
					class: "k-button ghost icon small",
					"aria-label": t("Remove"),
					hidden: blank,
					onclick: () => {
						rows.splice(index, 1);
						onChange();
						draw();
					},
				},
				[icon("close")],
			);
			box.append(check, key, value, remove);
		});
		if (focus >= 0) box.querySelectorAll('[data-col="key"]')[focus]?.focus();
	};
	draw();
	return box;
}

/** The environment picker, its editor, and the question asked before a call goes to production. */
export function createEnvironments({ kalem, t, onChange }) {
	let store = { list: [], active: "" };
	const bar = el("div", { class: "soap-env-bar" });
	const dialog = el("dialog", { class: "soap-dialog soap-env-dialog" });
	const ask = el("dialog", { class: "soap-dialog soap-confirm" });
	let saving = Promise.resolve();

	const active = () => store.list.find((each) => each.id === store.active) ?? null;
	/** Saves in order; the editor keeps working on `store` itself. */
	const save = () => {
		const snapshot = structuredClone(store);
		saving = saving.then(() => kalem.call("saveEnvironments", snapshot)).catch(() => {});
		return saving;
	};

	function drawBar() {
		const select = el("select", { class: "k-select soap-env-select", "aria-label": t("Environment") }, [
			el("option", { value: "", text: t("No environment") }),
			...store.list.map((each) =>
				el("option", { value: each.id, text: each.prod ? `${each.name} · PROD` : each.name }),
			),
			el("option", { value: EDIT, text: t("Edit environments…") }),
		]);
		select.value = store.active;
		select.addEventListener("change", async () => {
			if (select.value === EDIT) {
				select.value = store.active;
				openEditor();
				return;
			}
			store.active = select.value;
			await save();
			drawBar();
			onChange();
		});
		const env = active();
		bar.dataset.prod = String(env?.prod === true);
		bar.replaceChildren(icon("globe"), select);
	}

	/** Where an endpoint goes in the active environment, when that differs. */
	function where(endpoint, target = undefined) {
		const env = target === undefined ? active() : target;
		if (!env) return "";
		const moved = rebase(expandEnvironment(endpoint, valuesOfEnvironment(env)), env.baseUrl);
		return moved === endpoint ? "" : moved;
	}

	/** Asks first when the active environment is production; resolves true to go on. */
	async function confirm(endpoint, what = "", target = undefined) {
		await saving;
		const env = target === undefined ? active() : target;
		if (!env?.prod) return true;
		return new Promise((resolve) => {
			const done = (answer) => {
				ask.close();
				resolve(answer);
			};
			const go = el("button", { class: "k-button danger", onclick: () => done(true) }, [
				document.createTextNode(t("Send to production")),
			]);
			ask.replaceChildren(
				el("header", { class: "soap-dialog-head" }, [
					el("strong", { text: t("This goes to production") }),
					el("span", {
						class: "k-muted k-small",
						text: t("Environment {name} is marked as production.").replace("{name}", env.name),
					}),
				]),
				el("div", { class: "soap-pad" }, [
					...(what ? [el("p", { text: what })] : []),
					el("div", { class: "k-mono k-small soap-confirm-url", text: where(endpoint, env) || endpoint }),
				]),
				el("footer", { class: "soap-dialog-foot" }, [
					el("button", { class: "k-button ghost", onclick: () => done(false) }, [
						document.createTextNode(t("Cancel")),
					]),
					go,
				]),
			);
			ask.addEventListener("cancel", () => resolve(false), { once: true });
			ask.showModal();
			go.focus();
		});
	}

	function openEditor(selectedId = store.active || store.list[0]?.id || "") {
		let selected = selectedId;
		const changed = () => {
			save();
			drawBar();
			onChange();
		};
		const draw = () => {
			const env = store.list.find((each) => each.id === selected) ?? null;
			const list = el(
				"ul",
				{ class: "k-list soap-env-list" },
				store.list.map((each) =>
					el(
						"li",
						{
							class: "k-list-item",
							"aria-selected": String(each.id === selected),
							"data-env": each.name,
							onclick: () => {
								selected = each.id;
								draw();
							},
						},
						[
							el("span", { class: "k-name", text: each.name }),
							each.prod ? el("span", { class: "k-badge error", text: "PROD" }) : null,
							each.id === store.active ? el("span", { class: "k-badge ok", text: t("active") }) : null,
						],
					),
				),
			);
			const add = (name, prod = false) => {
				const env = {
					id: newEnvId(),
					name,
					prod,
					baseUrl: "",
					properties: [],
					auth: normalizeAuth(null),
				};
				store.list.push(env);
				selected = env.id;
				changed();
				draw();
			};
			const side = el("div", { class: "soap-env-side" }, [
				list,
				el("button", { class: "k-button small", onclick: () => add(t("New environment")) }, [
					icon("plus"),
					document.createTextNode(t("New environment")),
				]),
				...(store.list.length === 0
					? [
							el("button", {
								class: "k-button ghost small",
								onclick: () => {
									add("Dev");
									add("Test");
									add("Prod", true);
									selected = store.list[0].id;
									draw();
								},
								text: t("Start with Dev, Test and Prod"),
							}),
						]
					: []),
			]);
			let detail;
			if (env === null) {
				detail = el("div", { class: "k-empty" }, [
					el("strong", { text: t("No environments yet") }),
					el("p", {
						text: t(
							"An environment has its own server, ${properties} and credentials; switch between them in one click.",
						),
					}),
				]);
			} else {
				const input = (key, props = {}) => {
					const control = el("input", { class: "k-input", value: env[key], spellcheck: "false", ...props });
					control.addEventListener("input", () => {
						env[key] = control.value;
						changed();
						if (key === "name") list.querySelector('[aria-selected="true"] .k-name').textContent = control.value;
					});
					return control;
				};
				const prod = el("input", { type: "checkbox", "aria-label": t("Production") });
				prod.checked = env.prod;
				prod.addEventListener("change", () => {
					env.prod = prod.checked;
					changed();
					draw();
				});
				detail = el("div", { class: "soap-env-detail k-scroll" }, [
					el("div", { class: "soap-pad" }, [
						el("label", { class: "soap-field" }, [el("span", { text: t("Name") }), input("name", { "aria-label": t("Name") })]),
						el("label", { class: "soap-import-check" }, [
							prod,
							el("span", { text: t("Production: ask before each call and test run") }),
						]),
						el("label", { class: "soap-field" }, [
							el("span", { text: t("Server") }),
							input("baseUrl", { placeholder: "https://test.example.com:8443", "aria-label": t("Server") }),
						]),
						el("p", {
							class: "k-muted k-small",
							text: t(
								"Calls go to this server (scheme, host and port), keeping the WSDL endpoint's path. Empty: the endpoint as it is.",
							),
						}),
						el("p", { class: "k-section-title", text: t("Properties") }),
						el("p", {
							class: "k-muted k-small",
							text: t("Used as ${name} or ${#Env#name} in envelopes, headers, the endpoint, auth and test steps."),
						}),
						rowsEditor(env.properties, changed, t, "customerId"),
						el("p", {
							class: "k-muted k-small",
							text: t("Its own username and password are set with the key button beside a request's address."),
						}),
					]),
					el("div", { class: "soap-pad soap-env-actions" }, [
						el("button", {
							class: "k-button small",
							text: t("Use this environment"),
							disabled: store.active === env.id,
							onclick: () => {
								store.active = env.id;
								changed();
								draw();
							},
						}),
						el("button", {
							class: "k-button ghost small",
							text: t("Duplicate"),
							onclick: () => {
								const copy = structuredClone(env);
								copy.id = newEnvId();
								copy.name = `${env.name} 2`;
								store.list.push(copy);
								selected = copy.id;
								changed();
								draw();
							},
						}),
						el("button", {
							class: "k-button ghost small danger-text",
							text: t("Delete"),
							onclick: () => {
								store.list = store.list.filter((each) => each.id !== env.id);
								if (store.active === env.id) store.active = "";
								selected = store.list[0]?.id ?? "";
								changed();
								draw();
							},
						}),
					]),
				]);
			}
			dialog.replaceChildren(
				el("header", { class: "soap-dialog-head" }, [
					el("strong", { text: t("Environments") }),
					el("span", { class: "k-muted k-small", text: t("Dev, Test, Prod… each with its own server, properties and credentials.") }),
				]),
				el("div", { class: "soap-env-body" }, [side, detail]),
				el("footer", { class: "soap-dialog-foot" }, [
					el("button", { class: "k-button primary", onclick: () => dialog.close() }, [
						document.createTextNode(t("Done")),
					]),
				]),
			);
		};
		draw();
		if (!dialog.open) dialog.showModal();
	}

	return {
		bar,
		dialogs: [dialog, ask],
		active,
		list: () => store.list,
		where,
		/** Each environment's credentials, for the credentials window. */
		credentialTargets: () =>
			store.list.map((each) => ({
				id: `env:${each.id}`,
				label: `${t("Environment")}: ${each.name}`,
				auth: each.auth,
				hint: t("They replace the service's own while this environment is active."),
				save: async (next) => {
					each.auth = next;
					await save();
					onChange();
				},
			})),
		/** The active environment's, when its credentials are the ones sent. */
		credentialTarget: () => {
			const env = active();
			return env !== null && normalizeAuth(env.auth).type !== "none" ? `env:${env.id}` : null;
		},
		confirm,
		open: openEditor,
		/** Adds (or points again) an environment by name; returns it. */
		async upsert(name, baseUrl) {
			let env = store.list.find((each) => each.name === name);
			if (env) env.baseUrl = baseUrl;
			else {
				env = normalizeEnvironment({ name, baseUrl });
				store.list.push(env);
			}
			drawBar();
			await save();
			return env;
		},
		async load() {
			store = await kalem.call("environments");
			drawBar();
		},
	};
}
