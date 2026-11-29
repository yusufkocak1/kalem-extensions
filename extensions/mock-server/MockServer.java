import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.PrintStream;
import java.net.InetSocketAddress;
import java.net.ProxySelector;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

/**
 * The HTTP side of Kalem's Mock Server. Kalem sends commands as JSON lines on stdin
 * (start, stop, respond, proxy); each request that comes in goes out on stdout as a JSON
 * line and waits for Kalem's answer.
 */
public class MockServer {
    static final int MAX_BODY = 4 * 1024 * 1024;
    static final int LOGGED_BODY = 256 * 1024;
    static final long ANSWER_TIMEOUT_MS = 30_000;
    static final Set<String> HOP_BY_HOP = Set.of(
        "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer",
        "transfer-encoding", "upgrade", "host", "content-length", "expect");

    static final PrintStream OUT = new PrintStream(System.out, true, StandardCharsets.UTF_8);
    static final Map<String, HttpServer> SERVERS = new ConcurrentHashMap<>();
    static final Map<Long, CompletableFuture<Map<String, Object>>> WAITING = new ConcurrentHashMap<>();
    static final AtomicLong NEXT = new AtomicLong();
    static final HttpClient CLIENT = HttpClient.newBuilder()
        .proxy(ProxySelector.getDefault())
        .followRedirects(HttpClient.Redirect.NEVER)
        .connectTimeout(Duration.ofSeconds(10))
        .build();

    public static void main(String[] args) throws Exception {
        emit(Map.of("event", "ready", "java", System.getProperty("java.version")));
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String line;
        while ((line = in.readLine()) != null) {
            if (line.isBlank()) continue;
            try {
                handle(Json.object(Json.parse(line)));
            } catch (Exception error) {
                emit(Map.of("event", "log", "message", String.valueOf(error)));
            }
        }
        for (HttpServer server : SERVERS.values()) server.stop(0);
        System.exit(0);
    }

    static void emit(Map<String, ?> message) {
        String text = Json.write(message);
        synchronized (OUT) {
            OUT.println(text);
        }
    }

    static void handle(Map<String, Object> command) {
        String op = Json.string(command.get("op"));
        switch (op) {
            case "start" -> start(Json.string(command.get("id")), Json.string(command.get("host")),
                (int) Json.number(command.get("port")));
            case "stop" -> stop(Json.string(command.get("id")));
            case "respond", "proxy" -> {
                CompletableFuture<Map<String, Object>> waiting =
                    WAITING.remove((long) Json.number(command.get("rid")));
                if (waiting != null) waiting.complete(command);
            }
            default -> emit(Map.of("event", "log", "message", "Unknown op: " + op));
        }
    }

    static void start(String id, String host, int port) {
        stop(id);
        try {
            HttpServer server = HttpServer.create(new InetSocketAddress(host.isEmpty() ? "127.0.0.1" : host, port), 64);
            server.setExecutor(Executors.newCachedThreadPool(runnable -> {
                Thread thread = new Thread(runnable, "mock-" + id);
                thread.setDaemon(true);
                return thread;
            }));
            server.createContext("/", exchange -> serve(id, exchange));
            server.start();
            SERVERS.put(id, server);
            emit(Map.of("event", "started", "id", id, "port", server.getAddress().getPort()));
        } catch (Exception error) {
            emit(Map.of("event", "failed", "id", id, "message", String.valueOf(error.getMessage())));
        }
    }

    static void stop(String id) {
        HttpServer server = SERVERS.remove(id);
        if (server == null) return;
        server.stop(0);
        emit(Map.of("event", "stopped", "id", id));
    }

    static void serve(String serverId, HttpExchange exchange) {
        long rid = NEXT.incrementAndGet();
        try (exchange) {
            byte[] body = readAll(exchange.getRequestBody(), MAX_BODY);
            CompletableFuture<Map<String, Object>> answer = new CompletableFuture<>();
            WAITING.put(rid, answer);
            Map<String, Object> request = new LinkedHashMap<>();
            request.put("event", "request");
            request.put("rid", rid);
            request.put("server", serverId);
            request.put("method", exchange.getRequestMethod());
            request.put("path", exchange.getRequestURI().getRawPath());
            request.put("query", exchange.getRequestURI().getRawQuery() == null ? "" : exchange.getRequestURI().getRawQuery());
            request.put("headers", headersOf(exchange.getRequestHeaders()));
            putBody(request, body, MAX_BODY);
            request.put("remote", exchange.getRemoteAddress().getAddress().getHostAddress());
            emit(request);

            Map<String, Object> reply;
            try {
                reply = answer.get(ANSWER_TIMEOUT_MS, TimeUnit.MILLISECONDS);
            } catch (Exception timeout) {
                WAITING.remove(rid);
                send(exchange, 504, Map.of("Content-Type", List.of("text/plain; charset=utf-8")),
                    "Kalem did not answer in time.".getBytes(StandardCharsets.UTF_8));
                return;
            }
            long delay = (long) Json.number(reply.get("delayMs"));
            if (delay > 0) Thread.sleep(Math.min(delay, 120_000));
            if ("proxy".equals(reply.get("op"))) proxy(rid, exchange, Json.string(reply.get("target")), body);
            else {
                byte[] bytes = Boolean.TRUE.equals(reply.get("base64"))
                    ? Base64.getDecoder().decode(Json.string(reply.get("body")))
                    : Json.string(reply.get("body")).getBytes(StandardCharsets.UTF_8);
                send(exchange, (int) Json.number(reply.get("status")), headerLists(reply.get("headers")), bytes);
            }
        } catch (Exception error) {
            emit(Map.of("event", "log", "message", "Request " + rid + ": " + error));
        }
    }

    static void proxy(long rid, HttpExchange exchange, String target, byte[] body) throws Exception {
        long started = System.nanoTime();
        String query = exchange.getRequestURI().getRawQuery();
        String url = target.replaceAll("/+$", "") + exchange.getRequestURI().getRawPath() + (query == null ? "" : "?" + query);
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("event", "proxied");
        result.put("rid", rid);
        result.put("url", url);
        try {
            HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(url))
                .timeout(Duration.ofSeconds(60))
                .method(exchange.getRequestMethod(), body.length == 0
                    ? HttpRequest.BodyPublishers.noBody()
                    : HttpRequest.BodyPublishers.ofByteArray(body));
            exchange.getRequestHeaders().forEach((name, values) -> {
                if (HOP_BY_HOP.contains(name.toLowerCase())) return;
                for (String value : values) {
                    try {
                        builder.header(name, value);
                    } catch (IllegalArgumentException restricted) {
                        // Headers HttpClient sets itself.
                    }
                }
            });
            HttpResponse<byte[]> response = CLIENT.send(builder.build(), HttpResponse.BodyHandlers.ofByteArray());
            Map<String, List<String>> headers = new LinkedHashMap<>();
            response.headers().map().forEach((name, values) -> {
                if (!HOP_BY_HOP.contains(name.toLowerCase()) && !name.startsWith(":")) headers.put(name, values);
            });
            send(exchange, response.statusCode(), headers, response.body());
            result.put("status", response.statusCode());
            result.put("headers", headers);
            putBody(result, response.body(), LOGGED_BODY);
        } catch (Exception error) {
            String message = error.getMessage() == null ? error.toString() : error.getMessage();
            send(exchange, 502, Map.of("Content-Type", List.of("text/plain; charset=utf-8")),
                ("Could not reach " + url + ": " + message).getBytes(StandardCharsets.UTF_8));
            result.put("status", 502);
            result.put("error", message);
        }
        result.put("ms", (System.nanoTime() - started) / 1_000_000);
        emit(result);
    }

    static void send(HttpExchange exchange, int status, Map<String, List<String>> headers, byte[] body) throws Exception {
        headers.forEach((name, values) -> {
            if (!name.equalsIgnoreCase("content-length") && !name.equalsIgnoreCase("transfer-encoding"))
                exchange.getResponseHeaders().put(name, values);
        });
        boolean empty = body.length == 0 || exchange.getRequestMethod().equals("HEAD") || status == 204 || status == 304;
        exchange.sendResponseHeaders(status < 100 ? 500 : status, empty ? -1 : body.length);
        if (!empty) {
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(body);
            }
        }
    }

    static void putBody(Map<String, Object> target, byte[] body, int limit) {
        byte[] kept = body.length > limit ? java.util.Arrays.copyOf(body, limit) : body;
        String text = utf8(kept);
        if (text != null) {
            target.put("body", text);
        } else {
            target.put("body", Base64.getEncoder().encodeToString(kept));
            target.put("base64", true);
        }
        if (body.length > limit) target.put("truncated", body.length);
    }

    static String utf8(byte[] bytes) {
        try {
            return StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(bytes)).toString();
        } catch (CharacterCodingException binary) {
            return null;
        }
    }

    static byte[] readAll(InputStream in, int limit) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[16384];
        int read;
        while ((read = in.read(buffer)) != -1) {
            if (out.size() + read > limit) throw new IllegalStateException("The request body is larger than " + limit + " bytes.");
            out.write(buffer, 0, read);
        }
        return out.toByteArray();
    }

    static Map<String, Object> headersOf(Map<String, List<String>> headers) {
        Map<String, Object> result = new LinkedHashMap<>();
        headers.forEach((name, values) -> result.put(name, new ArrayList<Object>(values)));
        return result;
    }

    static Map<String, List<String>> headerLists(Object raw) {
        Map<String, List<String>> result = new LinkedHashMap<>();
        if (!(raw instanceof Map<?, ?> map)) return result;
        map.forEach((name, value) -> {
            List<String> values = new ArrayList<>();
            if (value instanceof List<?> list) for (Object each : list) values.add(String.valueOf(each));
            else values.add(String.valueOf(value));
            result.put(String.valueOf(name), values);
        });
        return result;
    }
}

/** Just enough JSON for the lines between Kalem and this program. */
final class Json {
    private final String text;
    private int at;

    private Json(String text) {
        this.text = text;
    }

    static Object parse(String text) {
        Json json = new Json(text);
        Object value = json.value();
        json.space();
        if (json.at != text.length()) throw new IllegalArgumentException("Extra text after JSON at " + json.at);
        return value;
    }

    @SuppressWarnings("unchecked")
    static Map<String, Object> object(Object value) {
        return value instanceof Map<?, ?> ? (Map<String, Object>) value : new LinkedHashMap<>();
    }

    static String string(Object value) {
        return value == null ? "" : value instanceof Double number && number == Math.rint(number)
            ? String.valueOf(number.longValue()) : String.valueOf(value);
    }

    static double number(Object value) {
        if (value instanceof Number number) return number.doubleValue();
        try {
            return Double.parseDouble(String.valueOf(value));
        } catch (Exception notNumber) {
            return 0;
        }
    }

    private void space() {
        while (at < text.length() && Character.isWhitespace(text.charAt(at))) at++;
    }

    private Object value() {
        space();
        if (at >= text.length()) throw new IllegalArgumentException("Unexpected end of JSON");
        char c = text.charAt(at);
        if (c == '{') {
            at++;
            Map<String, Object> map = new LinkedHashMap<>();
            space();
            if (text.charAt(at) == '}') {
                at++;
                return map;
            }
            while (true) {
                space();
                String key = (String) value();
                space();
                expect(':');
                map.put(key, value());
                space();
                if (text.charAt(at) == ',') {
                    at++;
                    continue;
                }
                expect('}');
                return map;
            }
        }
        if (c == '[') {
            at++;
            List<Object> list = new ArrayList<>();
            space();
            if (text.charAt(at) == ']') {
                at++;
                return list;
            }
            while (true) {
                list.add(value());
                space();
                if (text.charAt(at) == ',') {
                    at++;
                    continue;
                }
                expect(']');
                return list;
            }
        }
        if (c == '"') {
            at++;
            StringBuilder out = new StringBuilder();
            while (true) {
                char ch = text.charAt(at++);
                if (ch == '"') return out.toString();
                if (ch != '\\') {
                    out.append(ch);
                    continue;
                }
                char escaped = text.charAt(at++);
                switch (escaped) {
                    case 'n' -> out.append('\n');
                    case 't' -> out.append('\t');
                    case 'r' -> out.append('\r');
                    case 'b' -> out.append('\b');
                    case 'f' -> out.append('\f');
                    case 'u' -> {
                        out.append((char) Integer.parseInt(text.substring(at, at + 4), 16));
                        at += 4;
                    }
                    default -> out.append(escaped);
                }
            }
        }
        if (text.startsWith("true", at)) {
            at += 4;
            return Boolean.TRUE;
        }
        if (text.startsWith("false", at)) {
            at += 5;
            return Boolean.FALSE;
        }
        if (text.startsWith("null", at)) {
            at += 4;
            return null;
        }
        int start = at;
        while (at < text.length() && "+-0123456789.eE".indexOf(text.charAt(at)) >= 0) at++;
        if (start == at) throw new IllegalArgumentException("Unexpected '" + c + "' in JSON at " + at);
        return Double.parseDouble(text.substring(start, at));
    }

    private void expect(char c) {
        if (text.charAt(at) != c) throw new IllegalArgumentException("Expected '" + c + "' in JSON at " + at);
        at++;
    }

    static String write(Object value) {
        StringBuilder out = new StringBuilder();
        write(out, value);
        return out.toString();
    }

    private static void write(StringBuilder out, Object value) {
        if (value == null) out.append("null");
        else if (value instanceof Boolean || value instanceof Integer || value instanceof Long) out.append(value);
        else if (value instanceof Number number) {
            double d = number.doubleValue();
            if (Double.isNaN(d) || Double.isInfinite(d)) out.append("null");
            else if (d == Math.rint(d) && Math.abs(d) < 1e15) out.append((long) d);
            else out.append(d);
        } else if (value instanceof Map<?, ?> map) {
            out.append('{');
            boolean first = true;
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                if (!first) out.append(',');
                first = false;
                writeString(out, String.valueOf(entry.getKey()));
                out.append(':');
                write(out, entry.getValue());
            }
            out.append('}');
        } else if (value instanceof Iterable<?> list) {
            out.append('[');
            boolean first = true;
            for (Object each : list) {
                if (!first) out.append(',');
                first = false;
                write(out, each);
            }
            out.append(']');
        } else writeString(out, String.valueOf(value));
    }

    private static void writeString(StringBuilder out, String text) {
        out.append('"');
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            switch (c) {
                case '"' -> out.append("\\\"");
                case '\\' -> out.append("\\\\");
                case '\n' -> out.append("\\n");
                case '\r' -> out.append("\\r");
                case '\t' -> out.append("\\t");
                default -> {
                    if (c < 0x20 || c == 0x2028 || c == 0x2029) out.append(String.format("\\u%04x", (int) c));
                    else out.append(c);
                }
            }
        }
        out.append('"');
    }
}
