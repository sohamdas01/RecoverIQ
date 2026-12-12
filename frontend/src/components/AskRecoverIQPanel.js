'use client';

import React, { useCallback, useEffect, useState, useRef } from 'react';
import Link from 'next/link';
import { askRecoverIQ, clearAskHistory, fetchAskHistory } from '@/lib/api';
import { formatMoney, humanize, isAwaitingReview, reasonLabel, shortId } from '@/lib/format';
import { suggestedQuestions, summaryCounts } from '@/lib/ask-suggestions';

const STAGE_NAMES = {
  '1_payment_failure': 'Failed payment',
  '2_ml_prediction': 'ML score',
  '3_agent1_analysis': 'Analyst agent',
  '4_rag_playbook': 'Playbook',
  '5_agent2_plan': 'Executor agent',
  '6_policy': 'Policy engine',
  '7_human_review': 'Human review',
  '8_execution': 'Execution',
  '9_outcome': 'Outcome',
  aggregate_metrics: 'Summary of all cases',
  sql_analytics: 'Payment records (SQL)',
};

function stageName(stage) {
  if (!stage) return 'Audit step';
  if (STAGE_NAMES[stage]) return STAGE_NAMES[stage];
  // Answer engines already send readable titles ("Policy Guardrail"); keep
  // them, only spelling out the HITL acronym. Machine ids get humanized.
  if (/\s/.test(stage)) return String(stage).replace(/\bHITL\b/g, 'human review');
  return humanize(String(stage).replace(/^\d+_/, ''));
}

// Answers use **bold** for rule ids and actions; render that, not the asterisks.
function RichText({ text }) {
  return String(text)
    .split(/(\*\*[^*]+\*\*)/g)
    .map((part, i) =>
      part.startsWith('**') && part.endsWith('**') ? (
        <strong key={i} className="font-semibold text-paper">{part.slice(2, -2)}</strong>
      ) : (
        <React.Fragment key={i}>{part}</React.Fragment>
      )
    );
}

// Where an answer came from, shown under the RecoverIQ label.
function sourceNote(msg) {
  if (msg.isError) return null;
  const parts = [];
  if (msg.route === 'analytics') parts.push('from your payment records');
  else if (msg.route === 'unsupported') parts.push('outside what I can answer');
  else if (msg.isGrounded) parts.push('grounded in the audit trail');
  if (msg.period) parts.push(msg.period);
  if (msg.usedHistory) parts.push('follow-up');
  return parts.length ? parts.join(' · ') : null;
}

// Saved history rows -> the shape the conversation list renders.
function fromHistory(row, i) {
  return row.role === 'user'
    ? { id: `h${i}`, sender: 'user', text: row.text, caseId: row.caseId }
    : {
        id: `h${i}`,
        sender: 'bot',
        answer: row.text,
        evidence: row.evidence || [],
        isGrounded: row.isGrounded !== false,
        route: row.route,
        caseId: row.caseId,
      };
}

function caseOption(c) {
  const id = c.decision?.id || c.id;
  const txn = c.transaction || {};
  return (
    <option key={id} value={id}>
      {shortId(id)} · {reasonLabel(txn.failureReason || c.failureReason)}
      {txn.amount ? ` · ${formatMoney(txn.amount, txn.currency)}` : ''}
      {c.customer?.name ? ` · ${c.customer.name}` : ''}
    </option>
  );
}

// `summary` (GET /api/dashboard/summary, optional) lets the no-case suggestions skip blocked / held
// questions when there are no such cases.
export default function AskRecoverIQPanel({ cases = [], activeCaseId = null, summary = null }) {
  const [selectedCaseId, setSelectedCaseId] = useState(activeCaseId || '');
  const [inputQuestion, setInputQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [messages, setMessages] = useState([]);
  const nextMessageId = useRef(0);
  const scrollRef = useRef(null);
  // 'loading' | 'ready' | 'error': the saved conversation, restored on every page load.
  const [historyState, setHistoryState] = useState('loading');
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState(null);

  const loadHistory = useCallback(async () => {
    setHistoryState('loading');
    try {
      const res = await fetchAskHistory();
      setMessages((res.data || []).map(fromHistory));
      setHistoryState('ready');
    } catch (err) {
      console.error('Error loading Ask RecoverIQ history:', err);
      setHistoryState('error');
    }
  }, []);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  // Keep the newest message in view.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, loading]);

  const startNewConversation = async () => {
    setClearing(true);
    setClearError(null);
    try {
      await clearAskHistory();
      setMessages([]);
    } catch (err) {
      setClearError(err.message || 'Could not start a new conversation.');
    } finally {
      setClearing(false);
    }
  };

  // Suggestions follow the selected case's real outcome (a recovered case gets recovery questions).
  const selectedCase = selectedCaseId ? cases.find((c) => (c.decision?.id || c.id) === selectedCaseId) || null : null;
  const suggestions = suggestedQuestions(selectedCase, Boolean(selectedCaseId), summaryCounts(summary));
  const awaiting = cases.filter((c) => isAwaitingReview(c.decision, c.transaction));
  const others = cases.filter((c) => !isAwaitingReview(c.decision, c.transaction));

  const handleAsk = async (queryText = inputQuestion) => {
    const q = (queryText || '').trim();
    if (!q) return;

    setLoading(true);
    setMessages((prev) => [
      ...prev,
      { id: nextMessageId.current++, sender: 'user', text: q, caseId: selectedCaseId || null },
    ]);
    setInputQuestion('');

    try {
      const response = await askRecoverIQ({ question: q, caseId: selectedCaseId || undefined });
      const data = response.data || response;
      setMessages((prev) => [
        ...prev,
        {
          id: nextMessageId.current++,
          sender: 'bot',
          answer: data.answer || 'No answer generated.',
          evidence: data.evidence || [],
          isGrounded: data.isGrounded !== false,
          route: data.route,
          period: data.period,
          usedHistory: data.usedHistory,
          caseId: data.caseId,
        },
      ]);
    } catch (err) {
      console.error('Error querying Ask RecoverIQ:', err);
      setMessages((prev) => [
        ...prev,
        {
          id: nextMessageId.current++,
          sender: 'bot',
          isError: true,
          answer: `Query error: ${err.message || 'Unable to retrieve answer.'}`,
          evidence: [],
        },
      ]);
    } finally {
      setLoading(false);
    }
  };

  return (
    <section className="overflow-hidden rounded-2xl border border-line bg-ink-raised">
      <div className="grid lg:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]">
        {/* Intro and scope */}
        <div className="border-b border-line p-6 lg:border-b-0 lg:border-r">
          <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-signal">Ask RecoverIQ</p>
          <h2 className="mt-3 font-display text-3xl leading-tight tracking-tight text-paper">Ask why, get the receipts.</h2>
          <p className="mt-3 text-sm leading-relaxed text-muted">
            Numbers come straight from your payment records. Explanations come from the recorded decision trail: model reason codes, retrieved playbooks and policy rules. Every answer cites its evidence, and follow-up questions remember the conversation.
          </p>

          <label className="mt-6 block">
            <span className="text-xs text-muted">Scope</span>
            <select
              value={selectedCaseId}
              onChange={(e) => setSelectedCaseId(e.target.value)}
              className="mt-2 w-full truncate rounded-lg border border-line bg-ink px-3 py-2 text-sm text-paper focus-visible:border-signal focus-visible:outline-none"
            >
              <option value="">All recovery activity</option>
              {awaiting.length > 0 && <optgroup label="Needs your review">{awaiting.map(caseOption)}</optgroup>}
              {others.length > 0 && <optgroup label="Latest cases">{others.map(caseOption)}</optgroup>}
            </select>
          </label>
        </div>

        {/* Conversation */}
        <div className="flex min-h-[22rem] flex-col">
          {(messages.length > 0 || clearError) && (
            <div className="flex items-center justify-between gap-3 border-b border-line px-6 py-2.5">
              <span className="text-xs text-muted">{clearError ? <span className="text-stop">{clearError}</span> : 'Conversation saved to your account'}</span>
              <button
                type="button"
                onClick={startNewConversation}
                disabled={clearing || loading}
                className="shrink-0 rounded-full border border-line px-3 py-1 text-xs text-paper/85 transition-colors hover:border-paper/60 disabled:opacity-50"
              >
                {clearing ? 'Clearing…' : 'New conversation'}
              </button>
            </div>
          )}
          <div ref={scrollRef} className="flex-1 space-y-4 overflow-y-auto p-6 lg:max-h-[30rem]">
            {historyState === 'loading' && messages.length === 0 ? (
              <p className="flex items-center gap-2.5 text-xs text-muted" role="status">
                <span className="size-3.5 animate-spin rounded-full border-2 border-line border-t-signal" aria-hidden="true" />
                Loading your conversation…
              </p>
            ) : historyState === 'error' && messages.length === 0 ? (
              <div className="rounded-lg bg-stop/10 px-3.5 py-2.5 text-xs text-stop" role="alert">
                Couldn&apos;t load your earlier messages. You can still ask a new question.{' '}
                <button type="button" onClick={loadHistory} className="underline hover:text-paper">
                  Try again
                </button>
              </div>
            ) : messages.length === 0 ? (
              <div>
                <p className="text-sm text-paper">
                  Ask anything about {selectedCaseId ? `case ${shortId(selectedCaseId)}` : 'your latest cases'}, or tap a suggestion below.
                </p>
                {!selectedCaseId && (
                  <p className="mt-1 text-xs text-muted">Pick a case under Scope to ask about a specific decision.</p>
                )}
              </div>
            ) : (
              messages.map((msg) =>
                msg.sender === 'user' ? (
                  <div key={msg.id} className="flex justify-end">
                    <div className="max-w-[85%] rounded-2xl rounded-br-md bg-paper/[0.08] px-4 py-2.5 text-sm text-paper">
                      {msg.text}
                      {msg.caseId && <span className="mt-1 block font-mono text-[11px] text-muted">case {shortId(msg.caseId)}</span>}
                    </div>
                  </div>
                ) : (
                  <div key={msg.id} className="max-w-[95%]">
                    <p className={`flex items-center gap-2 text-xs ${msg.isError ? 'text-stop' : 'text-signal'}`}>
                      <span aria-hidden="true" className={`size-1.5 rounded-full ${msg.isError ? 'bg-stop' : 'bg-signal'}`} />
                      RecoverIQ
                      {sourceNote(msg) && <span className="text-muted">· {sourceNote(msg)}</span>}
                    </p>
                    <div className="mt-2 space-y-2 text-sm leading-relaxed text-paper">
                      {msg.answer.split('\n\n').map((paragraph, pIdx) => (
                        <p key={pIdx} className="whitespace-pre-line">
                          <RichText text={paragraph} />
                        </p>
                      ))}
                    </div>

                    {msg.evidence?.length > 0 && (
                      <div className="mt-4">
                        <p className="text-[11px] uppercase tracking-[0.12em] text-muted">Evidence · {msg.evidence.length}</p>
                        <ul className="mt-2 grid gap-2 sm:grid-cols-2">
                          {msg.evidence.map((ev, evIdx) => (
                            <li key={evIdx} className="rounded-lg border border-line bg-ink px-3 py-2.5 text-xs">
                              <p className="font-medium text-paper">{stageName(ev.stage)}</p>
                              {(ev.ruleId || ev.playbookId) && (
                                <p className="mt-0.5 break-all font-mono text-[10px] text-hold">{ev.ruleId || ev.playbookId}</p>
                              )}
                              <p className="mt-1 line-clamp-2 text-muted">{ev.detail || 'Recorded lineage event.'}</p>
                              {ev.caseId && (
                                <Link href={`/dashboard/cases/${ev.caseId}`} className="mt-1.5 inline-block font-mono text-[11px] text-signal hover:text-paper">
                                  case {shortId(ev.caseId)} →
                                </Link>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )
              )
            )}

            {loading && (
              <p className="flex items-center gap-2.5 text-xs text-muted" role="status">
                <span className="size-3.5 animate-spin rounded-full border-2 border-line border-t-signal" aria-hidden="true" />
                Reading the decision trail…
              </p>
            )}
          </div>

          <div className="flex gap-2 overflow-x-auto border-t border-line px-3 pt-3 sm:px-4" aria-label="Suggested questions">
            {suggestions.map((text) => (
              <button
                key={text}
                type="button"
                onClick={() => handleAsk(text)}
                disabled={loading}
                className="shrink-0 rounded-full border border-line px-3 py-1.5 text-xs text-paper/85 transition-colors hover:border-signal hover:text-paper disabled:opacity-50"
              >
                {text}
              </button>
            ))}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleAsk();
            }}
            className="flex items-center gap-2 p-3 sm:p-4"
          >
            <label className="sr-only" htmlFor="ask-recoveriq-input">Your question</label>
            <input
              id="ask-recoveriq-input"
              type="text"
              value={inputQuestion}
              onChange={(e) => setInputQuestion(e.target.value)}
              disabled={loading}
              placeholder={selectedCaseId ? `Ask about case ${shortId(selectedCaseId)}…` : 'Ask about any decision, rule or metric…'}
              className="min-w-0 flex-1 rounded-full border border-line bg-ink px-4 py-2.5 text-sm text-paper placeholder:text-muted/70 focus-visible:border-signal focus-visible:outline-none disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={loading || !inputQuestion.trim()}
              className="rounded-full bg-signal px-5 py-2.5 text-sm font-semibold text-ink transition-colors hover:bg-paper disabled:bg-line disabled:text-muted"
            >
              Ask
            </button>
          </form>
        </div>
      </div>
    </section>
  );
}
