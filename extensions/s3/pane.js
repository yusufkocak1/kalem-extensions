import { button, confirmButton, el, held, icon, iconButton, mount } from "./dom.js";
import { connectionForm } from "./form.js";

export function startPane(kalem, t, app) {
	let state = { connections: [] };
	let editing = null;
	let notice = "";
	const open = new Map();
	const asking = new Set();
	const creating = new Set();

	kalem.onMessage((message) => {
		if (message.type === "state") {
			state = message;
			render();
		}
	});

	async function toggle(connection, secretKey) {
		if (open.has(connection.id) && secretKey === undefined) {
			open.delete(connection.id);
			render();
			return;
		}
		if (!connection.hasSecret && !secretKey) {
			asking.add(connection.id);
			render();
			app.querySelector(`[data-connection="${connection.id}"] + .x-ask input`)?.focus();
			return;
		}
		open.set(connection.id, { loading: true });
		render();
		try {
			const buckets = await kalem.call("buckets", { id: connection.id, secretKey });
			asking.delete(connection.id);
			open.set(connection.id, { buckets });
			if (secretKey) state.connections = state.connections.map((each) => (each.id === connection.id ? { ...each, hasSecret: true } : each));
		} catch (error) {
			open.set(connection.id, { error: error.message });
			if (/SignatureDoesNotMatch|InvalidAccessKeyId|secret key/i.test(error.message)) asking.add(connection.id);
		}
		render();
	}

	const fields = [
		{ key: "name", label: t("Connection name"), placeholder: "Reports (prod)" },
		{ key: "endpoint", label: t("Endpoint (empty for AWS)"), placeholder: "https://minio.example.com:9000", mono: true },
		{ key: "region", label: t("Region"), placeholder: "eu-central-1", mono: true },
		{ key: "accessKey", label: t("Access key"), mono: true },
		{ key: "secretKey", label: t("Secret key"), type: "password" },
		{ key: "savePassword", label: t("Save the secret key"), type: "check" },
		{ key: "sessionToken", label: t("Session token (temporary credentials, optional)"), type: "password" },
		{ key: "buckets", label: t("Buckets (when the key may not list them)"), placeholder: "reports, archive", mono: true },
		{ key: "pathStyle", label: t("Path-style addresses (MinIO, Ceph and most S3-compatible servers)"), type: "check" },
		{ key: "trustAll", label: t("Trust any certificate (self-signed)"), type: "check" },
		{ key: "readOnly", label: t("Read-only: uploads, changes and deletes are refused"), type: "check" },
	];

	function form() {
		const values = editing.id ? { ...state.connections.find((each) => each.id === editing.id) } : { region: "us-east-1", pathStyle: true };
		return connectionForm({
			t,
			title: editing.id ? t("Edit connection") : t("New S3 connection"),
			fields,
			values,
			onTest: async (input) => t("Connected: {0} buckets", await kalem.call("test", input)),
			onSave: async (input) => {
				const id = await kalem.call("save", { ...input, id: editing.id });
				open.delete(editing.id);
				editing = null;
				render();
				return id;
			},
			onConnect: (id) => {
				void toggle(state.connections.find((each) => each.id === id));
			},
			onCancel: () => {
				editing = null;
				render();
			},
		});
	}

	function bucketCreator(connection) {
		const input = el("input", { class: "k-input k-mono", placeholder: t("Bucket name"), "aria-label": t("Bucket name") });
		const create = async () => {
			const name = input.value.trim();
			if (!name) return;
			try {
				await kalem.call("createBucket", { id: connection.id, name });
				creating.delete(connection.id);
				open.delete(connection.id);
				await toggle(connection);
			} catch (error) {
				notice = error.message;
				render();
			}
		};
		input.addEventListener("keydown", (event) => event.key === "Enter" && create());
		return el("div", { class: "x-ask", style: "--depth:1" }, [input, button(t("Create"), create, "primary small"), button(t("Cancel"), () => (creating.delete(connection.id), render()), "ghost small")]);
	}

	function rows(connection) {
		const view = open.get(connection.id);
		const out = [
			el(
				"div",
				{
					class: "x-row s3-connection",
					role: "treeitem",
					tabindex: "0",
					"data-connection": connection.id,
					"aria-expanded": String(Boolean(view)),
					onclick: (event) => !event.target.closest(".x-actions") && toggle(connection),
					onkeydown: (event) => event.key === "Enter" && toggle(connection),
				},
				[
					el("span", { class: `x-twisty${view ? " open" : ""}` }, [icon("chevron")]),
					icon("server"),
					el("span", { class: "x-name", text: connection.name }),
					connection.readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
					el("span", { class: "x-meta", text: connection.endpoint ? connection.endpoint.replace(/^https?:\/\//, "") : `AWS ${connection.region}` }),
					el("span", { class: "x-actions" }, [
						connection.readOnly ? null : iconButton("plus", t("New bucket"), () => (creating.add(connection.id), render())),
						iconButton("edit", t("Edit"), () => ((editing = { id: connection.id }), render())),
						confirmButton("trash", t("Remove"), t("Remove?"), () => kalem.call("removeConnection", { id: connection.id })),
					]),
				],
			),
		];
		if (asking.has(connection.id)) {
			const input = el("input", { class: "k-input", type: "password", placeholder: t("Secret key"), "aria-label": t("Secret key"), onkeydown: (event) => event.key === "Enter" && toggle(connection, input.value) });
			out.push(el("div", { class: "x-ask" }, [input, button(t("Connect"), () => toggle(connection, input.value), "primary small")]));
		}
		if (creating.has(connection.id)) out.push(bucketCreator(connection));
		if (!view) return out;
		if (view.loading) out.push(el("div", { class: "x-progress" }, [el("span", { class: "k-spinner" }), el("span", { text: t("Connecting…") })]));
		if (view.error) out.push(el("div", { class: "x-error-row", text: view.error }));
		for (const bucket of view.buckets ?? [])
			out.push(
				el(
					"div",
					{
						class: "x-row s3-bucket",
						role: "treeitem",
						tabindex: "0",
						"data-bucket": bucket.name,
						style: "--depth:1",
						onclick: () => kalem.call("openBucket", { id: connection.id, bucket: bucket.name }),
						onkeydown: (event) => event.key === "Enter" && kalem.call("openBucket", { id: connection.id, bucket: bucket.name }),
					},
					[el("span", { class: "x-twisty" }), icon("bucket"), el("span", { class: "x-name", text: bucket.name }), bucket.created ? el("span", { class: "x-meta", text: bucket.created.slice(0, 10) }) : null],
				),
			);
		if (view.buckets?.length === 0) out.push(el("div", { class: "x-empty-small", style: "padding-left:42px", text: t("No buckets") }));
		return out;
	}

	function render() {
		if (held(render)) return;
		mount(app,
			el("div", { class: "k-toolbar x-toolbar" }, [button(t("New connection"), () => ((editing = {}), render()), "small ghost", "plus")]),
			notice ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: notice }), iconButton("close", t("Close"), () => ((notice = ""), render()))]) : null,
			el("div", { class: "x-scroll" }, [
				editing
					? (editing.form ??= form())
					: state.connections.length === 0
						? el("div", { class: "k-empty" }, [
								el("div", { class: "k-empty-icon" }, [icon("bucket")]),
								el("strong", { text: t("Connect to S3") }),
								el("p", { text: t("AWS S3 or a server that speaks its API (MinIO, Ceph, Wasabi, Cloudflare R2…): browse buckets like folders, open and change text files, upload, download and share links.") }),
								button(t("New connection"), () => ((editing = {}), render()), "primary", "plus"),
							])
						: el("div", { class: "x-tree", role: "tree", "aria-label": t("S3 connections") }, state.connections.flatMap(rows)),
			]),
		);
	}

	kalem.call("state").then((first) => {
		state = first;
		render();
	});
	render();
}
