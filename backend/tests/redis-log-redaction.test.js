/**
 * The Redis client never logs REDIS_URL credentials.
 *
 * REDIS_URL carries the Redis password in staging (redis://:<password>@redis:6379). The connect log
 * must show only scheme://host:port, and connection warnings must not echo a connection string or the
 * password, while the client still authenticates with that password.
 *
 * Only a synthetic, randomly generated password is used, and no assertion prints it: every check is a
 * boolean with a fixed message. The end-to-end cases run redis/redis.client.js in a child process
 * against a local fake TCP server (or a closed port); no real Redis is contacted.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { describeRedisTarget, redactRedisSecrets } from '../redis/redis-log-safe.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_URL = pathToFileURL(path.join(__dirname, '..', 'redis', 'redis.client.js')).href;

const syntheticPassword = () => `synthetic-redis-pw-${crypto.randomBytes(12).toString('hex')}`;

/**
 * Imports redis.client.js in a child process with the given REDIS_URL and collects its stdout+stderr
 * until `doneWhen(output)` is true (or the timeout passes), then kills it. The child runs in an empty
 * temporary directory so dotenv cannot load any real .env file.
 */
function runClient(redisUrl, doneWhen, timeoutMs = 8000) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'riq-redis-log-'));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(CLIENT_URL)});`], {
      cwd,
      env: { ...process.env, REDIS_URL: redisUrl },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let stopping = false;
    // Stop the child; the temp directory is removed only once it has exited (Windows locks a cwd in use).
    const stop = () => {
      if (stopping) return;
      stopping = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
    };
    const onData = (chunk) => {
      output += chunk.toString();
      if (doneWhen(output)) setTimeout(stop, 200); // let any follow-up line arrive
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('close', () => {
      clearTimeout(timer);
      try {
        fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // best effort: an empty temp directory left behind is harmless
      }
      resolve(output);
    });
    const timer = setTimeout(stop, timeoutMs);
  });
}

/** A local TCP server that accepts Redis connections, records what clients send and answers +OK. */
async function startFakeRedis() {
  let received = '';
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('data', (chunk) => {
      received += chunk.toString();
      socket.write('+OK\r\n');
    });
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    received: () => received,
    close: () => new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(resolve);
    }),
  };
}

/** A local port with nothing listening on it. */
async function closedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe('describeRedisTarget: credential-free connection target for logs', () => {
  it('keeps scheme, host, port and db, drops the password', () => {
    const pw = syntheticPassword();
    const target = describeRedisTarget(`redis://:${pw}@redis:6379`);
    assert.strictEqual(target, 'redis://redis:6379');
    assert.ok(!target.includes(pw), 'password must not appear in the target');
  });

  it('drops username, password and query string; keeps the db index and rediss scheme', () => {
    const pw = syntheticPassword();
    const target = describeRedisTarget(`rediss://app-user:${pw}@cache.internal:6380/2?password=${pw}`);
    assert.strictEqual(target, 'rediss://cache.internal:6380/2');
    assert.ok(!target.includes(pw), 'password must not appear in the target');
    assert.ok(!target.includes('app-user'), 'username must not appear in the target');
  });

  it('handles percent-encoded passwords with URL-special characters', () => {
    const raw = `p@ss:w/rd%${crypto.randomBytes(6).toString('hex')}`;
    const target = describeRedisTarget(`redis://:${encodeURIComponent(raw)}@10.0.0.5:6379`);
    assert.strictEqual(target, 'redis://10.0.0.5:6379');
    assert.ok(!target.includes(raw) && !target.includes(encodeURIComponent(raw)), 'password must not appear in the target');
  });

  it('defaults the port and describes the local default URL', () => {
    assert.strictEqual(describeRedisTarget('redis://redis'), 'redis://redis:6379');
    assert.strictEqual(describeRedisTarget('redis://localhost:6379'), 'redis://localhost:6379');
  });

  it('never echoes an unparseable value', () => {
    const pw = syntheticPassword();
    const target = describeRedisTarget(`not a url ${pw}`);
    assert.strictEqual(target, '[unparseable REDIS_URL]');
  });
});

describe('redactRedisSecrets: scrubs error text', () => {
  it('removes user info from any embedded connection string', () => {
    const pw = syntheticPassword();
    const out = redactRedisSecrets(`failed to reach redis://user:${pw}@redis:6379/0 (timeout)`, 'redis://redis:6379');
    assert.ok(!out.includes(pw), 'password must be removed');
    assert.ok(out.includes('redis://[REDACTED]@redis:6379/0') && out.includes('(timeout)'), 'safe context must be kept');
  });

  it('removes the configured password (raw and decoded) wherever it appears', () => {
    const raw = `pw:${crypto.randomBytes(8).toString('hex')}/x`;
    const url = `redis://:${encodeURIComponent(raw)}@redis:6379`;
    const out = redactRedisSecrets(`AUTH ${raw} rejected; encoded ${encodeURIComponent(raw)}`, url);
    assert.ok(!out.includes(raw) && !out.includes(encodeURIComponent(raw)), 'password must be removed');
    assert.ok(out.startsWith('AUTH [REDACTED] rejected'), 'message context must be kept');
  });

  it('leaves ordinary error messages unchanged', () => {
    const msg = 'connect ECONNREFUSED 127.0.0.1:6379';
    assert.strictEqual(redactRedisSecrets(msg, `redis://:${syntheticPassword()}@redis:6379`), msg);
    assert.strictEqual(redactRedisSecrets(undefined, 'redis://redis:6379'), '');
  });
});

describe('redis.client.js logs (child process, synthetic password)', () => {
  it('successful connection: logs host:port only, and still authenticates with the password', async () => {
    const pw = syntheticPassword();
    const fake = await startFakeRedis();
    try {
      const output = await runClient(`redis://:${pw}@127.0.0.1:${fake.port}`, (out) => out.includes('[Redis] Connected successfully'));
      assert.ok(output.includes(`[Redis] Connected successfully to redis://127.0.0.1:${fake.port}`), 'connect log must show the credential-free target');
      assert.ok(!output.includes(pw), 'the password must never appear in client logs');
      assert.ok(!/redis:\/\/[^\s]*@/.test(output), 'no connection string with user info may be logged');
      assert.ok(fake.received().includes(pw), 'the client must still send the password to Redis (AUTH)');
    } finally {
      await fake.close();
    }
  });

  it('failed connection: warnings and fallback notice never contain the password', async () => {
    const pw = syntheticPassword();
    const port = await closedPort();
    const output = await runClient(`redis://:${pw}@127.0.0.1:${port}`, (out) => out.includes('in-memory fallback'));
    assert.ok(output.includes('[Redis] Connection warning:'), 'a connection warning must be logged');
    assert.ok(output.includes('[Redis] Connection failed, using in-memory fallback store'), 'the fallback notice must be logged');
    assert.ok(!output.includes(pw), 'the password must never appear in client logs');
    assert.ok(!/redis:\/\/[^\s]*@/.test(output), 'no connection string with user info may be logged');
  });
});
