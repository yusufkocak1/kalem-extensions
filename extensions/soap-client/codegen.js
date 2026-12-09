/** A SOAP call written as code: cURL, PowerShell, Python, Java, Spring WS, C# and Node. */

export const TARGETS = [
	{ id: "curl", label: "cURL" },
	{ id: "powershell", label: "PowerShell" },
	{ id: "python", label: "Python (requests)" },
	{ id: "zeep", label: "Python (zeep)" },
	{ id: "java", label: "Java (HttpClient)" },
	{ id: "spring", label: "Spring WS" },
	{ id: "csharp", label: "C# (HttpClient)" },
	{ id: "node", label: "Node.js (fetch)" },
];

const ENV = {
	authorization: "SOAP_AUTHORIZATION",
	apiKey: "SOAP_API_KEY",
	username: "SOAP_USERNAME",
	password: "SOAP_PASSWORD",
	token: "SOAP_TOKEN",
};

/** Which header values are secrets, and the environment variable each is read from. */
function secretHeaders(call) {
	if (!call.hideSecrets) return {};
	const out = {};
	const { auth } = call;
	for (const name of Object.keys(call.headers)) {
		if (/^authorization$/i.test(name) && (auth.type === "basic" || auth.type === "bearer"))
			out[name] = ENV.authorization;
		if (auth.type === "apikey" && name.toLowerCase() === auth.key.trim().toLowerCase()) out[name] = ENV.apiKey;
	}
	return out;
}

const bash = (text) => `'${text.replaceAll("'", "'\\''")}'`;
const ps = (text) => `'${text.replaceAll("'", "''")}'`;
const dq = (text) => JSON.stringify(text);
const pyBlock = (text) => `"""${text.replaceAll("\\", "\\\\").replaceAll('"""', '\\"\\"\\"')}"""`;
const javaBlock = (text) =>
	`"""\n${text.replaceAll("\\", "\\\\").replaceAll('"""', '\\"""')}"""`;
const csVerbatim = (text) => `@"${text.replaceAll('"', '""')}"`;
const jsTemplate = (text) => `\`${text.replaceAll("\\", "\\\\").replaceAll("`", "\\`").replaceAll("${", "\\${")}\``;

const wsseNote = (call, comment) =>
	call.auth.type === "wsse"
		? `${comment} WS-Security: Nonce and Created are this moment's; make a fresh header for each call.\n`
		: "";

function curl(call) {
	const secrets = secretHeaders(call);
	const lines = [`curl -X POST ${bash(call.endpoint)}`];
	for (const [name, value] of Object.entries(call.headers))
		lines.push(secrets[name] ? `-H "${name}: $${secrets[name]}"` : `-H ${bash(`${name}: ${value}`)}`);
	lines.push("--data-binary @- <<'XML'");
	return `${wsseNote(call, "#")}${lines.join(" \\\n  ")}\n${call.envelope}\nXML\n`;
}

function powershell(call) {
	const secrets = secretHeaders(call);
	const headers = Object.entries(call.headers)
		.filter(([name]) => !/^content-type$/i.test(name))
		.map(([name, value]) => `  ${ps(name)} = ${secrets[name] ? `$env:${secrets[name]}` : ps(value)}`);
	const type = Object.entries(call.headers).find(([name]) => /^content-type$/i.test(name))?.[1] ?? "text/xml";
	return `${wsseNote(call, "#")}$body = @'
${call.envelope}
'@
$headers = @{
${headers.join("\n")}
}
$response = Invoke-WebRequest -Method Post -Uri ${ps(call.endpoint)} -Headers $headers -ContentType ${ps(type)} -Body ([Text.Encoding]::UTF8.GetBytes($body))
$response.Content
`;
}

function python(call) {
	const secrets = secretHeaders(call);
	const headers = Object.entries(call.headers).map(
		([name, value]) => `    ${dq(name)}: ${secrets[name] ? `os.environ[${dq(secrets[name])}]` : dq(value)},`,
	);
	return `${wsseNote(call, "#")}${Object.keys(secrets).length ? "import os\n\n" : ""}import requests

envelope = ${pyBlock(call.envelope)}

response = requests.post(
    ${dq(call.endpoint)},
    data=envelope.encode("utf-8"),
    headers={
${headers.join("\n")}
    },
    timeout=60,
)
print(response.status_code)
print(response.text)
`;
}

/** The body's first element as keyword arguments: nested dicts, repeated elements as lists. */
export function bodyParams(envelope) {
	const doc = new DOMParser().parseFromString(String(envelope ?? "").trim(), "application/xml");
	if (doc.querySelector("parsererror")) return null;
	const body = [...(doc.documentElement?.children ?? [])].find((each) => each.localName === "Body");
	const operation = body?.children[0];
	if (!operation) return null;
	const valueOf = (element) => {
		const kids = [...element.children];
		if (kids.length === 0) return element.textContent.trim();
		const out = {};
		for (const kid of kids) {
			const value = valueOf(kid);
			if (Object.hasOwn(out, kid.localName)) {
				if (!Array.isArray(out[kid.localName])) out[kid.localName] = [out[kid.localName]];
				out[kid.localName].push(value);
			} else out[kid.localName] = value;
		}
		return out;
	};
	return { operation: operation.localName, params: valueOf(operation) };
}

const pyValue = (value, depth) => {
	const pad = "    ".repeat(depth + 1);
	const end = "    ".repeat(depth);
	if (Array.isArray(value)) return `[\n${value.map((each) => `${pad}${pyValue(each, depth + 1)},`).join("\n")}\n${end}]`;
	if (value && typeof value === "object")
		return `{\n${Object.entries(value).map(([k, v]) => `${pad}${dq(k)}: ${pyValue(v, depth + 1)},`).join("\n")}\n${end}}`;
	return dq(value);
};

function zeep(call) {
	if (!/^https?:/i.test(call.wsdlUrl ?? ""))
		return "# zeep reads the service from its WSDL; this request has no WSDL address.\n";
	const found = bodyParams(call.typedEnvelope);
	const { auth } = call;
	const secret = (name, value) => (call.hideSecrets ? `os.environ[${dq(name)}]` : dq(value));
	const imports = ["from zeep import Client"];
	const setup = [];
	let client = `Client(${dq(call.wsdlUrl)}`;
	if (auth.type === "basic" || auth.type === "bearer" || auth.type === "apikey" || Object.keys(call.extraHeaders).length) {
		imports.push("from requests import Session", "from zeep.transports import Transport");
		setup.push("session = Session()");
		if (auth.type === "basic") {
			imports.push("from requests.auth import HTTPBasicAuth");
			setup.push(`session.auth = HTTPBasicAuth(${secret(ENV.username, auth.username)}, ${secret(ENV.password, auth.password)})`);
		}
		if (auth.type === "bearer")
			setup.push(`session.headers["Authorization"] = "Bearer " + ${secret(ENV.token, auth.token)}`);
		if (auth.type === "apikey") setup.push(`session.headers[${dq(auth.key)}] = ${secret(ENV.apiKey, auth.value)}`);
		for (const [name, value] of Object.entries(call.extraHeaders)) setup.push(`session.headers[${dq(name)}] = ${dq(value)}`);
		client += ", transport=Transport(session=session)";
	}
	if (auth.type === "wsse") {
		imports.push("from zeep.wsse.username import UsernameToken");
		client += `, wsse=UsernameToken(${secret(ENV.username, auth.username)}, ${secret(ENV.password, auth.password)}, use_digest=${auth.passwordType === "PasswordDigest" ? "True" : "False"})`;
	}
	client += ")";
	if (call.hideSecrets && auth.type !== "none") imports.unshift("import os");
	const params = found && typeof found.params === "object" ? found.params : {};
	const args = Object.entries(params)
		.map(([key, value]) => `    ${/^[A-Za-z_]\w*$/.test(key) ? key : `**{${dq(key)}: None}`}=${pyValue(value, 1)},`)
		.join("\n");
	const service =
		call.binding && call.defaultEndpoint && call.endpoint !== call.defaultEndpoint
			? `client.create_service(${dq(call.binding)}, ${dq(call.endpoint)})`
			: "client.service";
	return `${imports.join("\n")}

${setup.length ? `${setup.join("\n")}\n` : ""}client = ${client}
service = ${service}
result = service.${found?.operation ?? call.operation}(
${args}
)
print(result)
`;
}

function java(call) {
	const secrets = secretHeaders(call);
	const headers = Object.entries(call.headers)
		.map(([name, value]) => `        .header(${dq(name)}, ${secrets[name] ? `System.getenv(${dq(secrets[name])})` : dq(value)})`)
		.join("\n");
	return `${wsseNote(call, "//")}import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;

public class SoapCall {
    public static void main(String[] args) throws Exception {
        String envelope = ${javaBlock(call.envelope)};
        HttpRequest request = HttpRequest.newBuilder(URI.create(${dq(call.endpoint)}))
        .timeout(Duration.ofSeconds(60))
${headers}
        .POST(HttpRequest.BodyPublishers.ofString(envelope))
        .build();
        HttpResponse<String> response = HttpClient.newHttpClient().send(request, HttpResponse.BodyHandlers.ofString());
        System.out.println(response.statusCode());
        System.out.println(response.body());
    }
}
`;
}

/** The body's content alone, as Spring WS sends it inside its own envelope. */
export function payloadOf(envelope) {
	const doc = new DOMParser().parseFromString(String(envelope ?? "").trim(), "application/xml");
	if (doc.querySelector("parsererror")) return envelope;
	const body = [...(doc.documentElement?.children ?? [])].find((each) => each.localName === "Body");
	const first = body?.children[0];
	if (!first) return "";
	const copy = first.cloneNode(true);
	for (let node = first.parentElement; node; node = node.parentElement)
		for (const attr of node.attributes)
			if (attr.name.startsWith("xmlns") && !copy.hasAttribute(attr.name)) copy.setAttribute(attr.name, attr.value);
	return new XMLSerializer().serializeToString(copy);
}

function spring(call) {
	const { auth } = call;
	const secret = (name, value) => (call.hideSecrets ? `System.getenv(${dq(name)})` : dq(value));
	const headers = [];
	if (auth.type === "basic")
		headers.push(
			`connection.addRequestHeader("Authorization", "Basic " + Base64.getEncoder().encodeToString((${secret(ENV.username, auth.username)} + ":" + ${secret(ENV.password, auth.password)}).getBytes(StandardCharsets.UTF_8)));`,
		);
	if (auth.type === "bearer") headers.push(`connection.addRequestHeader("Authorization", "Bearer " + ${secret(ENV.token, auth.token)});`);
	if (auth.type === "apikey") headers.push(`connection.addRequestHeader(${dq(auth.key)}, ${secret(ENV.apiKey, auth.value)});`);
	for (const [name, value] of Object.entries(call.extraHeaders)) headers.push(`connection.addRequestHeader(${dq(name)}, ${dq(value)});`);
	const wsse = auth.type === "wsse";
	const imports = [
		"import java.io.StringReader;",
		...(auth.type === "basic" ? ["import java.nio.charset.StandardCharsets;", "import java.util.Base64;"] : []),
		"import javax.xml.transform.stream.StreamResult;",
		"import javax.xml.transform.stream.StreamSource;",
		"import java.io.StringWriter;",
		...(call.version === "1.2"
			? ["import org.springframework.ws.soap.SoapVersion;", "import org.springframework.ws.soap.saaj.SaajSoapMessageFactory;"]
			: []),
		...(wsse
			? [
					"import org.apache.wss4j.dom.WSConstants;",
					"import org.springframework.ws.client.support.interceptor.ClientInterceptor;",
					"import org.springframework.ws.soap.security.wss4j2.Wss4jSecurityInterceptor;",
				]
			: []),
		"import org.springframework.ws.client.core.WebServiceTemplate;",
		"import org.springframework.ws.soap.SoapMessage;",
		...(headers.length ? ["import org.springframework.ws.transport.HeadersAwareSenderWebServiceConnection;", "import org.springframework.ws.transport.context.TransportContextHolder;"] : []),
	];
	const factory =
		call.version === "1.2"
			? `        SaajSoapMessageFactory factory = new SaajSoapMessageFactory();
        factory.setSoapVersion(SoapVersion.SOAP_12);
        factory.afterPropertiesSet();
        WebServiceTemplate template = new WebServiceTemplate(factory);
`
			: "        WebServiceTemplate template = new WebServiceTemplate();\n";
	const security = wsse
		? `        Wss4jSecurityInterceptor security = new Wss4jSecurityInterceptor();
        security.setSecurementActions("${auth.timestamp ? "Timestamp UsernameToken" : "UsernameToken"}");
        security.setSecurementUsername(${secret(ENV.username, auth.username)});
        security.setSecurementPassword(${secret(ENV.password, auth.password)});
        security.setSecurementPasswordType(WSConstants.${auth.passwordType === "PasswordDigest" ? "PW_DIGEST" : "PW_TEXT"});
${auth.timestamp ? `        security.setSecurementTimeToLive(${Number(auth.ttl) || 300});\n` : ""}        security.afterPropertiesSet();
        template.setInterceptors(new ClientInterceptor[] { security });
`
		: "";
	return `${imports.join("\n")}

public class SoapCall {
    public static void main(String[] args) throws Exception {
${factory}${security}        String payload = ${javaBlock(payloadOf(call.typedEnvelope))};
        StringWriter result = new StringWriter();
        template.sendSourceAndReceiveToResult(${dq(call.endpoint)}, new StreamSource(new StringReader(payload)), message -> {
            ${call.action ? `((SoapMessage) message).setSoapAction(${dq(call.action)});` : ""}${
				headers.length
					? `
            HeadersAwareSenderWebServiceConnection connection = (HeadersAwareSenderWebServiceConnection) TransportContextHolder.getTransportContext().getConnection();
            ${headers.join("\n            ")}`
					: ""
			}
        }, new StreamResult(result));
        System.out.println(result);
    }
}
`;
}

function csharp(call) {
	const secrets = secretHeaders(call);
	const type = Object.entries(call.headers).find(([name]) => /^content-type$/i.test(name))?.[1] ?? "text/xml; charset=utf-8";
	const media = type.split(";")[0].trim();
	const extras = /action="([^"]*)"/.exec(type);
	const headers = Object.entries(call.headers)
		.filter(([name]) => !/^content-type$/i.test(name))
		.map(
			([name, value]) =>
				`request.Headers.TryAddWithoutValidation(${dq(name)}, ${secrets[name] ? `Environment.GetEnvironmentVariable(${dq(secrets[name])})` : dq(value)});`,
		);
	return `${wsseNote(call, "//")}using System.Net.Http.Headers;
using System.Text;

var envelope = ${csVerbatim(call.envelope)};
using var client = new HttpClient();
using var request = new HttpRequestMessage(HttpMethod.Post, ${dq(call.endpoint)});
request.Content = new StringContent(envelope, Encoding.UTF8, ${dq(media)});
${extras ? `request.Content.Headers.ContentType!.Parameters.Add(new NameValueHeaderValue("action", ${dq(`"${extras[1]}"`)}));\n` : ""}${headers.join("\n")}
using var response = await client.SendAsync(request);
Console.WriteLine((int)response.StatusCode);
Console.WriteLine(await response.Content.ReadAsStringAsync());
`;
}

function node(call) {
	const secrets = secretHeaders(call);
	const headers = Object.entries(call.headers).map(
		([name, value]) => `    ${dq(name)}: ${secrets[name] ? `process.env.${secrets[name]}` : dq(value)},`,
	);
	return `${wsseNote(call, "//")}const envelope = ${jsTemplate(call.envelope)};

const response = await fetch(${dq(call.endpoint)}, {
  method: "POST",
  headers: {
${headers.join("\n")}
  },
  body: envelope,
});
console.log(response.status);
console.log(await response.text());
`;
}

const WRITERS = { curl, powershell, python, zeep, java, spring, csharp, node };

/**
 * `call`: `{ endpoint, version, action, headers (as sent), envelope (as sent), typedEnvelope
 * (before WS-Security), extraHeaders, auth, wsdlUrl, defaultEndpoint, operation, hideSecrets }`.
 */
export function codeFor(target, call) {
	return (WRITERS[target] ?? curl)(call);
}
