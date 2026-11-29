"""
Tests for Ask RecoverIQ Grounded Engine & Internal API
Phase 7 - Step 6: Ask RecoverIQ
"""

import pytest
from fastapi.testclient import TestClient
from main import app, GENAI_INTERNAL_TOKEN
from agents.ask_engine import AskRecoverIQEngine
from agents.schemas import AskRecoverIQInput


client = TestClient(app)
AUTH_HEADERS = {"x-internal-service-token": GENAI_INTERNAL_TOKEN}


def test_ask_engine_grounded_block_question():
    engine = AskRecoverIQEngine()
    payload = AskRecoverIQInput(
        question="Why was this case blocked?",
        caseId="case-101",
        evidence=[
            {
                "caseId": "case-101",
                "stage": "6_policy",
                "ruleId": "RULE_VELOCITY_LIMIT",
                "policyDecision": "BLOCK",
                "detail": "Velocity limit exceeded: 4 attempts in 10 minutes",
                "timestamp": "2026-09-13T10:00:00Z"
            }
        ]
    )
    result = engine.answer(payload)
    assert result.isGrounded is True
    assert "RULE_VELOCITY_LIMIT" in result.answer
    assert "Velocity limit exceeded" in result.answer
    assert len(result.evidence) == 1
    assert result.evidence[0].ruleId == "RULE_VELOCITY_LIMIT"


def test_ask_engine_grounded_approval_question():
    engine = AskRecoverIQEngine()
    payload = AskRecoverIQInput(
        question="Why did this case require approval?",
        caseId="case-102",
        evidence=[
            {
                "caseId": "case-102",
                "stage": "6_policy",
                "ruleId": "RULE_HIGH_VALUE_THRESHOLD",
                "policyDecision": "REQUIRE_APPROVAL",
                "detail": "Amount $750.00 exceeds auto-recovery limit of $500.00",
                "timestamp": "2026-09-13T10:05:00Z"
            }
        ]
    )
    result = engine.answer(payload)
    assert result.isGrounded is True
    assert "RULE_HIGH_VALUE_THRESHOLD" in result.answer
    assert "Human-in-the-Loop" in result.answer or "approval" in result.answer.lower()
    assert len(result.evidence) == 1


def test_ask_engine_grounded_agent1_question():
    engine = AskRecoverIQEngine()
    payload = AskRecoverIQInput(
        question="What did Agent 1 recommend?",
        caseId="case-103",
        evidence=[
            {
                "caseId": "case-103",
                "stage": "3_agent1_analysis",
                "action": "smart_retry",
                "detail": "Confidence 0.88 with 30-minute delay due to temporary bank outage",
                "timestamp": "2026-09-13T10:10:00Z"
            }
        ]
    )
    result = engine.answer(payload)
    assert result.isGrounded is True
    assert "smart_retry" in result.answer
    assert len(result.evidence) == 1


def test_ask_engine_grounded_playbook_question():
    engine = AskRecoverIQEngine()
    payload = AskRecoverIQInput(
        question="Which playbook was retrieved?",
        caseId="case-104",
        evidence=[
            {
                "caseId": "case-104",
                "stage": "4_rag_playbook",
                "playbookId": "PB-INSUFFICIENT-FUNDS-01",
                "detail": "Delay retry by 4 hours; offer payment switch link",
                "timestamp": "2026-09-13T10:15:00Z"
            }
        ]
    )
    result = engine.answer(payload)
    assert result.isGrounded is True
    assert "PB-INSUFFICIENT-FUNDS-01" in result.answer
    assert len(result.evidence) == 1
    assert result.evidence[0].playbookId == "PB-INSUFFICIENT-FUNDS-01"


def test_ask_engine_grounded_agent2_question():
    engine = AskRecoverIQEngine()
    payload = AskRecoverIQInput(
        question="What action did Agent 2 propose?",
        caseId="case-105",
        evidence=[
            {
                "caseId": "case-105",
                "stage": "5_agent2_plan",
                "action": "smart_retry",
                "detail": "delaySeconds: 1800, maxAttempts: 2, routingStrategy: fallback_gateway",
                "timestamp": "2026-09-13T10:20:00Z"
            }
        ]
    )
    result = engine.answer(payload)
    assert result.isGrounded is True
    assert "smart_retry" in result.answer
    assert "delaySeconds" in result.answer or "1800" in result.answer


def test_ask_engine_empty_evidence_fallback():
    engine = AskRecoverIQEngine()
    payload = AskRecoverIQInput(
        question="Why was this case blocked?",
        caseId="case-999",
        evidence=[]
    )
    result = engine.answer(payload)
    assert result.isGrounded is False
    assert "not available" in result.answer.lower()
    assert len(result.evidence) == 0


def test_ask_recoveriq_internal_endpoint_auth():
    # Unauthorized request without token
    res_no_auth = client.post("/internal/ask", json={"question": "Why blocked?"})
    assert res_no_auth.status_code == 401

    # Authorized request
    res_auth = client.post(
        "/internal/ask",
        headers=AUTH_HEADERS,
        json={
            "question": "Why was this case blocked?",
            "caseId": "case-101",
            "evidence": [
                {
                    "caseId": "case-101",
                    "stage": "6_policy",
                    "ruleId": "RULE_VELOCITY_LIMIT",
                    "policyDecision": "BLOCK",
                    "detail": "Velocity limit exceeded: 4 attempts in 10 minutes",
                    "timestamp": "2026-09-13T10:00:00Z"
                }
            ]
        }
    )
    assert res_auth.status_code == 200
    data = res_auth.json()
    assert data["isGrounded"] is True
    assert "RULE_VELOCITY_LIMIT" in data["answer"]
    assert len(data["evidence"]) == 1


# ---------------------------------------------------------------------------
# Global analytics accuracy: case-specific answers name the actual case; aggregate summaries never
# stand in for a case; revenue is answered only from the complete-dataset summary.
# ---------------------------------------------------------------------------

def _policy(decision, rule, case_id="0f1e2d3c-aaaa-bbbb-cccc-000000000001", subject=None, stage="6_policy"):
    ev = {"caseId": case_id, "stage": stage, "ruleId": rule, "policyDecision": decision,
          "detail": f"Policy Engine decision for case {case_id[:8]}: {decision}. Rule: {rule}.",
          "timestamp": "2026-11-24T10:00:00Z"}
    if subject:
        ev["subject"] = subject
    return ev


def test_latest_blocked_case_is_named_with_its_rule():
    subject = "The latest blocked case, ₹4,000 from Asha Rao (case 0f1e2d3c)"
    payload = AskRecoverIQInput(
        question="Why was the latest case blocked?",
        caseId="0f1e2d3c-aaaa-bbbb-cccc-000000000001",
        evidence=[
            {"stage": "case_lookup", "caseId": "0f1e2d3c-aaaa-bbbb-cccc-000000000001", "subject": "₹4,000 from Asha Rao (case 0f1e2d3c)",
             "detail": "No case was selected, so this answer uses the newest blocked case."},
            _policy("BLOCK", "RULE_FRAUD_RISK", subject=subject),
        ],
    )
    result = AskRecoverIQEngine().answer(payload)
    assert result.isGrounded is True
    assert result.answer.startswith(subject)
    assert "RULE_FRAUD_RISK" in result.answer
    assert result.evidence[0].caseId == "0f1e2d3c-aaaa-bbbb-cccc-000000000001"


def test_execution_gate_block_counts_as_blocked():
    payload = AskRecoverIQInput(
        question="Why was this case blocked?",
        caseId="9a8b7c6d-0000-0000-0000-000000000002",
        evidence=[
            _policy("ALLOW", "RULE_POLICY_CLEAR", case_id="9a8b7c6d-0000-0000-0000-000000000002"),
            _policy("BLOCK", "RULE_RETRY_COOLDOWN", case_id="9a8b7c6d-0000-0000-0000-000000000002", stage="6b_execution_gate"),
        ],
    )
    result = AskRecoverIQEngine().answer(payload)
    assert "RULE_RETRY_COOLDOWN" in result.answer
    assert "Case 9a8b7c6d" in result.answer


def test_case_that_was_not_blocked_is_not_described_as_blocked():
    payload = AskRecoverIQInput(
        question="Why was this case blocked?",
        caseId="11112222-0000-0000-0000-000000000003",
        evidence=[_policy("ALLOW", "RULE_POLICY_CLEAR", case_id="11112222-0000-0000-0000-000000000003")],
    )
    result = AskRecoverIQEngine().answer(payload)
    assert "was not blocked" in result.answer
    assert "ALLOW" in result.answer
    assert "was blocked under" not in result.answer


def test_aggregate_line_mentioning_blocked_never_explains_a_block():
    payload = AskRecoverIQInput(
        question="Why was it blocked?",
        evidence=[{"stage": "aggregate_metrics", "detail": "Across all 2436 cases: 235 cases blocked or failed.",
                   "timestamp": "2026-11-24T10:00:00Z"}],
    )
    result = AskRecoverIQEngine().answer(payload)
    assert "was blocked under" not in result.answer


def test_global_revenue_comes_only_from_complete_summary():
    summary = ("Across all 2436 cases on 2361 unique payments (complete dataset, generated 2026-11-24T10:00:00Z): "
               "₹93,32,961 recovered from 948 payments.")
    payload = AskRecoverIQInput(
        question="How much revenue was recovered?",
        evidence=[
            {"caseId": "abc", "stage": "recovery_completed", "detail": "Case abc: Payment successfully recovered and settled."},
            {"stage": "aggregate_metrics", "detail": summary, "timestamp": "2026-11-24T10:00:00Z"},
        ],
    )
    result = AskRecoverIQEngine().answer(payload)
    assert result.answer == summary
    assert result.evidence[0].timestamp == "2026-11-24T10:00:00Z"


def test_global_revenue_without_summary_is_not_estimated():
    payload = AskRecoverIQInput(
        question="How much revenue was recovered?",
        evidence=[{"caseId": "abc", "stage": "recovery_completed", "detail": "Case abc: Payment of ₹5,998 recovered and settled."}],
    )
    result = AskRecoverIQEngine().answer(payload)
    assert result.isGrounded is False
    assert "5,998" not in result.answer
    assert "not available" in result.answer


# ---------------------------------------------------------------------------
# Blocked duplicate on an already-recovered payment (incident 88de2f62 / bb8b9991): primary and
# secondary rules are explained separately, and the payment history comes only from the evidence.
# ---------------------------------------------------------------------------

_DUP_CASE = "88de2f62-2d49-49d6-90d6-e55b97d53ebb"


def _dup_policy():
    ev = _policy("BLOCK", "RULE_TERMINAL_STATE_RECOVERED", case_id=_DUP_CASE, subject="₹4,999 from Priya Sharma (case 88de2f62)")
    ev["primaryRule"] = {"ruleId": "RULE_TERMINAL_STATE_RECOVERED", "reason": "Transaction is already successfully recovered. No action permitted."}
    ev["secondaryRules"] = [{"ruleId": "RULE_MAX_RETRIES_EXCEEDED", "reason": "Transaction has already had 3 failed attempts (Max auto: 3). Merchant approval required."}]
    return ev


def test_blocked_duplicate_explains_primary_and_secondary_rules_separately():
    history = {"caseId": _DUP_CASE, "stage": "payment_history", "timestamp": "2026-11-09T18:33:26Z",
               "detail": "It was recovered at 2026-11-09 18:33:26 UTC by case 75eb7e8f via attempt_recovery (payment captured)."}
    result = AskRecoverIQEngine().answer(AskRecoverIQInput(question="Why was this case blocked?", caseId=_DUP_CASE,
                                                           evidence=[_dup_policy(), history]))
    answer = result.answer
    assert "primary rule **RULE_TERMINAL_STATE_RECOVERED**: Transaction is already successfully recovered" in answer
    assert "Secondary rule, also triggered and recorded separately: **RULE_MAX_RETRIES_EXCEEDED**: Transaction has already had 3 failed attempts" in answer
    # Never merged into one sentence: each rule carries only its own reason.
    primary_line = answer.split("\n\n")[0]
    assert "RULE_MAX_RETRIES_EXCEEDED" not in primary_line and "3 failed attempts" not in primary_line
    assert "case 75eb7e8f" in answer
    assert [c.stage for c in result.evidence] == ["Policy Guardrail", "Payment History"]


def test_blocked_answer_without_history_evidence_invents_no_recovery():
    result = AskRecoverIQEngine().answer(AskRecoverIQInput(question="Why was this case blocked?", caseId=_DUP_CASE,
                                                           evidence=[_dup_policy()]))
    assert "recovered at" not in result.answer
    assert "75eb7e8f" not in result.answer
    assert len(result.evidence) == 1


def test_payment_history_of_another_case_is_not_used():
    other = {"caseId": "ffffeeee-0000-0000-0000-000000000009", "stage": "payment_history",
             "detail": "It was recovered by case aaaabbbb.", "timestamp": "2026-11-09T18:33:26Z"}
    result = AskRecoverIQEngine().answer(AskRecoverIQInput(question="Why was this case blocked?", caseId=_DUP_CASE,
                                                           evidence=[_dup_policy(), other]))
    assert "aaaabbbb" not in result.answer
