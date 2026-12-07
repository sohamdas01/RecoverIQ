import * as dotenv from 'dotenv';
dotenv.config();

/**
 * The delayed retry scheduler runs only when RETRY_SCHEDULER_ENABLED is explicitly 'true'
 * (case-insensitive). Missing, 'false' and any other value keep it off, in every NODE_ENV.
 */
export function isRetrySchedulerEnabled(value) {
  return typeof value === 'string' && value.trim().toLowerCase() === 'true';
}

/**
 * Real Brevo email requests are made only when BREVO_EMAIL_ENABLED is explicitly 'true'
 * (case-insensitive). Missing, empty, 'false' and any other value keep delivery off (fail closed).
 */
export function isBrevoEmailEnabled(value) {
  return typeof value === 'string' && value.trim().toLowerCase() === 'true';
}

export const config = {
  port: parseInt(process.env.PORT || '4000', 10),
  env: process.env.NODE_ENV || 'development',
  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:3000',
  
  // Database & Cache
  databaseUrl: process.env.DATABASE_URL || 'postgresql://recoveriq_user:recoveriq_password@localhost:5433/recoveriq_db',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  firebase: {
    projectId: process.env.FIREBASE_PROJECT_ID || '',
  },
  
  // Microservices
  genaiServiceUrl: process.env.GENAI_SERVICE_URL || 'http://localhost:8001',
  mlServiceUrl: process.env.ML_SERVICE_URL || 'http://localhost:8000',

  // Auth & Security
  jwtSecret: process.env.JWT_SECRET || 'recoveriq-jwt-secret-key-default',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '8h',
  jwtIssuer: 'recoveriq-backend',
  jwtAudience: 'recoveriq-merchant-dashboard',
  // Browser origins allowed to call the API (comma-separated). Falls back to FRONTEND_URL.
  corsOrigins: (process.env.CORS_ORIGINS || process.env.FRONTEND_URL || 'http://localhost:3000')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean),
  // Failed-login throttling (per email and per client IP)
  loginRateLimit: {
    maxFailuresPerEmail: parseInt(process.env.LOGIN_MAX_FAILURES_PER_EMAIL || '5', 10),
    maxAttemptsPerIp: parseInt(process.env.LOGIN_MAX_ATTEMPTS_PER_IP || '30', 10),
    windowSeconds: parseInt(process.env.LOGIN_RATE_WINDOW_SECONDS || '900', 10),
  },
  recoveryLinkSecret: process.env.RECOVERY_LINK_SECRET || 'recoveriq-recovery-link-secret-default',
  recoveryLinkExpiryHours: 24,
  internalServiceToken: process.env.INTERNAL_SERVICE_TOKEN || 'recoveriq-internal-service-token-dev-secret',
  mlInternalToken: process.env.ML_INTERNAL_TOKEN || process.env.INTERNAL_SERVICE_TOKEN || 'recoveriq-internal-service-token-dev-secret',
  genaiInternalToken: process.env.GENAI_INTERNAL_TOKEN || process.env.INTERNAL_SERVICE_TOKEN || 'recoveriq-internal-service-token-dev-secret',

  // Razorpay
  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID || 'rzp_test_placeholder_key',
    keySecret: process.env.RAZORPAY_KEY_SECRET || 'rzp_test_placeholder_secret',
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || 'rzp_webhook_secret_placeholder',
  },

  // Brevo transactional email (recovery links). Unset key or sender = no email is sent.
  brevo: {
    // Off unless BREVO_EMAIL_ENABLED=true: a key in .env alone never sends email.
    emailEnabled: isBrevoEmailEnabled(process.env.BREVO_EMAIL_ENABLED),
    apiKey: process.env.BREVO_API_KEY || '',
    senderEmail: process.env.BREVO_SENDER_EMAIL || '',
    senderName: process.env.BREVO_SENDER_NAME || 'RecoverIQ',
    // Simulated payments carry made-up customer addresses: they are emailed only when the
    // recipient is listed here (comma-separated), e.g. your own inbox for a demo.
    simulationAllowedRecipients: (process.env.BREVO_SIMULATION_ALLOWED_RECIPIENTS || '')
      .split(',').map((e) => e.trim().toLowerCase()).filter(Boolean),
  },

  // Guardrail & Recovery Policy Thresholds
  guardrails: {
    maxAutoRetries: 3,
    autoRetryCooldownMinutes: 15,
    maxAutoApprovalAmount: 50000.00, // In INR (₹50,000)
    maxRecoveryMessagesPerDay: 2,
    fraudBlockThreshold: 0.85,
    highValueThreshold: 20000.00,
  },

  // Delayed retry scheduler worker (feature #19). Jobs live in PostgreSQL; these only tune polling.
  retryScheduler: {
    // Off unless RETRY_SCHEDULER_ENABLED=true. A due job only re-runs the policy for a direct retry,
    // which is refused (RULE_DIRECT_RETRY_DISABLED), so it never changes a payment's status.
    enabled: isRetrySchedulerEnabled(process.env.RETRY_SCHEDULER_ENABLED),
    pollIntervalMs: parseInt(process.env.RETRY_SCHEDULER_POLL_MS || '15000', 10),
    batchSize: parseInt(process.env.RETRY_SCHEDULER_BATCH_SIZE || '10', 10),
    // A claimed job not finished within this many seconds is treated as abandoned by a crashed worker.
    leaseSeconds: parseInt(process.env.RETRY_SCHEDULER_LEASE_SECONDS || '120', 10),
    // Claims per job before it is failed; bounds retries of transient errors (no infinite loops).
    maxAttempts: parseInt(process.env.RETRY_SCHEDULER_MAX_ATTEMPTS || '3', 10),
    // Times a due retry may be pushed back to the end of an active retry cooldown before it is blocked.
    maxCooldownDeferrals: parseInt(process.env.RETRY_SCHEDULER_MAX_COOLDOWN_DEFERRALS || '3', 10),
    // Backoff before re-running a job that hit a transient error: base * 2^(attempt - 1) seconds.
    retryBackoffSeconds: parseInt(process.env.RETRY_SCHEDULER_BACKOFF_SECONDS || '30', 10),
    maxOutcomePublishAttempts: parseInt(process.env.RETRY_SCHEDULER_MAX_PUBLISH_ATTEMPTS || '5', 10),
    // Optional: restrict this process's worker to one merchant's jobs. Unset = all merchants.
    merchantId: process.env.RETRY_SCHEDULER_MERCHANT_ID || null,
  },

  // Kafka Topics & Consumer Groups
  kafka: {
    brokers: (process.env.KAFKA_BROKERS || 'localhost:19092').split(',').map(b => b.trim()),
    clientId: process.env.KAFKA_CLIENT_ID || 'recoveriq-backend',
    paymentEventsTopic: process.env.KAFKA_PAYMENT_TOPIC || 'payment-events',
    recoveryOutcomesTopic: process.env.KAFKA_OUTCOME_TOPIC || 'recovery-outcomes',
    deadLetterTopic: process.env.KAFKA_DLQ_TOPIC || 'dead-letter-events',
    recoveryWorkerGroup: process.env.KAFKA_RECOVERY_GROUP || 'recovery-worker-group',
    outcomeWorkerGroup: process.env.KAFKA_OUTCOME_GROUP || 'outcome-worker-group',
    // Where a consumer group with NO committed offsets starts: 'earliest' (process the topic's full
    // retained history; safe because processed_events deduplicates) or 'latest' (only new events).
    // Never applies to a group that already has committed offsets, so it cannot skip unprocessed events.
    initialOffset: (process.env.KAFKA_CONSUMER_INITIAL_OFFSET || 'earliest').toLowerCase() === 'latest' ? 'latest' : 'earliest',
    // How long a worker's exclusive claim on an event lasts before a redelivery may take it over.
    claimLeaseSeconds: parseInt(process.env.KAFKA_EVENT_CLAIM_LEASE_SECONDS || '300', 10),
    // Claims an event may receive in total (first delivery + recoveries of expired leases). When they
    // are used up the lease sweeper dead-letters the event (or parks it for reconciliation if a case
    // already exists), so a poison event cannot loop forever.
    maxEventAttempts: parseInt(process.env.KAFKA_EVENT_MAX_ATTEMPTS || '5', 10),
    // Expired-lease recovery (kafka/lease-sweeper.worker.js). A stranded event is re-claimed only after
    // lease expiry + backoffBaseSeconds * 2^(attempts-1) (capped at backoffMaxSeconds), database clock.
    leaseRecovery: {
      // On by default in production only: a local / dev backend shares its database with test runs.
      enabled: process.env.KAFKA_LEASE_SWEEPER_ENABLED
        ? process.env.KAFKA_LEASE_SWEEPER_ENABLED !== 'false'
        : process.env.NODE_ENV === 'production',
      pollIntervalMs: parseInt(process.env.KAFKA_LEASE_SWEEPER_POLL_MS || '30000', 10),
      batchSize: parseInt(process.env.KAFKA_LEASE_SWEEPER_BATCH_SIZE || '10', 10),
      backoffBaseSeconds: parseInt(process.env.KAFKA_LEASE_BACKOFF_BASE_SECONDS || '30', 10),
      backoffMaxSeconds: parseInt(process.env.KAFKA_LEASE_BACKOFF_MAX_SECONDS || '3600', 10),
    },
    // Topics automated test runs must use (tests/helpers/run-tests.mjs sets them); a test process
    // refuses to consume anything else, so it can never read real merchant events.
    testTopicPrefix: 'recoveriq-test.',
  },

  // Transactional outbox relay (kafka/outbox-relay.worker.js, migration 0007). Publishes accepted
  // events that could not be published inline (Kafka down, or a crash between commit and publish).
  // On by default everywhere: without it such events would wait in the outbox. It only handles this
  // process's own topics, so a dev backend never publishes a test run's messages.
  outbox: {
    enabled: process.env.OUTBOX_RELAY_ENABLED ? process.env.OUTBOX_RELAY_ENABLED !== 'false' : true,
    pollIntervalMs: parseInt(process.env.OUTBOX_RELAY_POLL_MS || '5000', 10),
    batchSize: parseInt(process.env.OUTBOX_RELAY_BATCH_SIZE || '50', 10),
    leaseSeconds: parseInt(process.env.OUTBOX_RELAY_LEASE_SECONDS || '60', 10),
    // The relay leaves a fresh row alone this long so the inline publish after commit does the job.
    inlineGraceSeconds: parseInt(process.env.OUTBOX_INLINE_GRACE_SECONDS || '15', 10),
    backoffBaseSeconds: parseInt(process.env.OUTBOX_BACKOFF_BASE_SECONDS || '5', 10),
    backoffMaxSeconds: parseInt(process.env.OUTBOX_BACKOFF_MAX_SECONDS || '300', 10),
  },

  // Retry & DLQ Configuration
  retry: {
    maxRetries: parseInt(process.env.RETRY_MAX_ATTEMPTS || '3', 10),
    initialDelayMs: parseInt(process.env.RETRY_INITIAL_DELAY_MS || '100', 10),
    maxDelayMs: parseInt(process.env.RETRY_MAX_DELAY_MS || '2000', 10),
    backoffMultiplier: parseFloat(process.env.RETRY_BACKOFF_MULTIPLIER || '2'),
    jitter: true,
    entityRecheckRetries: parseInt(process.env.RETRY_ENTITY_RECHECK || '3', 10),
    entityRecheckDelayMs: parseInt(process.env.RETRY_ENTITY_DELAY_MS || '100', 10),
  },
};

/**
 * Purchase-failure simulation injects synthetic payment events into the live recovery pipeline.
 * Enabled by default outside production; in production it must be switched on explicitly.
 * Read at call time so it can be toggled per request/test.
 */
export function isSimulationEnabled(env = process.env) {
  const flag = (env.ENABLE_SIMULATION || '').toLowerCase();
  if (flag === 'true') return true;
  if (flag === 'false') return false;
  return (env.NODE_ENV || '').toLowerCase() !== 'production';
}

export const MIN_PRODUCTION_JWT_SECRET_LENGTH = 32;

export const INSECURE_DEFAULT_SECRETS = new Set([
  'recoveriq-jwt-secret-key-default',
  'recoveriq-jwt-secret-key',
  'recoveriq-super-secret-jwt-key',
  'recoveriq-super-secret-jwt-key-change-in-production',
  'recoveriq-recovery-link-secret-default',
  'recoveriq-recovery-link-signing-secret',
  'recoveriq-internal-service-token-dev-secret',
  'your-production-jwt-secret-min-32-chars',
  'your-production-recovery-link-secret-min-32-chars',
  'your-internal-service-token-secret',
  'your-ml-service-token-secret',
  'your-genai-service-token-secret',
]);

/**
 * Validates configuration for production readiness.
 * - In development/test mode: allows safe fallback defaults.
 * - In production mode: strictly requires explicit, non-default environment variables.
 *
 * @param {Object} [env=process.env] Optional environment object for testing
 * @returns {{ isValid: boolean, errors: string[] }} Validation result
 * @throws {Error} In production mode if required secrets are missing or insecure
 */
export function validateProductionConfig(env = process.env) {
  const isProd = (env.NODE_ENV || '').toLowerCase() === 'production';
  if (!isProd) {
    return { isValid: true, errors: [] };
  }

  const errors = [];
  const requiredProductionSecrets = [
    { key: 'JWT_SECRET', value: env.JWT_SECRET, label: 'JWT Signing Secret' },
    { key: 'RECOVERY_LINK_SECRET', value: env.RECOVERY_LINK_SECRET, label: 'Recovery Link Secret' },
    { key: 'DATABASE_URL', value: env.DATABASE_URL, label: 'PostgreSQL Database URL' },
    {
      key: 'ML_INTERNAL_TOKEN',
      value: env.ML_INTERNAL_TOKEN || env.INTERNAL_SERVICE_TOKEN,
      label: 'ML Service Internal Token',
    },
    {
      key: 'GENAI_INTERNAL_TOKEN',
      value: env.GENAI_INTERNAL_TOKEN || env.INTERNAL_SERVICE_TOKEN,
      label: 'GenAI Service Internal Token',
    },
  ];

  for (const { key, value, label } of requiredProductionSecrets) {
    if (!value || typeof value !== 'string' || value.trim() === '') {
      errors.push(`Missing mandatory production secret: ${key} (${label})`);
    } else if (INSECURE_DEFAULT_SECRETS.has(value.trim())) {
      errors.push(`Insecure default secret detected in production: ${key}='${value.trim()}'`);
    }
  }

  const jwtSecret = (env.JWT_SECRET || '').trim();
  if (jwtSecret && jwtSecret.length < MIN_PRODUCTION_JWT_SECRET_LENGTH) {
    errors.push(`JWT_SECRET is too short for production (minimum ${MIN_PRODUCTION_JWT_SECRET_LENGTH} characters)`);
  }

  const corsOrigins = (env.CORS_ORIGINS || env.FRONTEND_URL || '').trim();
  if (!corsOrigins) {
    errors.push('Missing mandatory production setting: CORS_ORIGINS or FRONTEND_URL (allowed browser origins)');
  } else if (corsOrigins.split(',').some((o) => o.trim() === '*')) {
    errors.push("CORS_ORIGINS must not contain '*' in production");
  }

  if (errors.length > 0) {
    const errorMsg = `[Config Error] Production startup failed with ${errors.length} configuration validation error(s):\n - ${errors.join('\n - ')}`;
    const err = new Error(errorMsg);
    err.validationErrors = errors;
    throw err;
  }

  return { isValid: true, errors: [] };
}

