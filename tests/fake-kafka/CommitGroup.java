import java.util.Map;
import java.util.Properties;
import org.apache.kafka.clients.admin.Admin;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.common.TopicPartition;

/** Commits an offset for a consumer group, as a consumer that read that far would: `<bootstrap> <group> <topic> <partition> <offset>`. */
public class CommitGroup {
    public static void main(String[] args) throws Exception {
        Properties properties = new Properties();
        properties.put("bootstrap.servers", args[0]);
        try (Admin admin = Admin.create(properties)) {
            admin.alterConsumerGroupOffsets(args[1], Map.of(new TopicPartition(args[2], Integer.parseInt(args[3])), new OffsetAndMetadata(Long.parseLong(args[4])))).all().get();
        }
    }
}
