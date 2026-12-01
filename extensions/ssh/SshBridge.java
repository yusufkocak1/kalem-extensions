import com.jcraft.jsch.ChannelExec;
import com.jcraft.jsch.ChannelSftp;
import com.jcraft.jsch.HostKey;
import com.jcraft.jsch.HostKeyRepository;
import com.jcraft.jsch.JSch;
import com.jcraft.jsch.Session;
import com.jcraft.jsch.SftpATTRS;
import com.jcraft.jsch.SftpException;
import com.jcraft.jsch.UIKeyboardInteractive;
import com.jcraft.jsch.UserInfo;
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.PrintStream;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Vector;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.stream.Stream;

/**
 * Kalem's way to SSH servers: SFTP for files and exec channels for commands, through JSch,
 * driven by commands in JSON lines on stdin. Each answer goes out on stdout with its command's id.
 */
public class SshBridge {
    static final PrintStream OUT = new PrintStream(System.out, true, StandardCharsets.UTF_8);
    static final int MAX_TEXT = 2 * 1024 * 1024;
    static final int MAX_OUTPUT = 1024 * 1024;
    static final Map<String, Conn> SESSIONS = new ConcurrentHashMap<>();
    static final ExecutorService SIDE = Executors.newCachedThreadPool(daemon("side"));

    static final class Conn {
        final Session session;
        final ChannelSftp sftp;
        final String home;
        final ExecutorService files = Executors.newSingleThreadExecutor(daemon("sftp"));

        Conn(Session session, ChannelSftp sftp, String home) {
            this.session = session;
            this.sftp = sftp;
            this.home = home;
        }

        void close() {
            files.shutdownNow();
            sftp.disconnect();
            session.disconnect();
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
            String op = Json.string(command.get("op"));
            Conn conn = SESSIONS.get(Json.string(command.get("cid")));
            boolean onFiles = conn != null && !op.equals("connect") && !op.equals("close") && !op.equals("exec");
            (onFiles ? conn.files : SIDE).submit(() -> {
                Map<String, Object> reply = new LinkedHashMap<>();
                reply.put("id", command.get("id"));
                try {
                    reply.put("result", run(op, command));
                    reply.put("ok", true);
                } catch (Throwable error) {
                    reply.put("ok", false);
                    reply.put("error", describe(error));
                    Conn broken = SESSIONS.get(Json.string(command.get("cid")));
                    if (broken != null && !broken.session.isConnected()) {
                        SESSIONS.remove(Json.string(command.get("cid")));
                        reply.put("closed", true);
                    }
                }
                emit(reply);
            });
        }
        for (Conn each : SESSIONS.values()) each.close();
        System.exit(0);
    }

    static void emit(Map<String, ?> message) {
        String text = Json.write(message);
        synchronized (OUT) {
            OUT.println(text);
        }
    }

    static String describe(Throwable error) {
        if (error instanceof SftpException sftp) {
            return switch (sftp.id) {
                case ChannelSftp.SSH_FX_NO_SUCH_FILE -> "No such file or folder" + (sftp.getMessage() == null ? "" : ": " + sftp.getMessage());
                case ChannelSftp.SSH_FX_PERMISSION_DENIED -> "Permission denied" + (sftp.getMessage() == null ? "" : ": " + sftp.getMessage());
                default -> sftp.getMessage() == null ? "SFTP error " + sftp.id : sftp.getMessage();
            };
        }
        String message = error.getMessage() == null ? error.toString() : error.getMessage();
        if (message.equals("Auth fail") || message.startsWith("Auth fail")) return "Authentication failed: the user, password or key was not accepted.";
        return message;
    }

    static Conn conn(Map<String, Object> command) {
        Conn conn = SESSIONS.get(Json.string(command.get("cid")));
        if (conn == null) throw new IllegalStateException("Not connected.");
        return conn;
    }

    static Object run(String op, Map<String, Object> command) throws Exception {
        String path = Json.string(command.get("path"));
        switch (op) {
            case "connect":
                return connect(command);
            case "close": {
                Conn conn = SESSIONS.remove(Json.string(command.get("cid")));
                if (conn != null) conn.close();
                return true;
            }
            case "ls":
                return ls(conn(command), path);
            case "stat":
                return stat(conn(command), path);
            case "readText":
                return readText(conn(command), path);
            case "writeText": {
                byte[] bytes = Json.string(command.get("text")).getBytes(StandardCharsets.UTF_8);
                conn(command).sftp.put(new ByteArrayInputStream(bytes), path, ChannelSftp.OVERWRITE);
                return Map.of("bytes", bytes.length);
            }
            case "putBase64": {
                byte[] bytes = Base64.getDecoder().decode(Json.string(command.get("data")));
                conn(command).sftp.put(new ByteArrayInputStream(bytes), path, ChannelSftp.OVERWRITE);
                return Map.of("bytes", bytes.length);
            }
            case "download":
                return Map.of("files", download(conn(command), path, Path.of(Json.string(command.get("file")))));
            case "upload":
                return Map.of("files", upload(conn(command), Path.of(Json.string(command.get("file"))), path));
            case "mkdir":
                conn(command).sftp.mkdir(path);
                return true;
            case "remove":
                return Map.of("deleted", remove(conn(command), path));
            case "rename":
                conn(command).sftp.rename(path, Json.string(command.get("to")));
                return true;
            case "chmod":
                conn(command).sftp.chmod(Integer.parseInt(Json.string(command.get("mode")), 8), path);
                return true;
            case "exec":
                return exec(conn(command), Json.string(command.get("command")), (int) Json.number(command.get("timeout")));
            default:
                throw new IllegalArgumentException("Unknown op: " + op);
        }
    }

    // --- Connecting ---------------------------------------------------------------------------

    static String fingerprint(byte[] key) throws Exception {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(key);
        return "SHA256:" + Base64.getEncoder().withoutPadding().encodeToString(digest);
    }

    /** Trusts the key Kalem saw before for this server, or the first one when it saw none. */
    static final class Pinned implements HostKeyRepository {
        final String expected;
        String seen = "";
        String type = "";

        Pinned(String expected) {
            this.expected = expected;
        }

        @Override
        public int check(String host, byte[] key) {
            try {
                seen = fingerprint(key);
            } catch (Exception error) {
                return CHANGED;
            }
            return expected.isEmpty() || expected.equals(seen) ? OK : CHANGED;
        }

        @Override
        public void add(HostKey hostkey, UserInfo ui) {
            type = hostkey.getType();
        }

        @Override
        public void remove(String host, String type) {
        }

        @Override
        public void remove(String host, String type, byte[] key) {
        }

        @Override
        public String getKnownHostsRepositoryID() {
            return "kalem";
        }

        @Override
        public HostKey[] getHostKey() {
            return new HostKey[0];
        }

        @Override
        public HostKey[] getHostKey(String host, String type) {
            return new HostKey[0];
        }
    }

    static final class Answers implements UserInfo, UIKeyboardInteractive {
        final String password;
        final String passphrase;

        Answers(String password, String passphrase) {
            this.password = password;
            this.passphrase = passphrase;
        }

        @Override
        public String getPassphrase() {
            return passphrase;
        }

        @Override
        public String getPassword() {
            return password;
        }

        @Override
        public boolean promptPassword(String message) {
            return !password.isEmpty();
        }

        @Override
        public boolean promptPassphrase(String message) {
            return !passphrase.isEmpty();
        }

        @Override
        public boolean promptYesNo(String message) {
            return false;
        }

        @Override
        public void showMessage(String message) {
        }

        @Override
        public String[] promptKeyboardInteractive(String destination, String name, String instruction, String[] prompt, boolean[] echo) {
            if (password.isEmpty()) return null;
            String[] answers = new String[prompt.length];
            Arrays.fill(answers, password);
            return answers;
        }
    }

    static Object connect(Map<String, Object> command) throws Exception {
        String cid = Json.string(command.get("cid"));
        String host = Json.string(command.get("host"));
        int port = (int) Json.number(command.get("port"));
        String user = Json.string(command.get("user"));
        String password = Json.string(command.get("password"));
        String keyFile = Json.string(command.get("keyFile"));
        String passphrase = Json.string(command.get("passphrase"));
        Pinned pinned = new Pinned(Json.string(command.get("fingerprint")));
        JSch jsch = new JSch();
        jsch.setHostKeyRepository(pinned);
        List<String> keys = new ArrayList<>();
        if (!keyFile.isEmpty()) keys.add(keyFile.replaceFirst("^~(?=[/\\\\])", System.getProperty("user.home").replace("\\", "\\\\")));
        else if (password.isEmpty())
            for (String name : List.of("id_ed25519", "id_ecdsa", "id_rsa")) {
                Path candidate = Path.of(System.getProperty("user.home"), ".ssh", name);
                if (Files.isRegularFile(candidate)) keys.add(candidate.toString());
            }
        for (String key : keys) {
            if (!Files.isRegularFile(Path.of(key))) throw new IllegalArgumentException("The key file " + key + " is not there.");
            if (passphrase.isEmpty()) jsch.addIdentity(key);
            else jsch.addIdentity(key, passphrase.getBytes(StandardCharsets.UTF_8));
        }
        Session session = jsch.getSession(user, host, port > 0 ? port : 22);
        if (!password.isEmpty()) session.setPassword(password.getBytes(StandardCharsets.UTF_8));
        session.setUserInfo(new Answers(password, passphrase));
        session.setConfig("StrictHostKeyChecking", "yes");
        session.setConfig("PreferredAuthentications", "publickey,keyboard-interactive,password");
        session.setServerAliveInterval(30_000);
        try {
            session.connect(15_000);
        } catch (Exception error) {
            String message = String.valueOf(error.getMessage());
            if (message.contains("HostKey has been changed") || message.contains("reject HostKey"))
                throw new IllegalStateException("The server's host key is not the one Kalem saw before (" + pinned.seen + " instead of "
                    + pinned.expected + "). If the server was reinstalled, clear the saved key in the connection's settings; otherwise someone may be in between.");
            throw error;
        }
        ChannelSftp sftp = (ChannelSftp) session.openChannel("sftp");
        sftp.connect(15_000);
        String home = sftp.getHome();
        Conn old = SESSIONS.put(cid, new Conn(session, sftp, home));
        if (old != null) old.close();
        Map<String, Object> info = new LinkedHashMap<>();
        info.put("home", home);
        info.put("fingerprint", pinned.seen);
        info.put("server", session.getServerVersion());
        return info;
    }

    // --- Files --------------------------------------------------------------------------------

    static String join(String folder, String name) {
        return folder.endsWith("/") ? folder + name : folder + "/" + name;
    }

    static Map<String, Object> entry(String folder, String name, SftpATTRS attrs) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("name", name);
        out.put("path", join(folder, name));
        out.put("dir", attrs.isDir());
        out.put("size", attrs.getSize());
        out.put("modified", Instant.ofEpochSecond(Integer.toUnsignedLong(attrs.getMTime())).toString());
        out.put("mode", attrs.getPermissionsString());
        if (attrs.isLink()) out.put("link", true);
        return out;
    }

    static Object ls(Conn conn, String path) throws Exception {
        String folder = path.isEmpty() ? conn.home : conn.sftp.realpath(path);
        List<Object> entries = new ArrayList<>();
        @SuppressWarnings("unchecked")
        Vector<ChannelSftp.LsEntry> listed = conn.sftp.ls(folder);
        for (ChannelSftp.LsEntry each : listed) {
            String name = each.getFilename();
            if (name.equals(".") || name.equals("..")) continue;
            SftpATTRS attrs = each.getAttrs();
            Map<String, Object> item = entry(folder, name, attrs);
            if (attrs.isLink()) {
                try {
                    SftpATTRS target = conn.sftp.stat(join(folder, name));
                    item.put("dir", target.isDir());
                    item.put("size", target.getSize());
                } catch (SftpException broken) {
                    // A link to nothing: shown as a file.
                }
            }
            entries.add(item);
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("path", folder);
        out.put("entries", entries);
        return out;
    }

    static Object stat(Conn conn, String path) throws Exception {
        SftpATTRS attrs = conn.sftp.stat(path);
        Map<String, Object> out = entry(path.substring(0, Math.max(path.lastIndexOf('/'), 0)), path.substring(path.lastIndexOf('/') + 1), attrs);
        out.put("path", path);
        out.put("owner", attrs.getUId());
        out.put("group", attrs.getGId());
        out.put("accessed", Instant.ofEpochSecond(Integer.toUnsignedLong(attrs.getATime())).toString());
        return out;
    }

    static Object readText(Conn conn, String path) throws Exception {
        SftpATTRS attrs = conn.sftp.stat(path);
        if (attrs.isDir()) throw new IllegalArgumentException(path + " is a folder.");
        byte[] data;
        try (InputStream in = conn.sftp.get(path)) {
            data = in.readNBytes(MAX_TEXT);
        }
        boolean clipped = attrs.getSize() > data.length;
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("size", attrs.getSize());
        out.put("clipped", clipped);
        try {
            int end = data.length;
            if (clipped) {
                int back = 0;
                while (end > 0 && back < 4 && (data[end - 1] & 0xC0) == 0x80) {
                    end--;
                    back++;
                }
                if (end > 0 && (data[end - 1] & 0x80) != 0) end--;
            }
            String text = StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(data, 0, end)).toString();
            if (text.indexOf('\0') >= 0) out.put("binary", true);
            else out.put("text", text);
        } catch (CharacterCodingException binary) {
            out.put("binary", true);
        }
        return out;
    }

    static int download(Conn conn, String remote, Path local) throws Exception {
        SftpATTRS attrs = conn.sftp.stat(remote);
        if (!attrs.isDir()) {
            Files.createDirectories(local.toAbsolutePath().getParent());
            conn.sftp.get(remote, local.toString());
            return 1;
        }
        Files.createDirectories(local);
        int count = 0;
        @SuppressWarnings("unchecked")
        Vector<ChannelSftp.LsEntry> listed = conn.sftp.ls(remote);
        for (ChannelSftp.LsEntry each : listed) {
            String name = each.getFilename();
            if (name.equals(".") || name.equals("..") || each.getAttrs().isLink()) continue;
            count += download(conn, join(remote, name), local.resolve(name));
        }
        return count;
    }

    static int upload(Conn conn, Path local, String remote) throws Exception {
        if (!Files.isDirectory(local)) {
            conn.sftp.put(local.toString(), remote, ChannelSftp.OVERWRITE);
            return 1;
        }
        try {
            conn.sftp.mkdir(remote);
        } catch (SftpException exists) {
            if (!conn.sftp.stat(remote).isDir()) throw exists;
        }
        int count = 0;
        try (Stream<Path> children = Files.list(local)) {
            for (Path child : children.toList()) count += upload(conn, child, join(remote, child.getFileName().toString()));
        }
        return count;
    }

    static int remove(Conn conn, String path) throws Exception {
        SftpATTRS attrs = conn.sftp.lstat(path);
        if (!attrs.isDir()) {
            conn.sftp.rm(path);
            return 1;
        }
        int count = 0;
        @SuppressWarnings("unchecked")
        Vector<ChannelSftp.LsEntry> listed = conn.sftp.ls(path);
        for (ChannelSftp.LsEntry each : listed) {
            String name = each.getFilename();
            if (name.equals(".") || name.equals("..")) continue;
            count += remove(conn, join(path, name));
        }
        conn.sftp.rmdir(path);
        return count + 1;
    }

    // --- Commands -----------------------------------------------------------------------------

    static Object exec(Conn conn, String command, int timeout) throws Exception {
        ChannelExec channel = (ChannelExec) conn.session.openChannel("exec");
        channel.setCommand(command);
        ByteArrayOutputStream stdout = new ByteArrayOutputStream();
        ByteArrayOutputStream stderr = new ByteArrayOutputStream();
        InputStream out = channel.getInputStream();
        InputStream err = channel.getExtInputStream();
        long started = System.currentTimeMillis();
        channel.connect(15_000);
        long limit = started + (timeout > 0 ? timeout : 120) * 1000L;
        byte[] buffer = new byte[8192];
        boolean timedOut = false;
        while (true) {
            boolean read = drain(out, stdout, buffer) | drain(err, stderr, buffer);
            if (channel.isClosed() && out.available() == 0 && err.available() == 0) break;
            if (System.currentTimeMillis() > limit) {
                timedOut = true;
                break;
            }
            if (!read) Thread.sleep(25);
        }
        int status = channel.getExitStatus();
        channel.disconnect();
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("stdout", clip(stdout));
        result.put("stderr", clip(stderr));
        result.put("exit", timedOut ? null : status);
        result.put("timedOut", timedOut);
        result.put("ms", System.currentTimeMillis() - started);
        return result;
    }

    static boolean drain(InputStream in, ByteArrayOutputStream out, byte[] buffer) throws Exception {
        boolean any = false;
        while (in.available() > 0) {
            int read = in.read(buffer, 0, buffer.length);
            if (read < 0) break;
            if (out.size() < MAX_OUTPUT) out.write(buffer, 0, Math.min(read, MAX_OUTPUT - out.size()));
            any = true;
        }
        return any;
    }

    static String clip(ByteArrayOutputStream bytes) {
        String text = bytes.toString(StandardCharsets.UTF_8);
        return bytes.size() >= MAX_OUTPUT ? text + "\n… (output clipped)" : text;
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
