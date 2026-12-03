import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.io.Reader;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.net.ProxySelector;
import java.net.URI;
import java.net.URL;
import java.net.URLClassLoader;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.sql.Array;
import java.sql.Blob;
import java.sql.Clob;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.Driver;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.SQLWarning;
import java.sql.Statement;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.ServiceLoader;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;
import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import javax.xml.XMLConstants;
import javax.xml.parsers.DocumentBuilderFactory;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.Node;
import org.w3c.dom.NodeList;

/**
 * Kalem's way to databases: JDBC drivers loaded from the jars Kalem names, driven by
 * commands in JSON lines on stdin (connect, query, cancel, meta, commit, rollback, close,
 * download). Each command's answer goes out on stdout with the command's id.
 */
public class JdbcBridge {
    static final PrintStream OUT = new PrintStream(System.out, true, StandardCharsets.UTF_8);
    static final int MAX_CELL = 64 * 1024;
    static final Map<String, Session> SESSIONS = new ConcurrentHashMap<>();
    static final Map<String, Statement> RUNNING = new ConcurrentHashMap<>();
    static final Map<String, ClassLoader> LOADERS = new ConcurrentHashMap<>();
    static final ExecutorService SIDE = Executors.newCachedThreadPool(daemon("side"));
    static final long IDLE_CHECK_MS = Long.getLong("kalem.idleCheckMs", 30_000);

    static final class Session {
        volatile Connection connection;
        final Map<String, Object> opened;
        final ExecutorService worker = Executors.newSingleThreadExecutor(daemon("db"));
        volatile long used = System.currentTimeMillis();

        Session(Connection connection, Map<String, Object> opened) {
            this.connection = connection;
            this.opened = opened;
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
        for (Session session : SESSIONS.values()) {
            try {
                session.connection.close();
            } catch (Exception ignored) {
                // Closing anyway.
            }
        }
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
                reply.put("error", describe(error));
                if (error instanceof SQLException sql && sql.getSQLState() != null) reply.put("sqlState", sql.getSQLState());
            }
            emit(reply);
        };
        Session session = SESSIONS.get(cid);
        boolean onConnection = session != null && !op.equals("cancel") && !op.equals("close") && !op.equals("connect");
        (onConnection ? session.worker : SIDE).submit(task);
    }

    static String describe(Throwable error) {
        StringBuilder text = new StringBuilder(error.getMessage() == null ? error.toString() : error.getMessage());
        if (error instanceof ClassNotFoundException || error instanceof NoClassDefFoundError)
            text.insert(0, "A class is missing: ");
        Throwable cause = error.getCause();
        int depth = 0;
        while (cause != null && depth++ < 3) {
            if (cause.getMessage() != null && !text.toString().contains(cause.getMessage()))
                text.append("\nCaused by: ").append(cause.getMessage());
            cause = cause.getCause();
        }
        return text.toString();
    }

    static Object run(String op, String cid, Map<String, Object> command) throws Exception {
        switch (op) {
            case "connect":
                return connect(cid, command);
            case "query":
                return query(live(cid), Json.string(command.get("qid")), Json.string(command.get("sql")),
                    (int) Json.number(command.get("maxRows")), (int) Json.number(command.get("timeout")));
            case "cancel": {
                Statement statement = RUNNING.get(Json.string(command.get("qid")));
                if (statement != null) statement.cancel();
                return statement != null;
            }
            case "meta":
                return meta(live(cid).connection, command);
            case "commit": {
                Session session = session(cid);
                session.connection.commit();
                session.opened.put("pending", false);
                return true;
            }
            case "rollback": {
                Session session = session(cid);
                session.connection.rollback();
                session.opened.put("pending", false);
                return true;
            }
            case "autoCommit": {
                Session session = live(cid);
                boolean value = Boolean.TRUE.equals(command.get("value"));
                session.connection.setAutoCommit(value);
                session.opened.put("autoCommit", value);
                session.opened.put("pending", false);
                return true;
            }
            case "close": {
                Session session = SESSIONS.remove(cid);
                if (session != null) {
                    session.worker.shutdownNow();
                    session.connection.close();
                }
                return true;
            }
            case "download":
                return download(Json.string(command.get("url")), Json.string(command.get("file")), Json.string(command.get("sha1")));
            default:
                throw new IllegalArgumentException("Unknown op: " + op);
        }
    }

    static Session session(String cid) {
        Session session = SESSIONS.get(cid);
        if (session == null) throw new IllegalStateException("Not connected.");
        return session;
    }

    /**
     * The session, its connection checked first when it sat idle: servers, firewalls and poolers
     * drop idle connections without a word, and the next statement would fail on the dead socket.
     */
    static Session live(String cid) throws Exception {
        Session session = session(cid);
        long now = System.currentTimeMillis();
        if (now - session.used >= IDLE_CHECK_MS && !alive(session.connection)) {
            boolean autoCommit = !Boolean.FALSE.equals(session.opened.get("autoCommit"));
            Connection dead = session.connection;
            // On a dead socket closing can block until the network gives up.
            SIDE.submit(() -> {
                try {
                    dead.close();
                } catch (Exception gone) {
                    // Already closed.
                }
            });
            session.connection = open(session.opened);
            emit(Map.of("event", "log", "message", "Reconnected " + cid + " after the connection was dropped while idle."));
            boolean lost = !autoCommit && Boolean.TRUE.equals(session.opened.get("pending"));
            session.opened.put("pending", false);
            if (lost)
                throw new SQLException("The connection was dropped while idle; changes that were not committed are lost. It is connected again: run the statement again.", "08007");
        }
        session.used = now;
        return session;
    }

    static boolean alive(Connection connection) {
        try {
            if (connection.isClosed()) return false;
            return connection.isValid(5);
        } catch (AbstractMethodError | java.sql.SQLFeatureNotSupportedException unsupported) {
            return true;
        } catch (Throwable broken) {
            return false;
        }
    }

    static ClassLoader loaderFor(List<Object> jars) throws Exception {
        List<String> paths = new ArrayList<>();
        for (Object jar : jars) paths.add(String.valueOf(jar));
        String key = String.join(java.io.File.pathSeparator, paths);
        ClassLoader existing = LOADERS.get(key);
        if (existing != null) return existing;
        URL[] urls = new URL[paths.size()];
        for (int i = 0; i < paths.size(); i++) {
            Path path = Path.of(paths.get(i));
            if (!Files.isRegularFile(path)) throw new IllegalArgumentException("The driver file " + path + " is not there.");
            urls[i] = path.toUri().toURL();
        }
        ClassLoader loader = new URLClassLoader(urls, JdbcBridge.class.getClassLoader());
        LOADERS.put(key, loader);
        return loader;
    }

    static Object connect(String cid, Map<String, Object> command) throws Exception {
        Map<String, Object> opened = new LinkedHashMap<>(command);
        opened.put("pending", false);
        Connection connection = open(opened);
        Session old = SESSIONS.put(cid, new Session(connection, opened));
        if (old != null) {
            old.worker.shutdownNow();
            try {
                old.connection.close();
            } catch (Exception ignored) {
                // Replaced.
            }
        }
        DatabaseMetaData meta = connection.getMetaData();
        Map<String, Object> info = new LinkedHashMap<>();
        info.put("product", meta.getDatabaseProductName());
        info.put("version", meta.getDatabaseProductVersion());
        info.put("driver", meta.getDriverName() + " " + meta.getDriverVersion());
        info.put("catalog", safe(connection::getCatalog));
        info.put("schema", safe(connection::getSchema));
        info.put("user", safe(meta::getUserName));
        info.put("quote", safe(meta::getIdentifierQuoteString));
        return info;
    }

    static Connection open(Map<String, Object> command) throws Exception {
        String url = Json.string(command.get("url"));
        List<Object> jars = command.get("jars") instanceof List<?> list ? new ArrayList<>(list) : new ArrayList<>();
        ClassLoader loader = loaderFor(jars);
        String driverClass = Json.string(command.get("driverClass"));
        Driver driver = null;
        if (!driverClass.isEmpty()) {
            driver = (Driver) Class.forName(driverClass, true, loader).getDeclaredConstructor().newInstance();
        } else {
            for (Driver each : ServiceLoader.load(Driver.class, loader)) {
                try {
                    if (each.acceptsURL(url)) {
                        driver = each;
                        break;
                    }
                } catch (Throwable broken) {
                    // A driver of another database that fails to load is not this one.
                }
            }
        }
        if (driver == null) throw new IllegalArgumentException("No driver in the given files accepts " + url);
        Properties properties = new Properties();
        if (command.get("properties") instanceof Map<?, ?> map)
            map.forEach((name, value) -> properties.setProperty(String.valueOf(name), String.valueOf(value)));
        String user = Json.string(command.get("user"));
        if (!user.isEmpty()) properties.setProperty("user", user);
        String password = Json.string(command.get("password"));
        if (!password.isEmpty()) properties.setProperty("password", password);
        Thread.currentThread().setContextClassLoader(loader);
        Connection connection = driver.connect(url, properties);
        if (connection == null) throw new IllegalArgumentException("The driver does not accept " + url);
        try {
            if (Boolean.TRUE.equals(command.get("readOnly"))) connection.setReadOnly(true);
        } catch (SQLException unsupported) {
            // Kalem refuses changes on its side too.
        }
        connection.setAutoCommit(!Boolean.FALSE.equals(command.get("autoCommit")));
        return connection;
    }

    interface SqlSupplier<T> {
        T get() throws Exception;
    }

    static <T> T safe(SqlSupplier<T> supplier) {
        try {
            return supplier.get();
        } catch (Throwable unsupported) {
            return null;
        }
    }

    static Object query(Session session, String qid, String sql, int maxRows, int timeout) throws Exception {
        long started = System.nanoTime();
        List<Object> results = new ArrayList<>();
        try (Statement statement = session.connection.createStatement()) {
            RUNNING.put(qid, statement);
            if (timeout > 0) statement.setQueryTimeout(timeout);
            int limit = maxRows <= 0 ? 500 : maxRows;
            try {
                statement.setMaxRows(limit + 1);
            } catch (SQLException unsupported) {
                // Counted while reading.
            }
            boolean isResult = statement.execute(sql);
            int guard = 0;
            while (guard++ < 100) {
                if (isResult) {
                    try (ResultSet set = statement.getResultSet()) {
                        results.add(readResult(set, limit));
                    }
                } else {
                    int count = statement.getUpdateCount();
                    if (count == -1) break;
                    results.add(Map.of("updateCount", count));
                }
                isResult = statement.getMoreResults();
            }
            List<String> warnings = new ArrayList<>();
            SQLWarning warning = safe(statement::getWarnings);
            while (warning != null && warnings.size() < 20) {
                warnings.add(warning.getMessage());
                warning = warning.getNextWarning();
            }
            Map<String, Object> reply = new LinkedHashMap<>();
            reply.put("results", results);
            reply.put("warnings", warnings);
            reply.put("ms", (System.nanoTime() - started) / 1_000_000);
            boolean autoCommit = session.connection.getAutoCommit();
            if (!autoCommit && results.stream().anyMatch(each -> each instanceof Map<?, ?> map && map.containsKey("updateCount")))
                session.opened.put("pending", true);
            reply.put("autoCommit", autoCommit);
            return reply;
        } finally {
            RUNNING.remove(qid);
        }
    }

    static Map<String, Object> readResult(ResultSet set, int limit) throws Exception {
        ResultSetMetaData meta = set.getMetaData();
        int count = meta.getColumnCount();
        List<Object> columns = new ArrayList<>();
        for (int i = 1; i <= count; i++) {
            Map<String, Object> column = new LinkedHashMap<>();
            column.put("name", meta.getColumnLabel(i));
            column.put("type", meta.getColumnTypeName(i));
            int at = i;
            column.put("table", safe(() -> meta.getTableName(at)));
            columns.add(column);
        }
        List<Object> rows = new ArrayList<>();
        boolean truncated = false;
        while (set.next()) {
            if (rows.size() >= limit) {
                truncated = true;
                break;
            }
            List<Object> row = new ArrayList<>(count);
            for (int i = 1; i <= count; i++) row.add(cell(set, i));
            rows.add(row);
        }
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("columns", columns);
        result.put("rows", rows);
        result.put("truncated", truncated);
        return result;
    }

    static Object cell(ResultSet set, int index) throws Exception {
        Object value = set.getObject(index);
        if (value == null) return null;
        if (value instanceof Boolean) return value;
        if (value instanceof Integer || value instanceof Short || value instanceof Byte) return ((Number) value).longValue();
        if (value instanceof Long number) return Math.abs(number) < 9_007_199_254_740_992L ? number : number.toString();
        if (value instanceof Double || value instanceof Float) {
            double d = ((Number) value).doubleValue();
            return Double.isFinite(d) ? Map.of("n", Double.toString(d)) : Double.toString(d);
        }
        if (value instanceof BigDecimal decimal) return Map.of("n", decimal.toPlainString());
        if (value instanceof BigInteger integer) return Map.of("n", integer.toString());
        if (value instanceof byte[] bytes) return Map.of("bytes", bytes.length, "hex", HexFormat.of().formatHex(bytes, 0, Math.min(bytes.length, 64)));
        if (value instanceof Blob blob) {
            long length = blob.length();
            byte[] head = blob.getBytes(1, (int) Math.min(length, 64));
            return Map.of("bytes", length, "hex", HexFormat.of().formatHex(head));
        }
        if (value instanceof Clob clob) return clip(readAll(clob.getCharacterStream()));
        if (value instanceof Array array) {
            List<Object> items = new ArrayList<>();
            for (Object each : (Object[]) array.getArray()) items.add(each == null ? null : String.valueOf(each));
            return Json.write(items);
        }
        if (value instanceof java.sql.SQLXML xml) return clip(xml.getString());
        String text = set.getString(index);
        return clip(text == null ? String.valueOf(value) : text);
    }

    static String clip(String text) {
        return text.length() > MAX_CELL ? text.substring(0, MAX_CELL) + "…" : text;
    }

    static String readAll(Reader reader) throws Exception {
        if (reader == null) return "";
        try (reader) {
            StringBuilder out = new StringBuilder();
            char[] buffer = new char[8192];
            int read;
            while ((read = reader.read(buffer)) != -1 && out.length() <= MAX_CELL) out.append(buffer, 0, read);
            return out.toString();
        }
    }

    static Object meta(Connection connection, Map<String, Object> command) throws Exception {
        DatabaseMetaData meta = connection.getMetaData();
        String kind = Json.string(command.get("kind"));
        String catalog = command.get("catalog") == null ? null : Json.string(command.get("catalog"));
        String schema = command.get("schema") == null ? null : Json.string(command.get("schema"));
        List<Object> out = new ArrayList<>();
        switch (kind) {
            case "schemas" -> {
                try (ResultSet set = meta.getSchemas()) {
                    while (set.next()) {
                        Map<String, Object> each = new LinkedHashMap<>();
                        each.put("name", set.getString("TABLE_SCHEM"));
                        each.put("catalog", safe(() -> set.getString("TABLE_CATALOG")));
                        out.add(each);
                    }
                }
                if (out.isEmpty()) {
                    try (ResultSet set = meta.getCatalogs()) {
                        while (set.next()) out.add(Map.of("name", set.getString("TABLE_CAT"), "isCatalog", true));
                    }
                }
            }
            case "tables" -> {
                try (ResultSet set = meta.getTables(catalog, schema, "%", null)) {
                    while (set.next() && out.size() < 5000) {
                        String type = set.getString("TABLE_TYPE");
                        if (type != null && (type.contains("INDEX") || type.contains("SEQUENCE") || type.equals("SYNONYM"))) continue;
                        Map<String, Object> each = new LinkedHashMap<>();
                        each.put("name", set.getString("TABLE_NAME"));
                        each.put("type", type);
                        each.put("remarks", safe(() -> set.getString("REMARKS")));
                        out.add(each);
                    }
                }
            }
            case "columns" -> {
                String table = Json.string(command.get("table"));
                List<String> keys = new ArrayList<>();
                try (ResultSet set = meta.getPrimaryKeys(catalog, schema, table)) {
                    while (set.next()) keys.add(set.getString("COLUMN_NAME"));
                } catch (SQLException unsupported) {
                    // No keys shown.
                }
                try (ResultSet set = meta.getColumns(catalog, schema, table, "%")) {
                    while (set.next()) {
                        Map<String, Object> each = new LinkedHashMap<>();
                        String name = set.getString("COLUMN_NAME");
                        each.put("name", name);
                        each.put("type", set.getString("TYPE_NAME"));
                        each.put("size", safe(() -> set.getInt("COLUMN_SIZE")));
                        each.put("nullable", safe(() -> set.getInt("NULLABLE") != DatabaseMetaData.columnNoNulls));
                        each.put("key", keys.contains(name));
                        each.put("remarks", safe(() -> set.getString("REMARKS")));
                        each.put("default", safe(() -> set.getString("COLUMN_DEF")));
                        out.add(each);
                    }
                }
            }
            default -> throw new IllegalArgumentException("Unknown kind: " + kind);
        }
        return out;
    }

    static Object download(String url, String file, String sha1Url) throws Exception {
        MavenSettings settings = MavenSettings.load();
        url = settings.mirrored(url);
        sha1Url = settings.mirrored(sha1Url);
        String authorization = settings.authorization(url);
        HttpClient client = HttpClient.newBuilder()
            .proxy(ProxySelector.getDefault())
            .followRedirects(HttpClient.Redirect.NORMAL)
            .connectTimeout(Duration.ofSeconds(20))
            .sslContext(javaAndSystemTrust())
            .build();
        Path target = Path.of(file);
        Files.createDirectories(target.getParent());
        Path temp = target.resolveSibling(target.getFileName() + ".part");
        HttpResponse<Path> response = client.send(
            request(url, authorization).timeout(Duration.ofMinutes(5)).build(),
            HttpResponse.BodyHandlers.ofFile(temp));
        if (response.statusCode() != 200) {
            Files.deleteIfExists(temp);
            int status = response.statusCode();
            if ((status == 401 || status == 403) && authorization == null)
                throw new IllegalStateException(url + " answered " + status + " and " + MavenSettings.USER
                    + " has no <server> with credentials for it");
            if (status == 401 || status == 403)
                throw new IllegalStateException(url + " answered " + status + " to the credentials in " + MavenSettings.USER);
            throw new IllegalStateException(url + " answered " + status);
        }
        if (!sha1Url.isEmpty()) {
            HttpResponse<String> sum = client.send(
                request(sha1Url, authorization).timeout(Duration.ofSeconds(30)).build(),
                HttpResponse.BodyHandlers.ofString());
            if (sum.statusCode() == 200) {
                String expected = sum.body().trim().split("\\s+")[0].toLowerCase();
                MessageDigest digest = MessageDigest.getInstance("SHA-1");
                try (InputStream in = Files.newInputStream(temp)) {
                    byte[] buffer = new byte[65536];
                    int read;
                    while ((read = in.read(buffer)) != -1) digest.update(buffer, 0, read);
                }
                String actual = HexFormat.of().formatHex(digest.digest());
                if (!actual.equals(expected)) {
                    Files.deleteIfExists(temp);
                    throw new IllegalStateException("The checksum of " + url + " does not match.");
                }
            }
        }
        Files.move(temp, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        return Map.of("bytes", Files.size(target));
    }

    static HttpRequest.Builder request(String url, String authorization) {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(url));
        return authorization == null ? builder : builder.header("Authorization", authorization);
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

/** The mirrors, repositories and server credentials of the user's Maven settings, as Maven would use them. */
final class MavenSettings {
    static final Path USER = Path.of(System.getProperty("user.home"), ".m2", "settings.xml");
    static final List<String> CENTRAL = List.of("https://repo1.maven.org/maven2/", "https://repo.maven.apache.org/maven2/");

    record Place(String id, String url, String mirrorOf) {}

    final Map<String, String[]> servers = new LinkedHashMap<>();
    final List<Place> places = new ArrayList<>();

    static MavenSettings load() {
        MavenSettings settings = new MavenSettings();
        for (Path file : files()) {
            try {
                if (Files.isRegularFile(file)) settings.read(file);
            } catch (Exception unreadable) {
            }
        }
        return settings;
    }

    static List<Path> files() {
        List<Path> files = new ArrayList<>();
        files.add(USER);
        for (String home : new String[] { System.getProperty("maven.home"), System.getenv("MAVEN_HOME"), System.getenv("M2_HOME") })
            if (home != null && !home.isBlank()) files.add(Path.of(home, "conf", "settings.xml"));
        return files;
    }

    void read(Path file) throws Exception {
        Element root = parse(file).getDocumentElement();
        String master = null;
        for (Element server : all(root, "server")) {
            String id = text(server, "id");
            if (id == null || servers.containsKey(id)) continue;
            String password = text(server, "password");
            if (password != null && encrypted(password) != null) {
                if (master == null) master = master();
                password = master == null ? null : decrypt(encrypted(password), master);
            }
            servers.put(id, new String[] { text(server, "username"), password });
        }
        for (Element mirror : all(root, "mirror"))
            add(new Place(text(mirror, "id"), text(mirror, "url"), text(mirror, "mirrorOf")));
        for (Element repository : all(root, "repository")) add(new Place(text(repository, "id"), text(repository, "url"), null));
        for (Element repository : all(root, "pluginRepository")) add(new Place(text(repository, "id"), text(repository, "url"), null));
    }

    void add(Place place) {
        if (place.id() != null && place.url() != null) places.add(new Place(place.id(), slash(place.url()), place.mirrorOf()));
    }

    String mirrored(String url) {
        if (url.isEmpty()) return url;
        for (String central : CENTRAL) {
            if (!url.startsWith(central)) continue;
            for (Place place : places) {
                if (place.mirrorOf() == null) continue;
                List<String> of = Arrays.stream(place.mirrorOf().split(",")).map(String::trim).toList();
                if (of.contains("!central")) continue;
                if (of.contains("*") || of.contains("central") || of.contains("external:*") || of.contains("external:https:*"))
                    return place.url() + url.substring(central.length());
            }
        }
        return url;
    }

    String authorization(String url) {
        String[] credentials = null;
        int longest = -1;
        for (Place place : places) {
            String[] server = servers.get(place.id());
            if (server != null && server[0] != null && url.startsWith(place.url()) && place.url().length() > longest) {
                credentials = server;
                longest = place.url().length();
            }
        }
        if (credentials == null) {
            String host = URI.create(url).getHost();
            for (Place place : places) {
                String[] server = servers.get(place.id());
                if (server != null && server[0] != null && host != null && host.equalsIgnoreCase(URI.create(place.url()).getHost())) {
                    credentials = server;
                    break;
                }
            }
        }
        if (credentials == null) return null;
        String pair = credentials[0] + ":" + (credentials[1] == null ? "" : credentials[1]);
        return "Basic " + Base64.getEncoder().encodeToString(pair.getBytes(StandardCharsets.UTF_8));
    }

    static String master() {
        try {
            Path file = Path.of(System.getProperty("settings.security", USER.resolveSibling("settings-security.xml").toString()));
            if (!Files.isRegularFile(file)) return null;
            Element root = parse(file).getDocumentElement();
            String relocation = text(root, "relocation");
            if (relocation != null) root = parse(Path.of(relocation)).getDocumentElement();
            String master = text(root, "master");
            if (master == null) return null;
            String inner = encrypted(master);
            return inner == null ? master : decrypt(inner, "settings.security");
        } catch (Exception unreadable) {
            return null;
        }
    }

    static String encrypted(String value) {
        int start = value.indexOf('{');
        int end = value.lastIndexOf('}');
        while (start != -1 && start > 0 && value.charAt(start - 1) == '\\') start = value.indexOf('{', start + 1);
        if (start == -1 || end <= start) return null;
        return value.substring(start + 1, end);
    }

    static String decrypt(String base64, String password) {
        try {
            byte[] all = Base64.getMimeDecoder().decode(base64);
            byte[] salt = Arrays.copyOfRange(all, 0, 8);
            int pad = all[8];
            byte[] body = Arrays.copyOfRange(all, 9, all.length - pad);
            MessageDigest sha = MessageDigest.getInstance("SHA-256");
            sha.update(password.getBytes(StandardCharsets.UTF_8));
            sha.update(salt);
            byte[] keyAndIv = sha.digest();
            Cipher cipher = Cipher.getInstance("AES/CBC/PKCS5Padding");
            cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(keyAndIv, 0, 16, "AES"), new IvParameterSpec(keyAndIv, 16, 16));
            return new String(cipher.doFinal(body), StandardCharsets.UTF_8);
        } catch (Exception undecryptable) {
            return null;
        }
    }

    static Document parse(Path file) throws Exception {
        DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
        factory.setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true);
        factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
        factory.setExpandEntityReferences(false);
        return factory.newDocumentBuilder().parse(file.toFile());
    }

    static List<Element> all(Element root, String tag) {
        List<Element> found = new ArrayList<>();
        NodeList nodes = root.getElementsByTagName(tag);
        for (int i = 0; i < nodes.getLength(); i++) found.add((Element) nodes.item(i));
        return found;
    }

    static String text(Element parent, String tag) {
        for (Node child = parent.getFirstChild(); child != null; child = child.getNextSibling()) {
            if (child instanceof Element element && tag.equals(element.getTagName())) {
                String value = interpolate(element.getTextContent().trim());
                return value.isEmpty() ? null : value;
            }
        }
        return null;
    }

    static String interpolate(String value) {
        StringBuilder out = new StringBuilder();
        int at = 0;
        while (true) {
            int start = value.indexOf("${", at);
            int end = start == -1 ? -1 : value.indexOf('}', start);
            if (end == -1) return out.append(value.substring(at)).toString();
            String name = value.substring(start + 2, end);
            String replacement = name.startsWith("env.") ? System.getenv(name.substring(4)) : System.getProperty(name);
            out.append(value, at, start).append(replacement != null ? replacement : value.substring(start, end + 1));
            at = end + 1;
        }
    }

    static String slash(String url) {
        return url.endsWith("/") ? url : url + "/";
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
