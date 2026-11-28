/**
 * Kafka helpers for tests that start a real worker (recovery / outcome consumer).
 *
 * A worker started under a brand-new consumer group with `fromBeginning: true` re-reads the WHOLE
 * shared topic, i.e. every real merchant event ever published on this machine. Once the 24h Redis
 * idempotency key of an old event has expired, the worker runs that event again against the real
 * records. That is how test runs on 2026-11-12/13 re-ran old payment-failure events and their
 * blocked outcomes overwrote recovered payments (e.g. bb8b9991).
 *
 * `groupAtTopicEnd` commits the current end offset of every partition for the new group BEFORE the
 * worker joins, so the worker only sees messages the test publishes afterwards. No race with the
 * group join, and nothing on the topic is touched.
 */
import { getAdmin } from '../../kafka/kafka.client.js';

export async function groupAtTopicEnd(groupId, topic) {
  const admin = await getAdmin();
  const offsets = await admin.fetchTopicOffsets(topic);
  await admin.setOffsets({
    groupId,
    topic,
    partitions: offsets.map((p) => ({ partition: p.partition, offset: p.high })),
  });
  return groupId;
}
