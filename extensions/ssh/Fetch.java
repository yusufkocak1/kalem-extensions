import java.io.InputStream;
import java.io.PrintStream;
import java.net.ProxySelector;
import java.net.URI;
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
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;
import javax.xml.XMLConstants;
import javax.xml.parsers.DocumentBuilderFactory;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.Node;
import org.w3c.dom.NodeList;

/**
 * Downloads the jars an extension's helper needs, once: `java Fetch.java <repository> <folder>
 * group:artifact:version…`. Each jar's path, or what went wrong, goes out on stdout as JSON.
 */
public class Fetch {
    public static void main(String[] args) {
        PrintStream out = new PrintStream(System.out, true, StandardCharsets.UTF_8);
        String repository = args[0].replaceAll("/+$", "");
        Path folder = Path.of(args[1]);
        for (String coordinates : Arrays.copyOfRange(args, 2, args.length)) {
            Map<String, Object> line = new LinkedHashMap<>();
            line.put("coordinates", coordinates);
            try {
                String[] parts = coordinates.split(":");
                String file = parts[1] + "-" + parts[2] + ".jar";
                String url = repository + "/" + parts[0].replace('.', '/') + "/" + parts[1] + "/" + parts[2] + "/" + file;
                Path target = folder.resolve(file);
                line.put("file", target.toString());
                if (!Files.isRegularFile(target)) {
                    out.println(Json.write(Map.of("event", "downloading", "file", file)));
                    Downloads.download(url, target.toString(), url + ".sha1");
                }
                line.put("ok", true);
            } catch (Exception error) {
                line.put("ok", false);
                line.put("error", error.getMessage() == null ? error.toString() : error.getMessage());
            }
            out.println(Json.write(line));
        }
    }
}

/** Downloads a jar the way Maven would: mirrors, credentials, the OS's trusted roots, its checksum. */
final class Downloads {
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
