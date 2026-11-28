import * as dotenv from 'dotenv';
import { config, validateProductionConfig } from './services/config/index.js';
import { createApp } from './app.js';

// Validate production secrets configuration if running in production mode
validateProductionConfig();

import { initKafkaTopics, disconnectKafka } from './kafka/kafka.client.js';
import { startRecoveryConsumer, stopRecoveryConsumer } from './kafka/consumers/recovery.consumer.js';
import { startOutcomeConsumer, stopOutcomeConsumer } from './kafka/consumers/outcome.consumer.js';
import { startRetryScheduler, stopRetryScheduler } from './services/scheduler/retry-scheduler.worker.js';
import { startLeaseSweeper, stopLeaseSweeper } from './kafka/lease-sweeper.worker.js';
import { startOutboxRelay, stopOutboxRelay } from './kafka/outbox-relay.worker.js';

dotenv.config();

const app = createApp();

const PORT = config.port || 4000;

const server = app.listen(PORT, async () => {
  console.log(`=========================================`);
  console.log(` RecoverIQ Backend API is running on port ${PORT}`);
  console.log(` Health: http://localhost:${PORT}/health`);
  console.log(`=========================================`);

  // Delayed retry scheduler (feature #19). Jobs are durable in PostgreSQL, so it is independent of
  // Kafka start-up; several backend instances can run it at once.
  if (config.retryScheduler.enabled) {
    startRetryScheduler();
  }

  // Transactional outbox relay (migration 0007): publishes accepted events that could not be published
  // inline (Kafka down, or a crash between commit and publish). Durable in PostgreSQL, retries until
  // Kafka is reachable, safe to run on several instances.
  if (config.outbox.enabled) {
    startOutboxRelay();
  }

  // Initialize Kafka topics in background on startup
  try {
    await initKafkaTopics();
    // Start recovery worker consumer if enabled
    if (process.env.START_RECOVERY_WORKER !== 'false') {
      await startRecoveryConsumer();
      // Resumes events whose worker died mid-processing (expired leases). Database-driven, so several
      // instances may run it; on by default in production only (KAFKA_LEASE_SWEEPER_ENABLED).
      if (config.kafka.leaseRecovery.enabled) startLeaseSweeper();
    }
    // Start outcome worker consumer if enabled
    if (process.env.START_OUTCOME_WORKER !== 'false') {
      await startOutcomeConsumer();
    }
  } catch (err) {
    console.warn(`[Kafka] Startup notice: ${err.message}`);
  }
});

// Graceful shutdown
process.on('SIGTERM', async () => {
  console.log('[Server] SIGTERM received. Shutting down gracefully...');
  await stopRetryScheduler();
  await stopOutboxRelay();
  await stopLeaseSweeper();
  await stopRecoveryConsumer();
  await stopOutcomeConsumer();
  await disconnectKafka();
  server.close(() => process.exit(0));
});

process.on('SIGINT', async () => {
  console.log('[Server] SIGINT received. Shutting down gracefully...');
  await stopRetryScheduler();
  await stopOutboxRelay();
  await stopLeaseSweeper();
  await stopRecoveryConsumer();
  await stopOutcomeConsumer();
  await disconnectKafka();
  server.close(() => process.exit(0));
});

export default app;
