/**
 * Persistent Ask RecoverIQ conversation memory, stored in the existing chat_history table.
 *
 * Isolation: chat_history has no merchant or user columns, so the session key is built here, on the
 * server, from the authenticated merchant and user ids:  ask:<merchantId>:<userId>:<conversationId>.
 * The client only ever names a conversation id (validated to a short slug), never a session key,
 * so one user cannot read or write another user's or another merchant's history.
 *
 * Each row's `content` is a small JSON document ({ v: 1, text, ... }) so the UI can restore the
 * evidence and the router can see what a previous turn was about. Rows that are not JSON (written
 * by anything else) are read back as plain text.
 */
import {
  addChatMessage,
  getChatHistoryBySession,
  deleteChatHistoryBySession,
} from '../../db/queries/chat-history.queries.js';

export const DEFAULT_CONVERSATION_ID = 'default';
const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_STORED_EVIDENCE = 8;
const MAX_STORED_TEXT = 8000;

export class InvalidConversationError extends Error {
  constructor() {
    super('conversationId must be 1-64 letters, digits, "-" or "_"');
    this.statusCode = 400;
    this.code = 'INVALID_CONVERSATION_ID';
  }
}

export function normalizeConversationId(conversationId) {
  if (conversationId === undefined || conversationId === null || conversationId === '') return DEFAULT_CONVERSATION_ID;
  const id = String(conversationId);
  if (!CONVERSATION_ID_PATTERN.test(id)) throw new InvalidConversationError();
  return id;
}

export function sessionKey({ merchantId, userId, conversationId }) {
  if (!merchantId || !userId) {
    const err = new Error('Chat memory requires an authenticated merchant user');
    err.statusCode = 403;
    err.code = 'CHAT_SCOPE_REQUIRED';
    throw err;
  }
  return `ask:${merchantId}:${userId}:${normalizeConversationId(conversationId)}`;
}

function parseRow(row) {
  let doc;
  try {
    doc = JSON.parse(row.content);
    if (!doc || typeof doc !== 'object' || typeof doc.text !== 'string') doc = null;
  } catch {
    doc = null;
  }
  doc = doc || { text: String(row.content || '') };
  return {
    id: row.id,
    role: row.role,
    text: doc.text,
    caseId: doc.caseId || null,
    route: doc.route || null,
    metric: doc.metric || null,
    period: doc.period || null,
    evidence: Array.isArray(doc.evidence) ? doc.evidence : [],
    isGrounded: doc.isGrounded !== undefined ? Boolean(doc.isGrounded) : null,
    createdAt: row.createdAt,
  };
}

// Periods are stored as plain JSON; the router needs Date objects back.
function revivePeriod(period) {
  if (!period || !period.since) return null;
  return { since: new Date(period.since), until: period.until ? new Date(period.until) : null, label: period.label };
}

export async function loadHistory(scope, limit = 50) {
  const rows = await getChatHistoryBySession(sessionKey(scope), Math.min(Math.max(limit, 1), 200));
  return rows.map(parseRow).map((m) => ({ ...m, period: revivePeriod(m.period) }));
}

export async function saveUserTurn(scope, { text, caseId }) {
  return addChatMessage({
    sessionId: sessionKey(scope),
    role: 'user',
    content: JSON.stringify({ v: 1, text: String(text).slice(0, MAX_STORED_TEXT), caseId: caseId || null }),
  });
}

export async function saveAssistantTurn(scope, { text, caseId, route, metric, period, evidence, isGrounded }) {
  return addChatMessage({
    sessionId: sessionKey(scope),
    role: 'assistant',
    content: JSON.stringify({
      v: 1,
      text: String(text).slice(0, MAX_STORED_TEXT),
      caseId: caseId || null,
      route: route || null,
      metric: metric || null,
      period: period ? { since: period.since?.toISOString?.() || period.since, until: period.until?.toISOString?.() || period.until || null, label: period.label } : null,
      evidence: (evidence || []).slice(0, MAX_STORED_EVIDENCE),
      isGrounded: Boolean(isGrounded),
    }),
  });
}

export async function clearHistory(scope) {
  return deleteChatHistoryBySession(sessionKey(scope));
}
