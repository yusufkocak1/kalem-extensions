/** The databases Kalem knows: their JDBC driver on Maven Central and how their URL is written. */

export const TYPES = [
	{
		id: "postgresql",
		name: "PostgreSQL",
		port: 5432,
		maven: "org.postgresql:postgresql:42.7.15",
		url: "jdbc:postgresql://{host}:{port}/{database}",
		database: "postgres",
	},
	{
		id: "oracle",
		name: "Oracle",
		port: 1521,
		maven: "com.oracle.database.jdbc:ojdbc11:23.26.4.0.0",
		url: "jdbc:oracle:thin:@//{host}:{port}/{database}",
		database: "ORCLPDB1",
		databaseLabel: "Service name",
	},
	{
		id: "sqlserver",
		name: "SQL Server",
		port: 1433,
		maven: "com.microsoft.sqlserver:mssql-jdbc:13.6.3.jre11",
		url: "jdbc:sqlserver://{host}:{port};databaseName={database};encrypt=true;trustServerCertificate=true",
		database: "master",
	},
	{
		id: "mysql",
		name: "MySQL",
		port: 3306,
		maven: "com.mysql:mysql-connector-j:9.7.0",
		url: "jdbc:mysql://{host}:{port}/{database}",
		database: "",
	},
	{
		id: "mariadb",
		name: "MariaDB",
		port: 3306,
		maven: "org.mariadb.jdbc:mariadb-java-client:3.5.11",
		url: "jdbc:mariadb://{host}:{port}/{database}",
		database: "",
	},
	{
		id: "db2",
		name: "Db2",
		port: 50000,
		maven: "com.ibm.db2:jcc:12.1.5.0",
		url: "jdbc:db2://{host}:{port}/{database}",
		database: "SAMPLE",
	},
	{
		id: "h2",
		name: "H2",
		file: true,
		maven: "com.h2database:h2:2.5.252",
		url: "jdbc:h2:{file}",
		filePlaceholder: "/path/to/data (without .mv.db), or mem:test",
	},
	{
		id: "sqlite",
		name: "SQLite",
		file: true,
		maven: "org.xerial:sqlite-jdbc:3.54.1.0",
		url: "jdbc:sqlite:{file}",
		filePlaceholder: "/path/to/data.db",
	},
	{
		id: "custom",
		name: "Other (JDBC URL)",
		custom: true,
		maven: "",
		url: "",
	},
];

export const typeOf = (id) => TYPES.find((each) => each.id === id) ?? TYPES.at(-1);

/** `group:artifact:version` → its jar's place in a Maven repository, and the file name. */
export function mavenJar(coordinates, repository = "https://repo1.maven.org/maven2") {
	const parts = String(coordinates ?? "").trim().split(":");
	if (parts.length < 3 || parts.some((part) => part === "" || /[\\/\s]/.test(part)))
		throw new Error(`"${coordinates}" is not group:artifact:version.`);
	const [group, artifact, version] = parts;
	const file = `${artifact}-${version}.jar`;
	const url = `${repository.replace(/\/+$/, "")}/${group.replaceAll(".", "/")}/${artifact}/${version}/${file}`;
	return { file, url, sha1: `${url}.sha1` };
}

/** The connection's JDBC URL: its own, or the type's filled in. */
export function urlOf(connection) {
	const type = typeOf(connection.type);
	if (type.custom || (connection.url ?? "").trim() !== "") return (connection.url ?? "").trim();
	return type.url
		.replace("{host}", connection.host || "localhost")
		.replace("{port}", String(connection.port || type.port || ""))
		.replace("{database}", connection.database ?? "")
		.replace("{file}", connection.file ?? "")
		.replace(/\/$/, "");
}

let counter = 0;

export function normalizeConnection(raw = {}) {
	const type = typeOf(raw.type);
	const port = Number(raw.port);
	return {
		id: typeof raw.id === "string" && raw.id !== "" ? raw.id : `c${Date.now().toString(36)}${(++counter).toString(36)}`,
		name: String(raw.name ?? "").trim() || type.name,
		type: type.id,
		host: String(raw.host ?? "localhost").trim(),
		port: Number.isInteger(port) && port > 0 ? port : (type.port ?? null),
		database: String(raw.database ?? type.database ?? "").trim(),
		file: String(raw.file ?? "").trim(),
		url: String(raw.url ?? "").trim(),
		user: String(raw.user ?? "").trim(),
		savePassword: raw.savePassword === true,
		password: raw.savePassword === true ? String(raw.password ?? "") : "",
		readOnly: raw.readOnly === true,
		autoCommit: raw.autoCommit !== false,
		maven: String(raw.maven ?? type.maven).trim(),
		jars: (Array.isArray(raw.jars) ? raw.jars : []).map(String).filter(Boolean),
		driverClass: String(raw.driverClass ?? "").trim(),
		properties: String(raw.properties ?? "").trim(),
		color: typeof raw.color === "string" ? raw.color : "",
	};
}

/** `key=value` lines → an object. */
export function parseProperties(text) {
	const out = {};
	for (const line of String(text ?? "").split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("#")) continue;
		const at = trimmed.indexOf("=");
		if (at > 0) out[trimmed.slice(0, at).trim()] = trimmed.slice(at + 1).trim();
	}
	return out;
}
