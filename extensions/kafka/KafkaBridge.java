import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collection;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.Set;
import java.util.TreeMap;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.apache.kafka.clients.admin.Admin;
import org.apache.kafka.clients.admin.AlterConfigOp;
import org.apache.kafka.clients.admin.Config;
import org.apache.kafka.clients.admin.ConfigEntry;
import org.apache.kafka.clients.admin.ConsumerGroupDescription;
import org.apache.kafka.clients.admin.DescribeClusterResult;
import org.apache.kafka.clients.admin.GroupListing;
import org.apache.kafka.clients.admin.ListOffsetsResult;
import org.apache.kafka.clients.admin.ListTopicsOptions;
import org.apache.kafka.clients.admin.MemberDescription;
import org.apache.kafka.clients.admin.NewTopic;
import org.apache.kafka.clients.admin.OffsetSpec;
import org.apache.kafka.clients.admin.TopicDescription;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.clients.producer.RecordMetadata;
import org.apache.kafka.common.Node;
import org.apache.kafka.common.acl.AccessControlEntry;
import org.apache.kafka.common.acl.AccessControlEntryFilter;
import org.apache.kafka.common.acl.AclBinding;
import org.apache.kafka.common.acl.AclBindingFilter;
import org.apache.kafka.common.acl.AclOperation;
import org.apache.kafka.common.acl.AclPermissionType;
import org.apache.kafka.common.resource.PatternType;
import org.apache.kafka.common.resource.ResourcePattern;
import org.apache.kafka.common.resource.ResourcePatternFilter;
import org.apache.kafka.common.resource.ResourceType;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.TopicPartitionInfo;
import org.apache.kafka.common.config.ConfigResource;
import org.apache.kafka.common.header.Header;
import org.apache.kafka.common.header.internals.RecordHeader;
import org.apache.kafka.common.serialization.ByteArrayDeserializer;
import org.apache.kafka.common.serialization.ByteArraySerializer;

/**
 * Kalem's way to Kafka: an Admin client per connection, and consumers (without a group) and
 * producers made when asked, driven by commands in JSON lines on stdin. Each answer goes out on
 * stdout with its command's id.
 */
public class KafkaBridge {
    static final PrintStream OUT = new PrintStream(System.out, true, StandardCharsets.UTF_8);
    static final int MAX_VALUE = 256 * 1024;
    static final Map<String, Cluster> CLUSTERS = new ConcurrentHashMap<>();
    static final ExecutorService WORK = Executors.newCachedThreadPool(daemon("kafka"));

    static final class Cluster {
        final Properties properties;
        final Admin admin;
        KafkaProducer<byte[], byte[]> producer;

        Cluster(Properties properties) {
            this.properties = properties;
            this.admin = Admin.create(properties);
        }

        synchronized KafkaProducer<byte[], byte[]> producer() {
            if (producer == null) {
                Properties settings = new Properties();
                settings.putAll(properties);
                settings.put("key.serializer", ByteArraySerializer.class.getName());
                settings.put("value.serializer", ByteArraySerializer.class.getName());
                settings.put("acks", "all");
                settings.put("delivery.timeout.ms", "30000");
                settings.put("request.timeout.ms", "20000");
                settings.put("max.block.ms", "20000");
                settings.put("client.id", "kalem-producer");
                producer = new KafkaProducer<>(settings);
            }
            return producer;
        }

        KafkaConsumer<byte[], byte[]> consumer() {
            Properties settings = new Properties();
            settings.putAll(properties);
            settings.put("key.deserializer", ByteArrayDeserializer.class.getName());
            settings.put("value.deserializer", ByteArrayDeserializer.class.getName());
            settings.put("enable.auto.commit", "false");
            settings.put("auto.offset.reset", "earliest");
            settings.put("client.id", "kalem-reader");
            settings.remove("group.id");
            return new KafkaConsumer<>(settings);
        }

        void close() {
            if (producer != null) producer.close(Duration.ofSeconds(2));
            admin.close(Duration.ofSeconds(2));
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
            WORK.submit(() -> {
                Map<String, Object> reply = new LinkedHashMap<>();
                reply.put("id", command.get("id"));
                try {
                    reply.put("result", run(command));
                    reply.put("ok", true);
                } catch (Throwable error) {
                    reply.put("ok", false);
                    reply.put("error", describe(error));
                }
                emit(reply);
            });
        }
        for (Cluster each : CLUSTERS.values()) each.close();
        System.exit(0);
    }

    static void emit(Map<String, ?> message) {
        String text = Json.write(message);
        synchronized (OUT) {
            OUT.println(text);
        }
    }

    static String describe(Throwable error) {
        Throwable cause = error;
        while ((cause instanceof ExecutionException || cause.getClass().getName().endsWith("CompletionException")) && cause.getCause() != null)
            cause = cause.getCause();
        String message = cause.getMessage() == null ? cause.getClass().getSimpleName() : cause.getMessage();
        String name = cause.getClass().getSimpleName();
        if (name.equals("TimeoutException") && !message.contains("Timed out"))
            return "Timed out: " + message;
        return name.endsWith("Exception") && !name.equals("IllegalArgumentException") && !name.equals("IllegalStateException")
            ? name.replace("Exception", "") + ": " + message
            : message;
    }

    static <T> T await(org.apache.kafka.common.KafkaFuture<T> future) throws Exception {
        return future.get(30, TimeUnit.SECONDS);
    }

    /** Waits, five seconds at most, until what was changed is what is read. */
    static void settled(java.util.concurrent.Callable<Boolean> done) throws Exception {
        for (int tries = 0; tries < 50 && !done.call(); tries++) Thread.sleep(100);
    }

    static void configSettled(Cluster cluster, ConfigResource resource, AlterConfigOp change) throws Exception {
        String name = change.configEntry().name();
        boolean set = change.opType() == AlterConfigOp.OpType.SET;
        ConfigEntry.ConfigSource own = resource.type() == ConfigResource.Type.TOPIC ? ConfigEntry.ConfigSource.DYNAMIC_TOPIC_CONFIG : ConfigEntry.ConfigSource.DYNAMIC_BROKER_CONFIG;
        settled(() -> {
            ConfigEntry now = await(cluster.admin.describeConfigs(List.of(resource)).all()).get(resource).get(name);
            boolean changed = now != null && now.source() == own;
            return set ? changed && (now.isSensitive() || change.configEntry().value().equals(now.value())) : !changed;
        });
    }

    static Cluster cluster(Map<String, Object> command) {
        Cluster cluster = CLUSTERS.get(Json.string(command.get("cid")));
        if (cluster == null) throw new IllegalStateException("Not connected.");
        return cluster;
    }

    static Object run(Map<String, Object> command) throws Exception {
        String op = Json.string(command.get("op"));
        String topic = Json.string(command.get("topic"));
        switch (op) {
            case "connect":
                return connect(command);
            case "close": {
                Cluster cluster = CLUSTERS.remove(Json.string(command.get("cid")));
                if (cluster != null) cluster.close();
                return true;
            }
            case "topics":
                return topics(cluster(command), Boolean.TRUE.equals(command.get("internal")));
            case "topic":
                return topic(cluster(command), topic);
            case "groups":
                return groups(cluster(command));
            case "group":
                return group(cluster(command), Json.string(command.get("group")));
            case "consume":
                return consume(cluster(command), command);
            case "produce":
                return produce(cluster(command), command);
            case "createTopic": {
                int partitions = Math.max(1, (int) Json.number(command.get("partitions")));
                short replication = (short) Math.max(1, (int) Json.number(command.get("replication")));
                NewTopic created = new NewTopic(topic, partitions, replication);
                Map<String, String> configs = new HashMap<>();
                Json.object(command.get("configs")).forEach((name, value) -> configs.put(name, Json.string(value)));
                if (!configs.isEmpty()) created.configs(configs);
                await(cluster(command).admin.createTopics(List.of(created)).all());
                return true;
            }
            case "deleteTopic":
                await(cluster(command).admin.deleteTopics(List.of(topic)).all());
                return true;
            case "deleteRecords": {
                Cluster cluster = cluster(command);
                Map<TopicPartition, org.apache.kafka.clients.admin.RecordsToDelete> wanted = new HashMap<>();
                for (TopicPartition partition : partitionsOf(cluster, topic))
                    wanted.put(partition, org.apache.kafka.clients.admin.RecordsToDelete.beforeOffset(-1L));
                await(cluster.admin.deleteRecords(wanted).all());
                return true;
            }
            case "alterConfig": {
                ConfigResource resource = new ConfigResource(ConfigResource.Type.TOPIC, topic);
                ConfigEntry entry = new ConfigEntry(Json.string(command.get("name")), Json.string(command.get("value")));
                AlterConfigOp change = new AlterConfigOp(entry, Json.string(command.get("value")).isEmpty() ? AlterConfigOp.OpType.DELETE : AlterConfigOp.OpType.SET);
                await(cluster(command).admin.incrementalAlterConfigs(Map.of(resource, List.of(change))).all());
                configSettled(cluster(command), resource, change);
                return true;
            }
            case "resetOffsets":
                return resetOffsets(cluster(command), command);
            case "deleteGroup":
                await(cluster(command).admin.deleteConsumerGroups(List.of(Json.string(command.get("group")))).all());
                return true;
            case "overview":
                return overview(cluster(command));
            case "brokerConfigs":
                return configsOf(cluster(command), new ConfigResource(ConfigResource.Type.BROKER, Json.string(command.get("broker"))));
            case "alterBrokerConfig": {
                ConfigResource resource = new ConfigResource(ConfigResource.Type.BROKER, Json.string(command.get("broker")));
                String value = Json.string(command.get("value"));
                AlterConfigOp change = new AlterConfigOp(new ConfigEntry(Json.string(command.get("name")), value), value.isEmpty() ? AlterConfigOp.OpType.DELETE : AlterConfigOp.OpType.SET);
                await(cluster(command).admin.incrementalAlterConfigs(Map.of(resource, List.of(change))).all());
                configSettled(cluster(command), resource, change);
                return true;
            }
            case "addPartitions": {
                int total = (int) Json.number(command.get("partitions"));
                await(cluster(command).admin.createPartitions(Map.of(topic, org.apache.kafka.clients.admin.NewPartitions.increaseTo(total))).all());
                // The brokers learn of a change a moment after the controller answers.
                settled(() -> await(cluster(command).admin.describeTopics(List.of(topic)).allTopicNames()).get(topic).partitions().size() >= total);
                return true;
            }
            case "topicConsumers":
                return topicConsumers(cluster(command), topic);
            case "acls":
                return acls(cluster(command));
            case "createAcl":
                await(cluster(command).admin.createAcls(List.of(aclOf(command))).all());
                return true;
            case "deleteAcl": {
                AclBinding binding = aclOf(command);
                return await(cluster(command).admin.deleteAcls(List.of(binding.toFilter())).all()).size();
            }
            default:
                throw new IllegalArgumentException("Unknown op: " + op);
        }
    }

    // --- Cluster and topics -------------------------------------------------------------------

    static Object connect(Map<String, Object> command) throws Exception {
        String cid = Json.string(command.get("cid"));
        Properties properties = new Properties();
        Json.object(command.get("properties")).forEach((name, value) -> properties.put(name, Json.string(value)));
        properties.putIfAbsent("request.timeout.ms", "20000");
        properties.putIfAbsent("default.api.timeout.ms", "30000");
        properties.putIfAbsent("client.id", "kalem");
        Cluster cluster = new Cluster(properties);
        Map<String, Object> info = new LinkedHashMap<>();
        try {
            DescribeClusterResult described = cluster.admin.describeCluster();
            info.put("clusterId", await(described.clusterId()));
            Node controller = await(described.controller());
            info.put("controller", controller == null ? null : controller.idString());
            List<Object> nodes = new ArrayList<>();
            for (Node node : await(described.nodes())) {
                Map<String, Object> each = new LinkedHashMap<>();
                each.put("id", node.id());
                each.put("host", node.host());
                each.put("port", node.port());
                if (node.rack() != null) each.put("rack", node.rack());
                nodes.add(each);
            }
            info.put("nodes", nodes);
        } catch (Exception error) {
            cluster.close();
            throw error;
        }
        Cluster old = CLUSTERS.put(cid, cluster);
        if (old != null) old.close();
        return info;
    }

    static List<TopicPartition> partitionsOf(Cluster cluster, String topic) throws Exception {
        TopicDescription description = await(cluster.admin.describeTopics(List.of(topic)).allTopicNames()).get(topic);
        List<TopicPartition> out = new ArrayList<>();
        for (TopicPartitionInfo info : description.partitions()) out.add(new TopicPartition(topic, info.partition()));
        return out;
    }

    static Map<TopicPartition, Long> offsets(Cluster cluster, Collection<TopicPartition> partitions, OffsetSpec spec) throws Exception {
        Map<TopicPartition, OffsetSpec> wanted = new HashMap<>();
        for (TopicPartition partition : partitions) wanted.put(partition, spec);
        Map<TopicPartition, Long> out = new HashMap<>();
        if (wanted.isEmpty()) return out;
        for (Map.Entry<TopicPartition, ListOffsetsResult.ListOffsetsResultInfo> entry : await(cluster.admin.listOffsets(wanted).all()).entrySet())
            out.put(entry.getKey(), entry.getValue().offset());
        return out;
    }

    static Object topics(Cluster cluster, boolean internal) throws Exception {
        Set<String> names = await(cluster.admin.listTopics(new ListTopicsOptions().listInternal(internal)).names());
        Map<String, TopicDescription> described = names.isEmpty() ? Map.of() : await(cluster.admin.describeTopics(names).allTopicNames());
        List<TopicPartition> all = new ArrayList<>();
        for (TopicDescription each : described.values())
            for (TopicPartitionInfo info : each.partitions()) all.add(new TopicPartition(each.name(), info.partition()));
        Map<TopicPartition, Long> earliest = offsets(cluster, all, OffsetSpec.earliest());
        Map<TopicPartition, Long> latest = offsets(cluster, all, OffsetSpec.latest());
        List<Object> out = new ArrayList<>();
        for (TopicDescription each : described.values().stream().sorted(Comparator.comparing(TopicDescription::name)).toList()) {
            long messages = 0;
            for (TopicPartitionInfo info : each.partitions()) {
                TopicPartition partition = new TopicPartition(each.name(), info.partition());
                messages += Math.max(0, latest.getOrDefault(partition, 0L) - earliest.getOrDefault(partition, 0L));
            }
            Map<String, Object> topic = new LinkedHashMap<>();
            topic.put("name", each.name());
            topic.put("partitions", each.partitions().size());
            topic.put("replication", each.partitions().isEmpty() ? 0 : each.partitions().get(0).replicas().size());
            topic.put("messages", messages);
            topic.put("internal", each.isInternal());
            out.add(topic);
        }
        return out;
    }

    static Object topic(Cluster cluster, String name) throws Exception {
        TopicDescription description = await(cluster.admin.describeTopics(List.of(name)).allTopicNames()).get(name);
        List<TopicPartition> partitions = new ArrayList<>();
        for (TopicPartitionInfo info : description.partitions()) partitions.add(new TopicPartition(name, info.partition()));
        Map<TopicPartition, Long> earliest = offsets(cluster, partitions, OffsetSpec.earliest());
        Map<TopicPartition, Long> latest = offsets(cluster, partitions, OffsetSpec.latest());
        List<Object> rows = new ArrayList<>();
        for (TopicPartitionInfo info : description.partitions()) {
            TopicPartition partition = new TopicPartition(name, info.partition());
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("partition", info.partition());
            row.put("leader", info.leader() == null ? null : info.leader().id());
            row.put("replicas", info.replicas().stream().map(Node::id).toList());
            row.put("isr", info.isr().stream().map(Node::id).toList());
            row.put("earliest", earliest.get(partition));
            row.put("latest", latest.get(partition));
            rows.add(row);
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("name", name);
        out.put("internal", description.isInternal());
        out.put("partitions", rows);
        out.put("configs", configsOf(cluster, new ConfigResource(ConfigResource.Type.TOPIC, name)));
        return out;
    }

    static List<Object> configsOf(Cluster cluster, ConfigResource resource) throws Exception {
        Config config = await(cluster.admin.describeConfigs(List.of(resource)).all()).get(resource);
        List<Object> configs = new ArrayList<>();
        for (ConfigEntry entry : config.entries()) {
            Map<String, Object> each = new LinkedHashMap<>();
            each.put("name", entry.name());
            each.put("value", entry.isSensitive() ? "******" : entry.value());
            each.put("default", entry.isDefault());
            each.put("readOnly", entry.isReadOnly());
            each.put("source", entry.source().name());
            configs.add(each);
        }
        configs.sort(Comparator.comparing(each -> Json.string(((Map<?, ?>) each).get("name"))));
        return configs;
    }

    /** The cluster at a glance: its brokers with their leaders, replicas and disk use, and partitions that are not well. */
    static Object overview(Cluster cluster) throws Exception {
        DescribeClusterResult described = cluster.admin.describeCluster();
        Node controller = await(described.controller());
        Collection<Node> nodes = await(described.nodes());
        Set<String> names = await(cluster.admin.listTopics(new ListTopicsOptions().listInternal(true)).names());
        Map<String, TopicDescription> topics = names.isEmpty() ? Map.of() : await(cluster.admin.describeTopics(names).allTopicNames());
        Map<Integer, int[]> load = new HashMap<>();
        int partitions = 0;
        int underReplicated = 0;
        int offline = 0;
        int internal = 0;
        List<Object> unwell = new ArrayList<>();
        for (TopicDescription topic : topics.values()) {
            if (topic.isInternal() || topic.name().startsWith("__")) internal++;
            for (TopicPartitionInfo info : topic.partitions()) {
                partitions++;
                if (info.leader() != null) load.computeIfAbsent(info.leader().id(), id -> new int[2])[0]++;
                for (Node replica : info.replicas()) load.computeIfAbsent(replica.id(), id -> new int[2])[1]++;
                boolean down = info.leader() == null || info.leader().isEmpty();
                boolean under = info.isr().size() < info.replicas().size();
                if (down) offline++;
                if (under) underReplicated++;
                if ((down || under) && unwell.size() < 200) {
                    Map<String, Object> row = new LinkedHashMap<>();
                    row.put("topic", topic.name());
                    row.put("partition", info.partition());
                    row.put("leader", down ? null : info.leader().id());
                    row.put("replicas", info.replicas().stream().map(Node::id).toList());
                    row.put("isr", info.isr().stream().map(Node::id).toList());
                    unwell.add(row);
                }
            }
        }
        Map<Integer, Long> sizes = new HashMap<>();
        try {
            List<Integer> ids = nodes.stream().map(Node::id).toList();
            var dirs = cluster.admin.describeLogDirs(ids).allDescriptions().get(15, TimeUnit.SECONDS);
            dirs.forEach((broker, byDir) -> {
                long total = 0;
                for (var dir : byDir.values())
                    for (var replica : dir.replicaInfos().values()) total += replica.size();
                sizes.put(broker, total);
            });
        } catch (Exception notAllowed) {
        }
        List<Object> brokers = new ArrayList<>();
        for (Node node : nodes.stream().sorted(Comparator.comparingInt(Node::id)).toList()) {
            Map<String, Object> each = new LinkedHashMap<>();
            each.put("id", node.id());
            each.put("host", node.host());
            each.put("port", node.port());
            each.put("rack", node.rack());
            each.put("controller", controller != null && controller.id() == node.id());
            int[] counts = load.getOrDefault(node.id(), new int[2]);
            each.put("leaders", counts[0]);
            each.put("replicas", counts[1]);
            each.put("size", sizes.get(node.id()));
            brokers.add(each);
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("clusterId", await(described.clusterId()));
        out.put("controller", controller == null ? null : controller.id());
        out.put("brokers", brokers);
        out.put("topics", topics.size() - internal);
        out.put("internalTopics", internal);
        out.put("partitions", partitions);
        out.put("underReplicated", underReplicated);
        out.put("offline", offline);
        out.put("unwell", unwell);
        try {
            out.put("groups", await(cluster.admin.listGroups().all()).size());
        } catch (Exception notAllowed) {
            out.put("groups", null);
        }
        try {
            var features = cluster.admin.describeFeatures().featureMetadata().get(10, TimeUnit.SECONDS);
            var metadata = features.finalizedFeatures().get("metadata.version");
            if (metadata != null) out.put("metadataVersion", metadata.maxVersionLevel());
        } catch (Exception old) {
        }
        return out;
    }

    // --- ACLs ---------------------------------------------------------------------------------

    static Object acls(Cluster cluster) throws Exception {
        Collection<AclBinding> bindings;
        try {
            bindings = await(cluster.admin.describeAcls(AclBindingFilter.ANY).values());
        } catch (Exception error) {
            Throwable cause = error instanceof ExecutionException && error.getCause() != null ? error.getCause() : error;
            if (cause.getClass().getSimpleName().equals("SecurityDisabledException")) {
                Map<String, Object> out = new LinkedHashMap<>();
                out.put("disabled", true);
                out.put("acls", List.of());
                return out;
            }
            throw error;
        }
        List<Object> rows = new ArrayList<>();
        for (AclBinding binding : bindings) {
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("resourceType", binding.pattern().resourceType().name());
            row.put("name", binding.pattern().name());
            row.put("patternType", binding.pattern().patternType().name());
            row.put("principal", binding.entry().principal());
            row.put("host", binding.entry().host());
            row.put("operation", binding.entry().operation().name());
            row.put("permission", binding.entry().permissionType().name());
            rows.add(row);
        }
        rows.sort(Comparator.comparing((Object row) -> Json.string(((Map<?, ?>) row).get("principal")))
            .thenComparing(row -> Json.string(((Map<?, ?>) row).get("resourceType")))
            .thenComparing(row -> Json.string(((Map<?, ?>) row).get("name"))));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("disabled", false);
        out.put("acls", rows);
        return out;
    }

    static AclBinding aclOf(Map<String, Object> command) {
        String principal = Json.string(command.get("principal")).trim();
        if (principal.isEmpty()) throw new IllegalArgumentException("Give a principal, such as User:alice.");
        if (!principal.contains(":")) principal = "User:" + principal;
        String host = Json.string(command.get("host")).trim();
        String name = Json.string(command.get("name")).trim();
        ResourceType type = ResourceType.valueOf(Json.string(command.get("resourceType")).toUpperCase());
        if (type == ResourceType.CLUSTER) name = "kafka-cluster";
        if (name.isEmpty()) throw new IllegalArgumentException("Give the resource's name, or * for all.");
        String pattern = Json.string(command.get("patternType"));
        return new AclBinding(
            new ResourcePattern(type, name, pattern.isEmpty() ? PatternType.LITERAL : PatternType.valueOf(pattern.toUpperCase())),
            new AccessControlEntry(principal, host.isEmpty() ? "*" : host,
                AclOperation.valueOf(Json.string(command.get("operation")).toUpperCase()),
                AclPermissionType.valueOf(Json.string(command.get("permission")).isEmpty() ? "ALLOW" : Json.string(command.get("permission")).toUpperCase())));
    }

    // --- Consumer groups ----------------------------------------------------------------------

    static Object groups(Cluster cluster) throws Exception {
        Collection<GroupListing> listed = await(cluster.admin.listGroups().all());
        List<String> ids = new ArrayList<>();
        Map<String, Object> types = new HashMap<>();
        for (GroupListing each : listed) {
            String protocol = each.protocol();
            boolean consumer = each.type().map(type -> type.name().equals("CONSUMER") || type.name().equals("CLASSIC")).orElse(true)
                && (protocol.isEmpty() || protocol.equals("consumer"));
            if (!consumer) continue;
            ids.add(each.groupId());
            types.put(each.groupId(), each.type().map(Enum::name).orElse(""));
        }
        Map<String, ConsumerGroupDescription> described = ids.isEmpty() ? Map.of() : await(cluster.admin.describeConsumerGroups(ids).all());
        List<Object> out = new ArrayList<>();
        for (String id : ids.stream().sorted().toList()) {
            ConsumerGroupDescription description = described.get(id);
            Map<String, OffsetAndMetadata> committed = new HashMap<>();
            Map<TopicPartition, OffsetAndMetadata> offsets = await(cluster.admin.listConsumerGroupOffsets(id).partitionsToOffsetAndMetadata());
            Map<TopicPartition, Long> latest = offsets(cluster, offsets.keySet(), OffsetSpec.latest());
            long lag = 0;
            Set<String> topics = new HashSet<>();
            for (Map.Entry<TopicPartition, OffsetAndMetadata> entry : offsets.entrySet()) {
                if (entry.getValue() == null) continue;
                topics.add(entry.getKey().topic());
                lag += Math.max(0, latest.getOrDefault(entry.getKey(), 0L) - entry.getValue().offset());
            }
            Map<String, Object> group = new LinkedHashMap<>();
            group.put("id", id);
            group.put("state", description == null ? "" : description.groupState().name());
            group.put("members", description == null ? 0 : description.members().size());
            group.put("topics", topics.stream().sorted().toList());
            group.put("lag", lag);
            group.put("type", types.get(id));
            out.add(group);
        }
        return out;
    }

    /** The consumer groups that committed offsets on a topic, with their lag on it. */
    static Object topicConsumers(Cluster cluster, String topic) throws Exception {
        List<String> ids = new ArrayList<>();
        for (GroupListing each : await(cluster.admin.listGroups().all())) {
            String protocol = each.protocol();
            if (protocol.isEmpty() || protocol.equals("consumer")) ids.add(each.groupId());
        }
        List<TopicPartition> partitions = partitionsOf(cluster, topic);
        Map<TopicPartition, Long> latest = offsets(cluster, partitions, OffsetSpec.latest());
        Map<String, ConsumerGroupDescription> described = ids.isEmpty() ? Map.of() : await(cluster.admin.describeConsumerGroups(ids).all());
        List<Object> out = new ArrayList<>();
        for (String id : ids.stream().sorted().toList()) {
            Map<TopicPartition, OffsetAndMetadata> offsets = await(cluster.admin.listConsumerGroupOffsets(id).partitionsToOffsetAndMetadata());
            long lag = 0;
            int read = 0;
            for (TopicPartition partition : partitions) {
                OffsetAndMetadata committed = offsets.get(partition);
                if (committed == null) continue;
                read++;
                lag += Math.max(0, latest.getOrDefault(partition, 0L) - committed.offset());
            }
            ConsumerGroupDescription description = described.get(id);
            boolean assigned = description != null && description.members().stream()
                .anyMatch(member -> member.assignment().topicPartitions().stream().anyMatch(partition -> partition.topic().equals(topic)));
            if (read == 0 && !assigned) continue;
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("id", id);
            row.put("state", description == null ? "" : description.groupState().name());
            row.put("members", description == null ? 0 : description.members().size());
            row.put("partitions", read);
            row.put("lag", lag);
            out.add(row);
        }
        return out;
    }

    static Object group(Cluster cluster, String id) throws Exception {
        ConsumerGroupDescription description = await(cluster.admin.describeConsumerGroups(List.of(id)).all()).get(id);
        Map<TopicPartition, OffsetAndMetadata> offsets = await(cluster.admin.listConsumerGroupOffsets(id).partitionsToOffsetAndMetadata());
        Map<TopicPartition, String> owners = new HashMap<>();
        List<Object> members = new ArrayList<>();
        for (MemberDescription member : description.members()) {
            Map<String, Object> each = new LinkedHashMap<>();
            each.put("id", member.consumerId());
            each.put("client", member.clientId());
            each.put("host", member.host());
            List<String> assigned = new ArrayList<>();
            for (TopicPartition partition : member.assignment().topicPartitions()) {
                owners.put(partition, member.clientId() + " " + member.host());
                assigned.add(partition.topic() + "-" + partition.partition());
            }
            each.put("partitions", assigned);
            members.add(each);
        }
        Set<TopicPartition> all = new HashSet<>(offsets.keySet());
        all.addAll(owners.keySet());
        Map<TopicPartition, Long> latest = offsets(cluster, all, OffsetSpec.latest());
        List<Object> rows = new ArrayList<>();
        for (TopicPartition partition : all.stream().sorted(Comparator.comparing(TopicPartition::topic).thenComparing(TopicPartition::partition)).toList()) {
            OffsetAndMetadata committed = offsets.get(partition);
            Long end = latest.get(partition);
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("topic", partition.topic());
            row.put("partition", partition.partition());
            row.put("committed", committed == null ? null : committed.offset());
            row.put("latest", end);
            row.put("lag", committed == null || end == null ? null : Math.max(0, end - committed.offset()));
            row.put("owner", owners.get(partition));
            rows.add(row);
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("id", id);
        out.put("state", description.groupState().name());
        out.put("coordinator", description.coordinator() == null ? null : description.coordinator().id());
        out.put("assignor", description.partitionAssignor());
        out.put("members", members);
        out.put("offsets", rows);
        return out;
    }

    static Object resetOffsets(Cluster cluster, Map<String, Object> command) throws Exception {
        String id = Json.string(command.get("group"));
        String topic = Json.string(command.get("topic"));
        String to = Json.string(command.get("to"));
        ConsumerGroupDescription description = await(cluster.admin.describeConsumerGroups(List.of(id)).all()).get(id);
        if (!description.members().isEmpty())
            throw new IllegalStateException("The group " + id + " has " + description.members().size() + " active members: stop them before moving its offsets.");
        List<TopicPartition> partitions = partitionsOf(cluster, topic);
        Map<TopicPartition, Long> target = switch (to) {
            case "earliest" -> offsets(cluster, partitions, OffsetSpec.earliest());
            case "latest" -> offsets(cluster, partitions, OffsetSpec.latest());
            case "timestamp" -> {
                Map<TopicPartition, Long> found = offsets(cluster, partitions, OffsetSpec.forTimestamp((long) Json.number(command.get("timestamp"))));
                Map<TopicPartition, Long> latest = offsets(cluster, partitions, OffsetSpec.latest());
                found.replaceAll((partition, offset) -> offset < 0 ? latest.get(partition) : offset);
                yield found;
            }
            default -> throw new IllegalArgumentException("Reset to earliest, latest or a timestamp.");
        };
        Map<TopicPartition, OffsetAndMetadata> wanted = new HashMap<>();
        target.forEach((partition, offset) -> wanted.put(partition, new OffsetAndMetadata(offset)));
        await(cluster.admin.alterConsumerGroupOffsets(id, wanted).all());
        return target.size();
    }

    // --- Messages -----------------------------------------------------------------------------

    static Object consume(Cluster cluster, Map<String, Object> command) throws Exception {
        String topic = Json.string(command.get("topic"));
        int limit = Math.max(1, Math.min(5000, (int) Json.number(command.get("limit"))));
        String from = Json.string(command.get("from"));
        Object only = command.get("partition");
        List<TopicPartition> partitions = new ArrayList<>();
        for (TopicPartition partition : partitionsOf(cluster, topic))
            if (only == null || Json.string(only).isEmpty() || (int) Json.number(only) == partition.partition()) partitions.add(partition);
        Map<TopicPartition, Long> earliest = offsets(cluster, partitions, OffsetSpec.earliest());
        Map<TopicPartition, Long> latest = offsets(cluster, partitions, OffsetSpec.latest());
        Map<TopicPartition, Long> start = new HashMap<>();
        switch (from) {
            case "beginning" -> start.putAll(earliest);
            case "timestamp" -> {
                Map<TopicPartition, Long> found = offsets(cluster, partitions, OffsetSpec.forTimestamp((long) Json.number(command.get("timestamp"))));
                for (TopicPartition partition : partitions) {
                    long offset = found.getOrDefault(partition, -1L);
                    start.put(partition, offset < 0 ? latest.get(partition) : offset);
                }
            }
            case "offset" -> {
                long offset = (long) Json.number(command.get("offset"));
                for (TopicPartition partition : partitions)
                    start.put(partition, Math.max(earliest.get(partition), Math.min(offset, latest.get(partition))));
            }
            default -> {
                long each = Math.max(1, (long) Math.ceil((double) limit / Math.max(1, partitions.size())));
                for (TopicPartition partition : partitions)
                    start.put(partition, Math.max(earliest.get(partition), latest.get(partition) - each));
            }
        }
        List<ConsumerRecord<byte[], byte[]>> records = new ArrayList<>();
        Set<TopicPartition> open = new HashSet<>();
        for (TopicPartition partition : partitions)
            if (start.get(partition) < latest.get(partition)) open.add(partition);
        if (!open.isEmpty()) {
            try (KafkaConsumer<byte[], byte[]> consumer = cluster.consumer()) {
                consumer.assign(open);
                for (TopicPartition partition : open) consumer.seek(partition, start.get(partition));
                long deadline = System.currentTimeMillis() + Math.max(2000, Math.min(60_000, (long) Json.number(command.get("waitMs"))));
                while (!open.isEmpty() && records.size() < limit * (from.equals("end") || from.isEmpty() ? 1 : 1) && System.currentTimeMillis() < deadline) {
                    for (ConsumerRecord<byte[], byte[]> record : consumer.poll(Duration.ofMillis(500))) {
                        TopicPartition partition = new TopicPartition(record.topic(), record.partition());
                        if (record.offset() >= latest.get(partition)) {
                            open.remove(partition);
                            continue;
                        }
                        records.add(record);
                        if (record.offset() + 1 >= latest.get(partition)) open.remove(partition);
                    }
                    for (TopicPartition partition : new ArrayList<>(open))
                        if (consumer.position(partition) >= latest.get(partition)) open.remove(partition);
                    consumer.pause(consumer.assignment().stream().filter(partition -> !open.contains(partition)).toList());
                }
            }
        }
        records.sort(Comparator.comparingLong((ConsumerRecord<byte[], byte[]> record) -> record.timestamp()).thenComparingInt(ConsumerRecord::partition)
            .thenComparingLong(ConsumerRecord::offset));
        if (from.equals("end") || from.isEmpty()) {
            if (records.size() > limit) records = new ArrayList<>(records.subList(records.size() - limit, records.size()));
        } else if (records.size() > limit) records = new ArrayList<>(records.subList(0, limit));
        List<Object> out = new ArrayList<>();
        for (ConsumerRecord<byte[], byte[]> record : records) {
            Map<String, Object> each = new LinkedHashMap<>();
            each.put("partition", record.partition());
            each.put("offset", record.offset());
            each.put("timestamp", record.timestamp());
            each.put("key", decode(record.key()));
            each.put("value", decode(record.value()));
            Map<String, Object> headers = new LinkedHashMap<>();
            for (Header header : record.headers()) headers.put(header.key(), decode(header.value()));
            if (!headers.isEmpty()) each.put("headers", headers);
            each.put("size", Math.max(0, record.serializedValueSize()) + Math.max(0, record.serializedKeySize()));
            out.add(each);
        }
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("records", out);
        long total = 0;
        for (TopicPartition partition : partitions) total += latest.get(partition) - earliest.get(partition);
        result.put("total", total);
        return result;
    }

    /** Text when the bytes are UTF-8; otherwise base64, marked. A Schema Registry payload is marked with its schema id. */
    static Object decode(byte[] bytes) {
        if (bytes == null) return null;
        boolean clipped = bytes.length > MAX_VALUE;
        byte[] shown = clipped ? java.util.Arrays.copyOf(bytes, MAX_VALUE) : bytes;
        if (bytes.length > 5 && bytes[0] == 0) {
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("schemaId", ByteBuffer.wrap(bytes, 1, 4).getInt());
            out.put("base64", Base64.getEncoder().encodeToString(shown));
            out.put("length", bytes.length);
            return out;
        }
        try {
            String text = StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(shown)).toString();
            if (!clipped) return text;
            return Map.of("text", text, "length", bytes.length, "clipped", true);
        } catch (CharacterCodingException binary) {
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("base64", Base64.getEncoder().encodeToString(shown));
            out.put("length", bytes.length);
            return out;
        }
    }

    static Object produce(Cluster cluster, Map<String, Object> command) throws Exception {
        String topic = Json.string(command.get("topic"));
        Object partition = command.get("partition");
        Integer target = partition == null || Json.string(partition).isEmpty() ? null : (int) Json.number(partition);
        byte[] key = bytesOf(command, "key");
        byte[] value = bytesOf(command, "value");
        List<Header> headers = new ArrayList<>();
        Json.object(command.get("headers")).forEach((name, each) -> headers.add(new RecordHeader(name, Json.string(each).getBytes(StandardCharsets.UTF_8))));
        RecordMetadata sent = cluster.producer().send(new ProducerRecord<>(topic, target, null, key, value, headers)).get(30, TimeUnit.SECONDS);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("partition", sent.partition());
        out.put("offset", sent.offset());
        out.put("timestamp", sent.timestamp());
        return out;
    }

    /** A message's key or value: `<name>Base64` when it was serialized for a schema, else the text of `<name>`. */
    static byte[] bytesOf(Map<String, Object> command, String name) {
        Object encoded = command.get(name + "Base64");
        if (encoded != null) return Base64.getDecoder().decode(Json.string(encoded));
        Object text = command.get(name);
        return text == null ? null : Json.string(text).getBytes(StandardCharsets.UTF_8);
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
