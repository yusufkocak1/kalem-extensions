import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.net.ProxySelector;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpHeaders;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.time.Duration;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.crypto.Mac;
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
 * Kalem's way to S3 and the services that speak its API (MinIO, Ceph, Wasabi, R2…): requests
 * signed with AWS Signature V4, driven by commands in JSON lines on stdin. Each command carries
 * its connection; each answer goes out on stdout with the command's id.
 */
public class S3Bridge {
    static final PrintStream OUT = new PrintStream(System.out, true, StandardCharsets.UTF_8);
    static final ExecutorService WORK = Executors.newFixedThreadPool(6, daemon("s3"));
    static final Map<String, String> REGIONS = new ConcurrentHashMap<>();
    static final int MAX_TEXT = 2 * 1024 * 1024;
    static HttpClient client;
    static HttpClient trusting;

    static java.util.concurrent.ThreadFactory daemon(String name) {
        return runnable -> {
            Thread thread = new Thread(runnable, name);
            thread.setDaemon(true);
            return thread;
        };
    }

    static final class S3Error extends RuntimeException {
        final int status;
        final String code;

        S3Error(int status, String code, String message) {
            super(message);
            this.status = status;
            this.code = code;
        }
    }

    public static void main(String[] args) throws Exception {
        client = build(javaAndSystemTrust());
        trusting = build(trustAll());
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
            WORK.submit(() -> {
                Map<String, Object> reply = new LinkedHashMap<>();
                reply.put("id", command.get("id"));
                try {
                    reply.put("result", run(command));
                    reply.put("ok", true);
                } catch (Throwable error) {
                    reply.put("ok", false);
                    reply.put("error", error.getMessage() == null ? error.toString() : error.getMessage());
                    if (error instanceof S3Error s3) reply.put("status", s3.status);
                }
                emit(reply);
            });
        }
        System.exit(0);
    }

    static HttpClient build(SSLContext context) {
        return HttpClient.newBuilder()
            .proxy(ProxySelector.getDefault())
            .followRedirects(HttpClient.Redirect.NEVER)
            .connectTimeout(Duration.ofSeconds(20))
            .sslContext(context)
            .build();
    }

    static void emit(Map<String, ?> message) {
        String text = Json.write(message);
        synchronized (OUT) {
            OUT.println(text);
        }
    }

    // --- Commands -----------------------------------------------------------------------------

    static Object run(Map<String, Object> command) throws Exception {
        Conn conn = new Conn(Json.object(command.get("conn")));
        String bucket = Json.string(command.get("bucket"));
        String key = Json.string(command.get("key"));
        switch (Json.string(command.get("op"))) {
            case "buckets":
                return buckets(conn);
            case "list":
                return list(conn, bucket, Json.string(command.get("prefix")), Json.string(command.get("token")),
                    !Boolean.FALSE.equals(command.get("delimit")), (int) Json.number(command.get("max")));
            case "head":
                return head(conn, bucket, key);
            case "text":
                return text(conn, bucket, key);
            case "putText": {
                byte[] body = Json.string(command.get("text")).getBytes(StandardCharsets.UTF_8);
                String type = Json.string(command.get("contentType"));
                send(conn, "PUT", bucket, key, Map.of(), type.isEmpty() ? Map.of() : Map.of("content-type", type),
                    HttpRequest.BodyPublishers.ofByteArray(body), sha256Hex(body), HttpResponse.BodyHandlers.ofString());
                return Map.of("bytes", body.length);
            }
            case "putBase64": {
                byte[] body = Base64.getDecoder().decode(Json.string(command.get("data")));
                String type = Json.string(command.get("contentType"));
                send(conn, "PUT", bucket, key, Map.of(), type.isEmpty() ? Map.of() : Map.of("content-type", type),
                    HttpRequest.BodyPublishers.ofByteArray(body), sha256Hex(body), HttpResponse.BodyHandlers.ofString());
                return Map.of("bytes", body.length);
            }
            case "upload":
                return upload(conn, bucket, key, Path.of(Json.string(command.get("file"))), Json.string(command.get("contentType")));
            case "download":
                return download(conn, bucket, key, Path.of(Json.string(command.get("file"))));
            case "delete": {
                List<Object> keys = command.get("keys") instanceof List<?> list ? new ArrayList<>(list) : List.of(key);
                int deleted = 0;
                for (Object each : keys) {
                    send(conn, "DELETE", bucket, Json.string(each), Map.of(), Map.of(), HttpRequest.BodyPublishers.noBody(),
                        EMPTY_SHA256, HttpResponse.BodyHandlers.ofString());
                    deleted++;
                }
                return Map.of("deleted", deleted);
            }
            case "copy": {
                String from = Json.string(command.get("from"));
                String source = "/" + bucket + "/" + encodePath(from);
                send(conn, "PUT", bucket, key, Map.of(), Map.of("x-amz-copy-source", source, "x-amz-metadata-directive", "COPY"),
                    HttpRequest.BodyPublishers.noBody(), EMPTY_SHA256, HttpResponse.BodyHandlers.ofString());
                return true;
            }
            case "presign":
                return presign(conn, bucket, key, (int) Json.number(command.get("expires")));
            case "createBucket": {
                String body = conn.region.equals("us-east-1") ? ""
                    : "<CreateBucketConfiguration xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\"><LocationConstraint>"
                        + conn.region + "</LocationConstraint></CreateBucketConfiguration>";
                byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                send(conn, "PUT", bucket, "", Map.of(), Map.of(), HttpRequest.BodyPublishers.ofByteArray(bytes), sha256Hex(bytes),
                    HttpResponse.BodyHandlers.ofString());
                return true;
            }
            default:
                throw new IllegalArgumentException("Unknown op: " + command.get("op"));
        }
    }

    static Object buckets(Conn conn) throws Exception {
        Document doc = xml(send(conn, "GET", "", "", Map.of(), Map.of(), HttpRequest.BodyPublishers.noBody(), EMPTY_SHA256,
            HttpResponse.BodyHandlers.ofString()).body());
        List<Object> out = new ArrayList<>();
        for (Element bucket : all(doc.getDocumentElement(), "Bucket")) {
            Map<String, Object> each = new LinkedHashMap<>();
            each.put("name", text(bucket, "Name"));
            each.put("created", text(bucket, "CreationDate"));
            out.add(each);
        }
        return out;
    }

    static Object list(Conn conn, String bucket, String prefix, String token, boolean delimit, int max) throws Exception {
        Map<String, String> query = new TreeMap<>();
        query.put("list-type", "2");
        if (delimit) query.put("delimiter", "/");
        if (!prefix.isEmpty()) query.put("prefix", prefix);
        if (!token.isEmpty()) query.put("continuation-token", token);
        query.put("max-keys", String.valueOf(max > 0 ? Math.min(max, 1000) : 1000));
        Document doc = xml(send(conn, "GET", bucket, "", query, Map.of(), HttpRequest.BodyPublishers.noBody(), EMPTY_SHA256,
            HttpResponse.BodyHandlers.ofString()).body());
        Element root = doc.getDocumentElement();
        List<Object> folders = new ArrayList<>();
        for (Element each : all(root, "CommonPrefixes")) folders.add(text(each, "Prefix"));
        List<Object> objects = new ArrayList<>();
        for (Element each : all(root, "Contents")) {
            Map<String, Object> object = new LinkedHashMap<>();
            object.put("key", text(each, "Key"));
            object.put("size", Long.parseLong(text(each, "Size").isEmpty() ? "0" : text(each, "Size")));
            object.put("modified", text(each, "LastModified"));
            object.put("etag", text(each, "ETag").replace("\"", ""));
            object.put("storageClass", text(each, "StorageClass"));
            objects.add(object);
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("folders", folders);
        out.put("objects", objects);
        out.put("next", "true".equals(text(root, "IsTruncated")) ? text(root, "NextContinuationToken") : "");
        return out;
    }

    static Object head(Conn conn, String bucket, String key) throws Exception {
        HttpResponse<String> response = send(conn, "HEAD", bucket, key, Map.of(), Map.of(), HttpRequest.BodyPublishers.noBody(),
            EMPTY_SHA256, HttpResponse.BodyHandlers.ofString());
        Map<String, Object> headers = new TreeMap<>();
        response.headers().map().forEach((name, values) -> {
            String lower = name.toLowerCase();
            if (lower.startsWith("x-amz-meta-") || lower.startsWith("content-") || lower.equals("etag") || lower.equals("last-modified")
                || lower.equals("x-amz-storage-class") || lower.equals("x-amz-version-id") || lower.equals("x-amz-server-side-encryption")
                || lower.equals("cache-control") || lower.equals("expires"))
                headers.put(lower, String.join(", ", values));
        });
        return headers;
    }

    static Object text(Conn conn, String bucket, String key) throws Exception {
        HttpResponse<byte[]> response = send(conn, "GET", bucket, key, Map.of(), Map.of("range", "bytes=0-" + (MAX_TEXT - 1)),
            HttpRequest.BodyPublishers.noBody(), EMPTY_SHA256, HttpResponse.BodyHandlers.ofByteArray());
        byte[] data = response.body();
        Map<String, Object> out = new LinkedHashMap<>();
        String range = response.headers().firstValue("content-range").orElse("");
        long total = range.contains("/") ? Long.parseLong(range.substring(range.indexOf('/') + 1).replace("*", String.valueOf(data.length))) : data.length;
        out.put("size", total);
        out.put("clipped", total > data.length);
        out.put("contentType", response.headers().firstValue("content-type").orElse(""));
        try {
            out.put("text", StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(trimPartialUtf8(data, total > data.length))).toString());
        } catch (CharacterCodingException binary) {
            out.put("binary", true);
        }
        return out;
    }

    static byte[] trimPartialUtf8(byte[] data, boolean clipped) {
        if (!clipped) return data;
        int end = data.length;
        int back = 0;
        while (end > 0 && back < 4 && (data[end - 1] & 0xC0) == 0x80) {
            end--;
            back++;
        }
        if (end > 0 && (data[end - 1] & 0x80) != 0) end--;
        return Arrays.copyOf(data, end);
    }

    static Object upload(Conn conn, String bucket, String key, Path file, String contentType) throws Exception {
        if (!Files.isRegularFile(file)) throw new IllegalArgumentException(file + " is not a file.");
        String type = contentType.isEmpty() ? Files.probeContentType(file) : contentType;
        Map<String, String> headers = type == null ? Map.of() : Map.of("content-type", type);
        send(conn, "PUT", bucket, key, Map.of(), headers, HttpRequest.BodyPublishers.ofFile(file), "UNSIGNED-PAYLOAD",
            HttpResponse.BodyHandlers.ofString());
        return Map.of("bytes", Files.size(file));
    }

    static Object download(Conn conn, String bucket, String key, Path file) throws Exception {
        Files.createDirectories(file.toAbsolutePath().getParent());
        Path temp = file.resolveSibling(file.getFileName() + ".part");
        try {
            send(conn, "GET", bucket, key, Map.of(), Map.of(), HttpRequest.BodyPublishers.noBody(), EMPTY_SHA256,
                HttpResponse.BodyHandlers.ofFile(temp));
            Files.move(temp, file, StandardCopyOption.REPLACE_EXISTING);
        } finally {
            Files.deleteIfExists(temp);
        }
        return Map.of("bytes", Files.size(file), "file", file.toString());
    }

    static Object presign(Conn conn, String bucket, String key, int expires) throws Exception {
        Target target = target(conn, bucket, key);
        ZonedDateTime now = ZonedDateTime.now(ZoneOffset.UTC);
        String date = now.format(DATE);
        String stamp = now.format(STAMP);
        String region = regionOf(conn, bucket);
        String scope = date + "/" + region + "/s3/aws4_request";
        Map<String, String> query = new TreeMap<>();
        query.put("X-Amz-Algorithm", "AWS4-HMAC-SHA256");
        query.put("X-Amz-Credential", conn.accessKey + "/" + scope);
        query.put("X-Amz-Date", stamp);
        query.put("X-Amz-Expires", String.valueOf(expires > 0 ? Math.min(expires, 604800) : 3600));
        query.put("X-Amz-SignedHeaders", "host");
        if (!conn.sessionToken.isEmpty()) query.put("X-Amz-Security-Token", conn.sessionToken);
        String canonical = "GET\n" + target.path + "\n" + canonicalQuery(query) + "\nhost:" + target.host + "\n\nhost\nUNSIGNED-PAYLOAD";
        String signature = sign(conn.secretKey, date, region, stamp, scope, canonical);
        return target.base + target.path + "?" + canonicalQuery(query) + "&X-Amz-Signature=" + signature;
    }

    // --- Signing and sending ------------------------------------------------------------------

    static final String EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    static final DateTimeFormatter DATE = DateTimeFormatter.ofPattern("yyyyMMdd");
    static final DateTimeFormatter STAMP = DateTimeFormatter.ofPattern("yyyyMMdd'T'HHmmss'Z'");

    static final class Conn {
        final String endpoint;
        final String region;
        final String accessKey;
        final String secretKey;
        final String sessionToken;
        final boolean pathStyle;
        final boolean trustAll;

        Conn(Map<String, Object> raw) {
            String given = Json.string(raw.get("endpoint")).trim().replaceAll("/+$", "");
            region = Json.string(raw.get("region")).isBlank() ? "us-east-1" : Json.string(raw.get("region")).trim();
            endpoint = given.isEmpty() ? "https://s3." + region + ".amazonaws.com"
                : given.matches("(?i)^https?://.*") ? given : "https://" + given;
            accessKey = Json.string(raw.get("accessKey")).trim();
            secretKey = Json.string(raw.get("secretKey"));
            sessionToken = Json.string(raw.get("sessionToken")).trim();
            pathStyle = given.isEmpty() ? Boolean.TRUE.equals(raw.get("pathStyle")) : !Boolean.FALSE.equals(raw.get("pathStyle"));
            trustAll = Boolean.TRUE.equals(raw.get("trustAll"));
        }

        boolean aws() {
            return endpoint.matches("(?i)^https://s3[.-][a-z0-9-]+\\.amazonaws\\.com(\\.cn)?$") || endpoint.matches("(?i)^https://s3\\.amazonaws\\.com$");
        }
    }

    record Target(String base, String host, String path) {
    }

    static String regionOf(Conn conn, String bucket) {
        return bucket.isEmpty() ? conn.region : REGIONS.getOrDefault(conn.endpoint + "|" + bucket, conn.region);
    }

    static Target target(Conn conn, String bucket, String key) {
        String base = conn.endpoint;
        String region = regionOf(conn, bucket);
        if (conn.aws() && !region.equals(conn.region)) base = "https://s3." + region + ".amazonaws.com";
        URI uri = URI.create(base);
        boolean virtual = !bucket.isEmpty() && !conn.pathStyle && !bucket.contains(".");
        String host = (virtual ? bucket + "." : "") + uri.getHost() + (uri.getPort() == -1 ? "" : ":" + uri.getPort());
        String basePath = uri.getRawPath() == null ? "" : uri.getRawPath();
        String path = basePath + (bucket.isEmpty() ? "/" : virtual ? "/" + encodePath(key) : "/" + bucket + (key.isEmpty() ? "" : "/" + encodePath(key)));
        if (path.isEmpty()) path = "/";
        return new Target(uri.getScheme() + "://" + host, host, path);
    }

    static <T> HttpResponse<T> send(Conn conn, String method, String bucket, String key, Map<String, String> query,
        Map<String, String> extra, HttpRequest.BodyPublisher body, String payloadHash, HttpResponse.BodyHandler<T> handler) throws Exception {
        for (int attempt = 0; ; attempt++) {
            Target target = target(conn, bucket, key);
            String region = regionOf(conn, bucket);
            ZonedDateTime now = ZonedDateTime.now(ZoneOffset.UTC);
            String date = now.format(DATE);
            String stamp = now.format(STAMP);
            TreeMap<String, String> headers = new TreeMap<>();
            headers.put("host", target.host);
            headers.put("x-amz-content-sha256", payloadHash);
            headers.put("x-amz-date", stamp);
            if (!conn.sessionToken.isEmpty()) headers.put("x-amz-security-token", conn.sessionToken);
            extra.forEach((name, value) -> headers.put(name.toLowerCase(), value));
            StringBuilder canonicalHeaders = new StringBuilder();
            headers.forEach((name, value) -> canonicalHeaders.append(name).append(':').append(value.trim()).append('\n'));
            String signed = String.join(";", headers.keySet());
            String queryText = canonicalQuery(query);
            String canonical = method + "\n" + target.path + "\n" + queryText + "\n" + canonicalHeaders + "\n" + signed + "\n" + payloadHash;
            String scope = date + "/" + region + "/s3/aws4_request";
            String signature = sign(conn.secretKey, date, region, stamp, scope, canonical);
            HttpRequest.Builder request = HttpRequest.newBuilder(URI.create(target.base + target.path + (queryText.isEmpty() ? "" : "?" + queryText)))
                .timeout(Duration.ofMinutes(method.equals("PUT") || method.equals("GET") ? 30 : 2))
                .method(method, body);
            headers.forEach((name, value) -> {
                if (!name.equals("host") && !name.equals("content-length")) request.header(name, value);
            });
            request.header("Authorization", "AWS4-HMAC-SHA256 Credential=" + conn.accessKey + "/" + scope + ", SignedHeaders=" + signed
                + ", Signature=" + signature);
            HttpResponse<T> response = (conn.trustAll ? trusting : client).send(request.build(), handler);
            int status = response.statusCode();
            if (status < 300 || status == 304) return response;
            String movedTo = response.headers().firstValue("x-amz-bucket-region").orElse("");
            if (attempt == 0 && !bucket.isEmpty() && !movedTo.isEmpty() && !movedTo.equals(region) && (status == 301 || status == 400 || status == 307)) {
                REGIONS.put(conn.endpoint + "|" + bucket, movedTo);
                continue;
            }
            throw failure(status, response.headers(), response.body());
        }
    }

    static S3Error failure(int status, HttpHeaders headers, Object body) {
        String text = body instanceof String s ? s : body instanceof byte[] bytes ? new String(bytes, StandardCharsets.UTF_8) : "";
        String code = "";
        String message = "";
        try {
            if (text.trim().startsWith("<")) {
                Element root = xml(text).getDocumentElement();
                code = text(root, "Code");
                message = text(root, "Message");
            }
        } catch (Exception notXml) {
            // The status says enough.
        }
        if (code.isEmpty()) code = switch (status) {
            case 403 -> "AccessDenied";
            case 404 -> "NotFound";
            case 301 -> "PermanentRedirect";
            default -> "HTTP " + status;
        };
        String detail = message.isEmpty() ? switch (status) {
            case 403 -> "Access denied";
            case 404 -> "Not found";
            default -> "The server answered " + status;
        } : message;
        return new S3Error(status, code, code + ": " + detail);
    }

    static String canonicalQuery(Map<String, String> query) {
        TreeMap<String, String> sorted = new TreeMap<>();
        query.forEach((name, value) -> sorted.put(encode(name), encode(value)));
        StringBuilder out = new StringBuilder();
        sorted.forEach((name, value) -> {
            if (out.length() > 0) out.append('&');
            out.append(name).append('=').append(value);
        });
        return out.toString();
    }

    static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20").replace("*", "%2A").replace("%7E", "~");
    }

    static String encodePath(String key) {
        return String.join("/", Arrays.stream(key.split("/", -1)).map(S3Bridge::encode).toList());
    }

    static String sign(String secret, String date, String region, String stamp, String scope, String canonical) throws Exception {
        String toSign = "AWS4-HMAC-SHA256\n" + stamp + "\n" + scope + "\n" + sha256Hex(canonical.getBytes(StandardCharsets.UTF_8));
        byte[] key = hmac(("AWS4" + secret).getBytes(StandardCharsets.UTF_8), date);
        key = hmac(key, region);
        key = hmac(key, "s3");
        key = hmac(key, "aws4_request");
        return HexFormat.of().formatHex(hmac(key, toSign));
    }

    static byte[] hmac(byte[] key, String data) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(key, "HmacSHA256"));
        return mac.doFinal(data.getBytes(StandardCharsets.UTF_8));
    }

    static String sha256Hex(byte[] data) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(data));
    }

    // --- XML ----------------------------------------------------------------------------------

    static Document xml(String text) throws Exception {
        DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
        factory.setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true);
        factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
        factory.setNamespaceAware(false);
        return factory.newDocumentBuilder().parse(new ByteArrayInputStream(text.getBytes(StandardCharsets.UTF_8)));
    }

    static List<Element> all(Element root, String tag) {
        List<Element> out = new ArrayList<>();
        NodeList nodes = root.getElementsByTagName(tag);
        for (int i = 0; i < nodes.getLength(); i++) out.add((Element) nodes.item(i));
        return out;
    }

    static String text(Element parent, String tag) {
        for (Node child = parent.getFirstChild(); child != null; child = child.getNextSibling())
            if (child instanceof Element element && element.getTagName().equals(tag)) return element.getTextContent().trim();
        return "";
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
