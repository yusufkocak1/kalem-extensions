/** The kinds the pane lists and how each one's rows read: shared by the host code and the panes. */

export function age(timestamp, now = Date.now()) {
	const time = Date.parse(timestamp ?? "");
	if (Number.isNaN(time)) return "";
	const seconds = Math.max(0, Math.floor((now - time) / 1000));
	if (seconds < 120) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 120) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours}h`;
	const days = Math.floor(hours / 24);
	return days < 730 ? `${days}d` : `${Math.floor(days / 365)}y`;
}

/** What `kubectl get pods` shows in STATUS: the waiting or terminated reason before the phase. */
export function podStatus(pod) {
	if (pod.metadata?.deletionTimestamp) return "Terminating";
	const statuses = [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])];
	for (const each of pod.status?.containerStatuses ?? []) {
		const reason = each.state?.waiting?.reason ?? each.state?.terminated?.reason;
		if (reason && reason !== "Completed") return reason;
	}
	for (const each of pod.status?.initContainerStatuses ?? []) {
		const reason = each.state?.waiting?.reason;
		if (reason) return `Init:${reason}`;
	}
	if (statuses.some((each) => each.state?.terminated?.reason === "Completed") && pod.status?.phase === "Succeeded") return "Completed";
	return pod.status?.reason ?? pod.status?.phase ?? "Unknown";
}

/** ok, warn or error: how a row's status is coloured. */
export function health(kind, item) {
	if (kind === "pods") {
		const status = podStatus(item);
		if (/^(Running|Completed|Succeeded)$/.test(status)) {
			const ready = (item.status?.containerStatuses ?? []).every((each) => each.ready || each.state?.terminated);
			return status === "Running" && !ready ? "warn" : "ok";
		}
		if (/Pending|ContainerCreating|PodInitializing|Terminating|Init:/.test(status)) return "warn";
		return "error";
	}
	if (["deployments", "statefulsets", "replicasets", "deploymentconfigs"].includes(kind)) {
		const want = item.spec?.replicas ?? 0;
		const ready = item.status?.readyReplicas ?? 0;
		return ready >= want ? "ok" : ready === 0 && want > 0 ? "error" : "warn";
	}
	if (kind === "daemonsets") return (item.status?.numberReady ?? 0) >= (item.status?.desiredNumberScheduled ?? 0) ? "ok" : "warn";
	if (kind === "jobs") return item.status?.failed ? "error" : item.status?.succeeded ? "ok" : "warn";
	if (kind === "persistentvolumeclaims") return item.status?.phase === "Bound" ? "ok" : "warn";
	if (kind === "events") return item.type === "Warning" ? "warn" : "ok";
	if (kind === "nodes") return (item.status?.conditions ?? []).find((each) => each.type === "Ready")?.status === "True" ? "ok" : "error";
	return "";
}

const restarts = (pod) => (pod.status?.containerStatuses ?? []).reduce((sum, each) => sum + (each.restartCount ?? 0), 0);
const readyOf = (pod) => {
	const all = pod.status?.containerStatuses ?? pod.spec?.containers ?? [];
	return `${(pod.status?.containerStatuses ?? []).filter((each) => each.ready).length}/${all.length}`;
};
const images = (template) => (template?.spec?.containers ?? []).map((each) => each.image).join(", ");
const ports = (service) =>
	(service.spec?.ports ?? []).map((port) => `${port.port}${port.nodePort ? `:${port.nodePort}` : ""}/${port.protocol ?? "TCP"}`).join(", ");
const external = (service) =>
	[...(service.status?.loadBalancer?.ingress ?? []).map((each) => each.ip ?? each.hostname), ...(service.spec?.externalIPs ?? [])].join(", ") ||
	(service.spec?.type === "LoadBalancer" ? "<pending>" : "<none>");
const keys = (object) => Object.keys(object ?? {}).length;
const duration = (from, to) => {
	const start = Date.parse(from ?? "");
	if (Number.isNaN(start)) return "";
	const end = Date.parse(to ?? "") || Date.now();
	return age(new Date(start).toISOString(), end);
};
const created = (item) => item.metadata?.creationTimestamp;

/**
 * Each kind: its kubectl name, its title, whether it lives in a namespace, the columns of its
 * table, and what can be done to it.
 */
export const KINDS = [
	{
		id: "pods",
		title: "Pods",
		group: "Workloads",
		columns: [
			["Ready", readyOf],
			["Status", podStatus],
			["Restarts", restarts],
			["Age", (item) => age(created(item))],
			["Node", (item) => item.spec?.nodeName ?? ""],
			["IP", (item) => item.status?.podIP ?? ""],
		],
		logs: true,
		shell: true,
		forward: true,
		actions: ["delete"],
	},
	{
		id: "deployments",
		title: "Deployments",
		group: "Workloads",
		columns: [
			["Ready", (item) => `${item.status?.readyReplicas ?? 0}/${item.spec?.replicas ?? 0}`],
			["Up-to-date", (item) => item.status?.updatedReplicas ?? 0],
			["Available", (item) => item.status?.availableReplicas ?? 0],
			["Age", (item) => age(created(item))],
			["Images", (item) => images(item.spec?.template)],
		],
		logs: true,
		forward: true,
		actions: ["restart", "scale", "delete"],
	},
	{
		id: "statefulsets",
		title: "StatefulSets",
		group: "Workloads",
		columns: [
			["Ready", (item) => `${item.status?.readyReplicas ?? 0}/${item.spec?.replicas ?? 0}`],
			["Age", (item) => age(created(item))],
			["Images", (item) => images(item.spec?.template)],
		],
		logs: true,
		actions: ["restart", "scale", "delete"],
	},
	{
		id: "daemonsets",
		title: "DaemonSets",
		group: "Workloads",
		columns: [
			["Desired", (item) => item.status?.desiredNumberScheduled ?? 0],
			["Ready", (item) => item.status?.numberReady ?? 0],
			["Age", (item) => age(created(item))],
			["Images", (item) => images(item.spec?.template)],
		],
		logs: true,
		actions: ["restart", "delete"],
	},
	{
		id: "deploymentconfigs",
		title: "DeploymentConfigs",
		group: "Workloads",
		openshift: true,
		columns: [
			["Revision", (item) => item.status?.latestVersion ?? 0],
			["Ready", (item) => `${item.status?.readyReplicas ?? 0}/${item.spec?.replicas ?? 0}`],
			["Age", (item) => age(created(item))],
		],
		logs: true,
		actions: ["scale", "delete"],
	},
	{
		id: "jobs",
		title: "Jobs",
		group: "Workloads",
		columns: [
			["Completions", (item) => `${item.status?.succeeded ?? 0}/${item.spec?.completions ?? 1}`],
			["Duration", (item) => duration(item.status?.startTime, item.status?.completionTime)],
			["Age", (item) => age(created(item))],
		],
		logs: true,
		actions: ["delete"],
	},
	{
		id: "cronjobs",
		title: "CronJobs",
		group: "Workloads",
		columns: [
			["Schedule", (item) => item.spec?.schedule ?? ""],
			["Suspend", (item) => String(item.spec?.suspend ?? false)],
			["Active", (item) => (item.status?.active ?? []).length],
			["Last schedule", (item) => age(item.status?.lastScheduleTime)],
			["Age", (item) => age(created(item))],
		],
		actions: ["run", "delete"],
	},
	{
		id: "services",
		title: "Services",
		group: "Network",
		columns: [
			["Type", (item) => item.spec?.type ?? ""],
			["Cluster IP", (item) => item.spec?.clusterIP ?? ""],
			["External IP", external],
			["Ports", ports],
			["Age", (item) => age(created(item))],
		],
		forward: true,
		actions: ["delete"],
	},
	{
		id: "ingresses",
		title: "Ingresses",
		group: "Network",
		columns: [
			["Hosts", (item) => (item.spec?.rules ?? []).map((rule) => rule.host ?? "*").join(", ")],
			["Address", (item) => (item.status?.loadBalancer?.ingress ?? []).map((each) => each.ip ?? each.hostname).join(", ")],
			["Age", (item) => age(created(item))],
		],
		actions: ["delete"],
	},
	{
		id: "routes",
		title: "Routes",
		group: "Network",
		openshift: true,
		columns: [
			["Host", (item) => item.spec?.host ?? ""],
			["Path", (item) => item.spec?.path ?? ""],
			["Service", (item) => item.spec?.to?.name ?? ""],
			["TLS", (item) => item.spec?.tls?.termination ?? ""],
			["Age", (item) => age(created(item))],
		],
		actions: ["delete"],
	},
	{
		id: "configmaps",
		title: "ConfigMaps",
		group: "Configuration",
		columns: [
			["Data", (item) => keys(item.data) + keys(item.binaryData)],
			["Age", (item) => age(created(item))],
		],
		actions: ["delete"],
	},
	{
		id: "secrets",
		title: "Secrets",
		group: "Configuration",
		columns: [
			["Type", (item) => item.type ?? ""],
			["Data", (item) => keys(item.data)],
			["Age", (item) => age(created(item))],
		],
		actions: ["delete"],
	},
	{
		id: "persistentvolumeclaims",
		title: "PersistentVolumeClaims",
		group: "Storage",
		columns: [
			["Status", (item) => item.status?.phase ?? ""],
			["Volume", (item) => item.spec?.volumeName ?? ""],
			["Capacity", (item) => item.status?.capacity?.storage ?? ""],
			["Access modes", (item) => (item.spec?.accessModes ?? []).join(", ")],
			["Storage class", (item) => item.spec?.storageClassName ?? ""],
			["Age", (item) => age(created(item))],
		],
		actions: ["delete"],
	},
	{
		id: "horizontalpodautoscalers",
		title: "HorizontalPodAutoscalers",
		group: "Workloads",
		columns: [
			["Reference", (item) => `${item.spec?.scaleTargetRef?.kind ?? ""}/${item.spec?.scaleTargetRef?.name ?? ""}`],
			["Min", (item) => item.spec?.minReplicas ?? 1],
			["Max", (item) => item.spec?.maxReplicas ?? ""],
			["Replicas", (item) => item.status?.currentReplicas ?? 0],
			["Age", (item) => age(created(item))],
		],
		actions: ["delete"],
	},
	{
		id: "events",
		title: "Events",
		group: "Cluster",
		columns: [
			["Type", (item) => item.type ?? ""],
			["Reason", (item) => item.reason ?? ""],
			["Object", (item) => `${item.involvedObject?.kind ?? ""}/${item.involvedObject?.name ?? ""}`],
			["Message", (item) => item.message ?? ""],
			["Count", (item) => item.count ?? item.series?.count ?? 1],
			["Last seen", (item) => age(item.lastTimestamp ?? item.eventTime ?? item.metadata?.creationTimestamp)],
		],
		sort: (a, b) => Date.parse(b.lastTimestamp ?? b.eventTime ?? 0) - Date.parse(a.lastTimestamp ?? a.eventTime ?? 0),
		actions: [],
	},
	{
		id: "nodes",
		title: "Nodes",
		group: "Cluster",
		cluster: true,
		columns: [
			["Status", (item) => ((item.status?.conditions ?? []).find((each) => each.type === "Ready")?.status === "True" ? "Ready" : "NotReady") + (item.spec?.unschedulable ? ",SchedulingDisabled" : "")],
			["Roles", (item) => Object.keys(item.metadata?.labels ?? {}).filter((label) => label.startsWith("node-role.kubernetes.io/")).map((label) => label.split("/")[1]).join(",") || "<none>"],
			["Age", (item) => age(created(item))],
			["Version", (item) => item.status?.nodeInfo?.kubeletVersion ?? ""],
		],
		actions: [],
	},
];

export const kindOf = (id) =>
	KINDS.find((kind) => kind.id === id) ?? {
		id,
		title: id,
		group: "Other",
		custom: true,
		columns: [
			["Status", (item) => item.status?.phase ?? item.status?.state ?? (item.status?.conditions ?? []).find((each) => each.status === "True")?.type ?? ""],
			["Age", (item) => age(created(item))],
		],
		actions: ["delete"],
	};

/** The kind's name for `kubectl rollout`, `logs` and the like: deployment/name. */
export const singular = { pods: "pod", deployments: "deployment", statefulsets: "statefulset", daemonsets: "daemonset", deploymentconfigs: "dc", jobs: "job", cronjobs: "cronjob", services: "service", replicasets: "replicaset" };

/** A label selector as kubectl takes it: a=b,c=d. */
export function selectorOf(item) {
	const labels = item.spec?.selector?.matchLabels ?? (item.kind === "Service" || item.kind === "DeploymentConfig" ? item.spec?.selector : null) ?? {};
	return Object.entries(labels)
		.map(([key, value]) => `${key}=${value}`)
		.join(",");
}

/** The ports a pod or service can be reached on, for port forwarding. */
export function portsOf(item) {
	if (item.kind === "Service") return (item.spec?.ports ?? []).map((port) => ({ port: port.port, name: port.name ?? "" }));
	const containers = item.spec?.containers ?? item.spec?.template?.spec?.containers ?? [];
	return containers.flatMap((container) => (container.ports ?? []).map((port) => ({ port: port.containerPort, name: port.name ?? container.name })));
}

/** Rows that say something is wrong: pods not ready or crashing, workloads short of replicas. */
export function problems(kind, items) {
	return items.filter((item) => {
		const state = health(kind, item);
		return state === "error" || (state === "warn" && kind !== "events");
	});
}

/** Fields too long to send around and never needed to read the item. */
export function slim(item) {
	if (!item?.metadata) return item;
	const metadata = { ...item.metadata };
	delete metadata.managedFields;
	if (metadata.annotations) {
		const annotations = { ...metadata.annotations };
		delete annotations["kubectl.kubernetes.io/last-applied-configuration"];
		metadata.annotations = annotations;
	}
	return { ...item, metadata };
}
