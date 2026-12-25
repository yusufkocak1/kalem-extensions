import com.mongodb.ConnectionString;
import com.mongodb.MongoClientSettings;
import com.mongodb.MongoCredential;
import com.mongodb.client.MongoClient;
import com.mongodb.client.MongoClients;
import com.mongodb.client.MongoCollection;
import com.mongodb.client.MongoCursor;
import com.mongodb.client.MongoDatabase;
import com.mongodb.client.model.CountOptions;
import com.mongodb.client.model.IndexOptions;
import com.mongodb.client.model.ReplaceOptions;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.bson.BsonArray;
import org.bson.BsonDocument;
import org.bson.BsonValue;
import org.bson.Document;
import org.bson.conversions.Bson;
import org.bson.json.JsonMode;
import org.bson.json.JsonWriterSettings;

/**
 * Kalem's way to MongoDB: a client per connection (the official driver), driven by commands in
 * JSON lines on stdin. Filters, documents and pipelines come as MongoDB Extended JSON, documents go
 * back as relaxed Extended JSON text, so ObjectIds, dates and decimals keep what they are.
 */
public class MongoBridge {
    static final PrintStream OUT = new PrintStream(System.out, true, StandardCharsets.UTF_8);
    static final JsonWriterSettings RELAXED = JsonWriterSettings.builder().outputMode(JsonMode.RELAXED).build();
    /** For documents: a 64-bit integer says so, or an edited one would be saved back as a 32-bit one or a double. */
    static final JsonWriterSettings TYPED = JsonWriterSettings.builder().outputMode(JsonMode.RELAXED).int64Converter((value, writer) -> {
        writer.writeStartObject();
        writer.writeName("$numberLong");
        writer.writeString(Long.toString(value));
        writer.writeEndObject();
    }).build();
    static final Map<String, MongoClient> CLIENTS = new ConcurrentHashMap<>();
    static final ExecutorService WORK = Executors.newCachedThreadPool(runnable -> {
        Thread thread = new Thread(runnable, "mongo");
        thread.setDaemon(true);
        return thread;
    });
    static final int MAX_DOCUMENTS = 1000;

    public static void main(String[] args) throws Exception {
        emit(new Document("event", "ready").append("java", System.getProperty("java.version")));
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String line;
        while ((line = in.readLine()) != null) {
            if (line.isBlank()) continue;
            Document command;
            try {
                command = Document.parse(line);
            } catch (Exception error) {
                emit(new Document("event", "log").append("message", "Bad command: " + error.getMessage()));
                continue;
            }
            WORK.submit(() -> {
                Document reply = new Document("id", command.get("id"));
                try {
                    reply.append("result", run(command)).append("ok", true);
                } catch (Throwable error) {
                    reply.append("ok", false).append("error", describe(error));
                }
                emit(reply);
            });
        }
        for (MongoClient client : CLIENTS.values()) client.close();
        System.exit(0);
    }

    static void emit(Document message) {
        String text = message.toJson(RELAXED);
        synchronized (OUT) {
            OUT.println(text);
        }
    }

    static String describe(Throwable error) {
        Throwable cause = error;
        while (cause.getCause() != null && (cause.getMessage() == null || cause instanceof java.util.concurrent.ExecutionException)) cause = cause.getCause();
        String message = cause.getMessage() == null ? cause.getClass().getSimpleName() : cause.getMessage();
        if (cause.getClass().getSimpleName().equals("MongoTimeoutException")) {
            String reason = message.contains("exception=") ? message.replaceAll("(?s).*exception=\\{?([^}]*)\\}?.*", "$1") : "";
            return "The server could not be reached in time" + (reason.isBlank() ? "." : ": " + reason.trim());
        }
        if (cause.getClass().getSimpleName().equals("MongoCommandException")) {
            return message.replaceFirst("^Command execution failed on MongoDB server with error \\d+ \\(([^)]+)\\): '([^']*)'.*$", "$1: $2");
        }
        return message;
    }

    static MongoClient client(Document command) {
        MongoClient client = CLIENTS.get(command.getString("cid"));
        if (client == null) throw new IllegalStateException("Not connected.");
        return client;
    }

    static MongoCollection<Document> collection(Document command) {
        return client(command).getDatabase(command.getString("db")).getCollection(command.getString("collection"));
    }

    static Bson json(Document command, String key) {
        String text = command.getString(key);
        return text == null || text.isBlank() ? new BsonDocument() : BsonDocument.parse(text);
    }

    static List<BsonDocument> pipeline(String text) {
        List<BsonDocument> stages = new ArrayList<>();
        if (text == null || text.isBlank()) return stages;
        BsonArray array = BsonArray.parse(text);
        for (BsonValue each : array) stages.add(each.asDocument());
        return stages;
    }

    static Object run(Document command) throws Exception {
        String op = command.getString("op");
        switch (op) {
            case "connect":
                return connect(command);
            case "close": {
                MongoClient client = CLIENTS.remove(command.getString("cid"));
                if (client != null) client.close();
                return true;
            }
            case "databases": {
                List<Document> out = new ArrayList<>();
                for (Document each : client(command).listDatabases()) out.add(new Document("name", each.getString("name")).append("size", each.get("sizeOnDisk")).append("empty", each.get("empty")));
                out.sort((a, b) -> a.getString("name").compareToIgnoreCase(b.getString("name")));
                return out;
            }
            case "collections": {
                MongoDatabase database = client(command).getDatabase(command.getString("db"));
                List<Document> out = new ArrayList<>();
                for (Document each : database.listCollections()) {
                    String name = each.getString("name");
                    String type = each.getString("type");
                    out.add(new Document("name", name).append("type", type == null ? "collection" : type));
                }
                out.sort((a, b) -> a.getString("name").compareToIgnoreCase(b.getString("name")));
                return out;
            }
            case "count": {
                MongoCollection<Document> collection = collection(command);
                Bson filter = json(command, "filter");
                if (((BsonDocument) filter).isEmpty()) return collection.estimatedDocumentCount();
                return collection.countDocuments(filter, new CountOptions().maxTime(20, TimeUnit.SECONDS).limit(100_000));
            }
            case "find":
                return find(command);
            case "aggregate": {
                int limit = Math.min(MAX_DOCUMENTS, command.getInteger("limit", 100));
                List<String> out = new ArrayList<>();
                try (MongoCursor<Document> cursor = collection(command).aggregate(pipeline(command.getString("pipeline"))).maxTime(60, TimeUnit.SECONDS).batchSize(limit).iterator()) {
                    while (cursor.hasNext() && out.size() < limit) out.add(cursor.next().toJson(TYPED));
                    return new Document("documents", out).append("more", cursor.hasNext());
                }
            }
            case "insert": {
                Document document = Document.parse(command.getString("document"));
                collection(command).insertOne(document);
                return new Document("id", new Document("_id", document.get("_id")).toJson(TYPED));
            }
            case "replace": {
                BsonDocument id = BsonDocument.parse(command.getString("target"));
                Document document = Document.parse(command.getString("document"));
                long matched = collection(command).replaceOne(new BsonDocument("_id", id.get("_id")), document, new ReplaceOptions().upsert(false)).getMatchedCount();
                if (matched == 0) throw new IllegalStateException("The document is not there any more.");
                return matched;
            }
            case "delete": {
                BsonDocument id = BsonDocument.parse(command.getString("target"));
                return collection(command).deleteOne(new BsonDocument("_id", id.get("_id"))).getDeletedCount();
            }
            case "deleteMany":
                return collection(command).deleteMany(json(command, "filter")).getDeletedCount();
            case "updateMany": {
                Bson update = command.getString("update").trim().startsWith("[") ? null : json(command, "update");
                if (update == null) return collection(command).updateMany(json(command, "filter"), pipeline(command.getString("update"))).getModifiedCount();
                return collection(command).updateMany(json(command, "filter"), update).getModifiedCount();
            }
            case "indexes": {
                List<String> out = new ArrayList<>();
                for (Document each : collection(command).listIndexes()) out.add(each.toJson(RELAXED));
                return out;
            }
            case "createIndex": {
                IndexOptions options = new IndexOptions();
                if (command.getBoolean("unique", false)) options.unique(true);
                String name = command.getString("name");
                if (name != null && !name.isBlank()) options.name(name);
                return collection(command).createIndex(json(command, "keys"), options);
            }
            case "dropIndex":
                collection(command).dropIndex(command.getString("name"));
                return true;
            case "createCollection":
                client(command).getDatabase(command.getString("db")).createCollection(command.getString("collection"));
                return true;
            case "dropCollection":
                collection(command).drop();
                return true;
            default:
                throw new IllegalArgumentException("Unknown op: " + op);
        }
    }

    static Document connect(Document command) {
        String uri = command.getString("uri");
        ConnectionString connection = new ConnectionString(uri);
        MongoClientSettings.Builder settings = MongoClientSettings.builder()
            .applyConnectionString(connection)
            .applicationName("Kalem")
            .applyToClusterSettings(builder -> builder.serverSelectionTimeout(15, TimeUnit.SECONDS))
            .applyToSocketSettings(builder -> builder.connectTimeout(10, TimeUnit.SECONDS).readTimeout(120, TimeUnit.SECONDS));
        String user = command.getString("user");
        if (user != null && !user.isBlank() && connection.getCredential() == null) {
            String source = command.getString("authSource");
            settings.credential(MongoCredential.createCredential(user, source == null || source.isBlank() ? "admin" : source, command.getString("password").toCharArray()));
        }
        MongoClient client = MongoClients.create(settings.build());
        try {
            Document info = client.getDatabase("admin").runCommand(new Document("buildInfo", 1));
            Document hello = client.getDatabase("admin").runCommand(new Document("hello", 1));
            MongoClient old = CLIENTS.put(command.getString("cid"), client);
            if (old != null) old.close();
            return new Document("version", info.getString("version"))
                .append("database", connection.getDatabase())
                .append("replicaSet", hello.getString("setName"))
                .append("primary", hello.getBoolean("isWritablePrimary", hello.getBoolean("ismaster", true)));
        } catch (RuntimeException error) {
            client.close();
            throw error;
        }
    }

    static Document find(Document command) {
        MongoCollection<Document> collection = collection(command);
        int limit = Math.max(1, Math.min(MAX_DOCUMENTS, command.getInteger("limit", 50)));
        int skip = Math.max(0, command.getInteger("skip", 0));
        List<String> out = new ArrayList<>();
        var cursor = collection.find(json(command, "filter")).projection(json(command, "projection")).sort(json(command, "sort")).skip(skip).limit(limit + 1).maxTime(60, TimeUnit.SECONDS);
        for (Document each : cursor) {
            if (out.size() == limit) return new Document("documents", out).append("more", true);
            out.add(each.toJson(TYPED));
        }
        return new Document("documents", out).append("more", false);
    }
}
