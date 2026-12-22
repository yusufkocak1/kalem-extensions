import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.PrintStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;

/**
 * Kalem's way to Redis: the RESP protocol over a socket (TLS when asked), driven by commands in
 * JSON lines on stdin (connect, run, close). Each command's answer goes out on stdout with its id.
 */
public class RedisBridge {
    static final PrintStream OUT = new PrintStream(System.out, true, StandardCharsets.UTF_8);
    static final int MAX_STRING = 512 * 1024;
    static final Map<String, Session> SESSIONS = new ConcurrentHashMap<>();
    static final ExecutorService SIDE = Executors.newCachedThreadPool(daemon("side"));

    static final class Session {
        final Socket socket;
        final InputStream in;
        final OutputStream out;
        final ExecutorService worker = Executors.newSingleThreadExecutor(daemon("redis"));
        volatile int db;

        Session(Socket socket) throws IOException {
            this.socket = socket;
            this.in = new BufferedInputStream(socket.getInputStream(), 65536);
            this.out = socket.getOutputStream();
        }

        void close() {
            worker.shutdownNow();
            try {
                socket.close();
            } catch (IOException ignored) {
                // Closing anyway.
            }
        }
    }

    static final class RedisError extends RuntimeException {
        RedisError(String message) {
            super(message);
        }
    }

    static java.util.concurrent.ThreadFactory daemon(String name) {
        return runnable -> {
            Thread thread = new Thread(runnable, name);
            thread.setDaemon(true);
            return thread;
        };
    }

    public static void main(String[] args) throws Exception {
        emit(Map.of("event", "ready", "java", System.getProperty("java.version")));
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String line;
        while ((line = in.readLine()) != null) {
            if (line.isBlank()) continue;
            Map<String, Object> command;
            try {
                command = Json.object(Json.parse(line));
            } catch (Exception error) {
                emit(Map.of("event", "log", "message", "Bad command: " + error.getMessage()));
                continue;
            }
            dispatch(command);
        }
        for (Session session : SESSIONS.values()) session.close();
        System.exit(0);
    }

    static void emit(Map<String, ?> message) {
        String text = Json.write(message);
        synchronized (OUT) {
            OUT.println(text);
        }
    }

    static void dispatch(Map<String, Object> command) {
        String op = Json.string(command.get("op"));
        String cid = Json.string(command.get("cid"));
        Runnable task = () -> {
            Map<String, Object> reply = new LinkedHashMap<>();
            reply.put("id", command.get("id"));
            try {
                reply.put("result", run(op, cid, command));
                reply.put("ok", true);
            } catch (Throwable error) {
                reply.put("ok", false);
                reply.put("error", error.getMessage() == null ? error.toString() : error.getMessage());
                if (!(error instanceof RedisError) && "run".equals(op)) {
                    Session broken = SESSIONS.remove(cid);
                    if (broken != null) {
                        broken.close();
                        reply.put("closed", true);
                    }
                }
            }
            emit(reply);
        };
        Session session = SESSIONS.get(cid);
        (session != null && op.equals("run") ? session.worker : SIDE).submit(task);
    }

    static Object run(String op, String cid, Map<String, Object> command) throws Exception {
        switch (op) {
            case "connect":
                return connect(cid, command);
            case "run": {
                Session session = SESSIONS.get(cid);
                if (session == null) throw new IllegalStateException("Not connected.");
                List<Object> commands = command.get("commands") instanceof List<?> list ? new ArrayList<>(list) : List.of();
                if (command.get("db") != null) {
                    int db = (int) Json.number(command.get("db"));
                    if (session.db != db) call(session, List.of("SELECT", String.valueOf(db)));
                    session.db = db;
                }
                return pipeline(session, commands);
            }
            case "close": {
                Session session = SESSIONS.remove(cid);
                if (session != null) session.close();
                return true;
            }
            default:
                throw new IllegalArgumentException("Unknown op: " + op);
        }
    }

    static Object connect(String cid, Map<String, Object> command) throws Exception {
        String host = Json.string(command.get("host"));
        int port = (int) Json.number(command.get("port"));
        boolean tls = Boolean.TRUE.equals(command.get("tls"));
        int timeout = 10_000;
        Socket socket;
        if (tls) {
            SSLContext context = Boolean.TRUE.equals(command.get("trustAll")) ? trustAll() : javaAndSystemTrust();
            SSLSocket secure = (SSLSocket) context.getSocketFactory().createSocket();
            secure.connect(new InetSocketAddress(host, port), timeout);
            secure.startHandshake();
            socket = secure;
        } else {
            socket = new Socket();
            socket.connect(new InetSocketAddress(host, port), timeout);
        }
        socket.setSoTimeout(60_000);
        socket.setTcpNoDelay(true);
        Session session = new Session(socket);
        try {
            String user = Json.string(command.get("user"));
            String password = Json.string(command.get("password"));
            if (!password.isEmpty()) {
                if (user.isEmpty()) call(session, List.of("AUTH", password));
                else call(session, List.of("AUTH", user, password));
            }
            int db = (int) Json.number(command.get("db"));
            if (db > 0) call(session, List.of("SELECT", String.valueOf(db)));
            session.db = db;
            call(session, List.of("CLIENT", "SETNAME", "kalem"));
        } catch (Exception error) {
            session.close();
            throw error;
        }
        Session old = SESSIONS.put(cid, session);
        if (old != null) old.close();
        Map<String, Object> info = new LinkedHashMap<>();
        Object server = safeCall(session, List.of("INFO", "server"));
        if (server instanceof String text) {
            for (String row : text.split("\r?\n")) {
                int colon = row.indexOf(':');
                if (colon > 0) {
                    String name = row.substring(0, colon);
                    if (name.equals("redis_version") || name.equals("redis_mode") || name.equals("valkey_version")
                        || name.equals("server_name") || name.equals("os"))
                        info.put(name, row.substring(colon + 1).trim());
                }
            }
        }
        return info;
    }

    static Object safeCall(Session session, List<String> args) {
        try {
            return call(session, args);
        } catch (Exception error) {
            return null;
        }
    }

    static Object call(Session session, List<String> args) throws IOException {
        write(session.out, args);
        session.out.flush();
        Object reply = read(session.in);
        if (reply instanceof RedisError error) throw error;
        return reply;
    }

    /** Sends every command at once, then reads their answers: an error answers only its own command. */
    static Object pipeline(Session session, List<Object> commands) throws IOException {
        for (Object each : commands) {
            List<String> args = new ArrayList<>();
            if (each instanceof List<?> list) for (Object arg : list) args.add(Json.string(arg));
            if (args.isEmpty()) throw new IllegalArgumentException("An empty command.");
            write(session.out, args);
        }
        session.out.flush();
        List<Object> replies = new ArrayList<>();
        for (int i = 0; i < commands.size(); i++) {
            Object reply = read(session.in);
            if (reply instanceof RedisError error) replies.add(Map.of("error", error.getMessage()));
            else {
                Map<String, Object> value = new LinkedHashMap<>();
                value.put("value", reply);
                replies.add(value);
            }
        }
        return replies;
    }

    static void write(OutputStream out, List<String> args) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        buffer.write(("*" + args.size() + "\r\n").getBytes(StandardCharsets.US_ASCII));
        for (String arg : args) {
            byte[] bytes = arg.getBytes(StandardCharsets.UTF_8);
            buffer.write(("$" + bytes.length + "\r\n").getBytes(StandardCharsets.US_ASCII));
            buffer.write(bytes);
            buffer.write('\r');
            buffer.write('\n');
        }
        buffer.writeTo(out);
    }

    static String line(InputStream in) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        int c;
        while ((c = in.read()) != -1) {
            if (c == '\r') {
                int next = in.read();
                if (next == '\n') break;
                bytes.write(c);
                if (next == -1) break;
                bytes.write(next);
                continue;
            }
            bytes.write(c);
        }
        if (c == -1) throw new IOException("The server closed the connection.");
        return bytes.toString(StandardCharsets.UTF_8);
    }

    static Object read(InputStream in) throws IOException {
        int type = in.read();
        if (type == -1) throw new IOException("The server closed the connection.");
        String head = line(in);
        switch (type) {
            case '+':
                return head;
            case '-':
                return new RedisError(head);
            case ':':
                return Long.parseLong(head);
            case '$': {
                int length = Integer.parseInt(head);
                if (length < 0) return null;
                byte[] data = in.readNBytes(length);
                in.readNBytes(2);
                return text(data);
            }
            case '*': {
                int count = Integer.parseInt(head);
                if (count < 0) return null;
                List<Object> items = new ArrayList<>(count);
                RedisError failed = null;
                for (int i = 0; i < count; i++) {
                    Object item = read(in);
                    if (item instanceof RedisError error) {
                        failed = failed == null ? error : failed;
                        items.add(Map.of("error", error.getMessage()));
                    } else {
                        items.add(item);
                    }
                }
                return items;
            }
            default:
                throw new IOException("Unexpected reply type '" + (char) type + "'");
        }
    }

    /** A bulk string as text; bytes that are not UTF-8 come back escaped as redis-cli shows them. */
    static Object text(byte[] data) {
        boolean clipped = data.length > MAX_STRING;
        byte[] shown = clipped ? Arrays.copyOf(data, MAX_STRING) : data;
        String value;
        boolean binary = false;
        try {
            value = StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(shown)).toString();
        } catch (CharacterCodingException notText) {
            if (clipped) {
                value = new String(shown, StandardCharsets.UTF_8);
            } else {
                binary = true;
                StringBuilder escaped = new StringBuilder();
                for (byte b : shown) {
                    int c = b & 0xff;
                    if (c >= 0x20 && c < 0x7f && c != '\\' && c != '"') escaped.append((char) c);
                    else if (c == '\n') escaped.append("\\n");
                    else if (c == '\r') escaped.append("\\r");
                    else if (c == '\t') escaped.append("\\t");
                    else if (c == '\\') escaped.append("\\\\");
                    else if (c == '"') escaped.append("\\\"");
                    else escaped.append(String.format("\\x%02x", c));
                }
                value = escaped.toString();
            }
        }
        if (!clipped && !binary) return value;
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("text", value);
        out.put("length", data.length);
        if (clipped) out.put("clipped", true);
        if (binary) out.put("binary", true);
        return out;
    }

    static SSLContext trustAll() throws Exception {
        X509TrustManager any = new X509TrustManager() {
            @Override
            public void checkClientTrusted(X509Certificate[] chain, String authType) {
            }

            @Override
            public void checkServerTrusted(X509Certificate[] chain, String authType) {
            }

            @Override
            public X509Certificate[] getAcceptedIssuers() {
                return new X509Certificate[0];
            }
        };
        SSLContext context = SSLContext.getInstance("TLS");
        context.init(null, new TrustManager[] { any }, null);
        return context;
    }

    // Corporate TLS inspection signs with a root the OS trusts but the JDK's cacerts does not.
    static SSLContext javaAndSystemTrust() throws Exception {
        List<X509TrustManager> managers = new ArrayList<>();
        managers.add(trustManager(null));
        String os = System.getProperty("os.name", "").toLowerCase();
        String type = os.startsWith("windows") ? "Windows-ROOT" : os.startsWith("mac") ? "KeychainStore" : null;
        if (type != null) {
            try {
                KeyStore store = KeyStore.getInstance(type);
                store.load(null, null);
                managers.add(trustManager(store));
            } catch (Exception unavailable) {
            }
        }
        X509TrustManager any = new X509TrustManager() {
            @Override
            public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                managers.get(0).checkClientTrusted(chain, authType);
            }

            @Override
            public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                CertificateException last = null;
                for (X509TrustManager manager : managers) {
                    try {
                        manager.checkServerTrusted(chain, authType);
                        return;
                    } catch (CertificateException error) {
                        last = error;
                    }
                }
                throw last;
            }

            @Override
            public X509Certificate[] getAcceptedIssuers() {
                return managers.stream().flatMap(m -> Arrays.stream(m.getAcceptedIssuers())).toArray(X509Certificate[]::new);
            }
        };
        SSLContext context = SSLContext.getInstance("TLS");
        context.init(null, new TrustManager[] { any }, null);
        return context;
    }

    static X509TrustManager trustManager(KeyStore store) throws Exception {
        TrustManagerFactory factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        factory.init(store);
        for (TrustManager manager : factory.getTrustManagers())
            if (manager instanceof X509TrustManager x509) return x509;
        throw new IllegalStateException("No X509 trust manager");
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
