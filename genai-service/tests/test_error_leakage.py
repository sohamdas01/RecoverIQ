"""
RecoverIQ GenAI Service - Error information is not leaked to API clients.

Unexpected failures return the existing 500 response with a generic `detail` and a reference id;
the exception text and stack trace go to the server log only. Agent input-validation fallbacks do not
echo the validation error in the rationale they return.

Isolated: no OpenAI key and an unresolvable Qdrant host are forced before the app is imported, and
every failing endpoint is driven by a monkeypatched stub, so no model provider or database is called.
"""

import os
import sys
import re
import logging

# Must run before `main` is imported (it loads .env, which never overrides variables already set).
os.environ["OPENAI_API_KEY"] = "sk-placeholder-test"
os.environ["QDRANT_URL"] = "http://qdrant.invalid:6333"

import asyncio
import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import main  # noqa: E402

AUTH_HEADERS = {"x-internal-service-token": main.get_genai_internal_token()}

# What a real failure could carry: an internal path, a credential, a provider error and SQL.
SECRET_MESSAGE = (
    "Error code: 401 - {'error': {'message': 'Incorrect API key provided: sk-proj-LEAKED123', 'type': 'invalid_request_error'}} "
    "at C:\\AI-ML_Projects\\RecoverIQ\\genai-service\\agents\\internal.py; "
    "postgresql://user:hunter2@db.internal:5432/recoveriq"
)
LEAK_MARKERS = ["sk-proj-LEAKED123", "hunter2", "postgresql://", "internal.py", "AI-ML_Projects", "Traceback", "invalid_request_error", "RuntimeError"]

TRANSACTION = {
    "id": "txn_leak_01",
    "amount": 1500.0,
    "currency": "INR",
    "paymentMethod": "card",
    "failureReason": "card_expired",
    "attemptCount": 1,
}
AGENT1 = {
    "recommendation": "send_recovery_message",
    "confidence": 0.95,
    "reasonCodes": ["CARD_EXPIRED_UPDATE_REQUIRED"],
    "rationale": "Card expired.",
    "suggestedParameters": {"channel": "email"},
}

ENDPOINTS = [
    # (path, payload, attribute to break, its method, async?, expected detail prefix)
    ("/internal/ask", {"question": "Why was this case blocked?", "caseId": "case_1", "evidence": []},
     "ask_engine", "answer", False, "Ask RecoverIQ processing error: "),
    ("/internal/recovery/analyze", {"transaction": TRANSACTION},
     "recovery_analyst", "analyze", True, "Agent 1 analysis error: "),
    ("/internal/recovery/plan", {"transaction": TRANSACTION, "agent1Recommendation": AGENT1},
     "recovery_executor", "plan", True, "Agent 2 planning error: "),
    ("/analyze", {"transactionId": "txn_leak_01", "amount": 1500, "failureReason": "card_expired"},
     "recovery_analyst", "analyze", True, "Recovery analysis error: "),
]


@pytest.fixture(scope="module")
def client():
    with TestClient(main.app) as test_client:
        yield test_client


def _raiser(is_async):
    if is_async:
        async def fail(*args, **kwargs):
            raise RuntimeError(SECRET_MESSAGE)
        return fail

    def fail_sync(*args, **kwargs):
        raise RuntimeError(SECRET_MESSAGE)
    return fail_sync


@pytest.mark.parametrize("path,payload,target,method,is_async,prefix", ENDPOINTS, ids=[e[0] for e in ENDPOINTS])
def test_unexpected_failure_returns_generic_500_and_logs_details(client, monkeypatch, caplog, path, payload, target, method, is_async, prefix):
    monkeypatch.setattr(getattr(main, target), method, _raiser(is_async))
    caplog.set_level(logging.ERROR, logger="recoveriq.genai")

    res = client.post(path, json=payload, headers=AUTH_HEADERS)

    # Same status and response structure as before: {"detail": "<operation> error: ..."}
    assert res.status_code == 500
    body = res.json()
    assert list(body.keys()) == ["detail"]
    detail = body["detail"]
    assert isinstance(detail, str) and detail.startswith(prefix), detail
    for marker in LEAK_MARKERS:
        assert marker not in res.text, f"{marker!r} leaked to the client: {res.text}"
    match = re.search(r"reference ([0-9a-f]{12})", detail)
    assert match, detail

    # The details are in the server log, under the same reference.
    records = [r for r in caplog.records if r.name == "recoveriq.genai" and match.group(1) in r.getMessage()]
    assert len(records) == 1
    assert records[0].exc_info is not None
    assert SECRET_MESSAGE in str(records[0].exc_info[1])


def test_each_failure_gets_its_own_reference(client, monkeypatch):
    monkeypatch.setattr(main.ask_engine, "answer", _raiser(False))
    payload = {"question": "Why?", "caseId": None, "evidence": []}
    first = client.post("/internal/ask", json=payload, headers=AUTH_HEADERS).json()["detail"]
    second = client.post("/internal/ask", json=payload, headers=AUTH_HEADERS).json()["detail"]
    assert first != second


def test_successful_ask_response_is_unchanged(client):
    payload = {
        "question": "Why was this case blocked?",
        "caseId": "case_1",
        "evidence": [{"caseId": "case_1", "stage": "6_policy", "ruleId": "RULE_FRAUD", "policyDecision": "BLOCK",
                      "detail": "Blocked by the fraud rule.", "timestamp": "2026-01-01T00:00:00Z"}],
    }
    res = client.post("/internal/ask", json=payload, headers=AUTH_HEADERS)
    assert res.status_code == 200
    assert res.json()["answer"]


def test_auth_and_validation_errors_are_unchanged(client):
    assert client.post("/internal/ask", json={"question": "x", "evidence": []}).status_code == 401
    bad = client.post("/internal/ask", json={"question": "x", "evidence": []}, headers={"x-internal-service-token": "wrong"})
    assert bad.status_code == 403
    assert client.post("/internal/ask", json={"evidence": []}, headers=AUTH_HEADERS).status_code == 422


@pytest.mark.parametrize("agent_name,method,payload,reason_code,rationale", [
    ("recovery_analyst", "analyze", {"transaction": {"id": "t", "amount": "SECRET-INPUT-VALUE"}},
     "INVALID_INPUT_SCHEMA", "Invalid recovery analyst input schema; the case needs human review."),
    ("recovery_executor", "plan", {"transaction": {"id": "t", "amount": "SECRET-INPUT-VALUE"}},
     "INVALID_EXECUTOR_INPUT_SCHEMA", "Invalid action planner input schema; the case needs human review."),
])
def test_agent_validation_fallback_does_not_echo_the_error(caplog, agent_name, method, payload, reason_code, rationale):
    caplog.set_level(logging.WARNING)
    agent = getattr(main, agent_name)
    out = asyncio.run(getattr(agent, method)(payload))

    # Same fallback as before: escalate for human review, flagged as a fallback.
    assert out["reasonCodes"] == [reason_code]
    assert out["metadata"]["isFallback"] is True
    assert out["rationale"] == rationale
    for leaked in ["SECRET-INPUT-VALUE", "validation error", "pydantic", "errors.pydantic.dev"]:
        assert leaked not in str(out), f"{leaked!r} returned to the caller"
    # The validation details are logged server-side.
    assert any(r.exc_info and "SECRET-INPUT-VALUE" in str(r.exc_info[1]) for r in caplog.records)
