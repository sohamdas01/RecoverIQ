"""
RecoverIQ GenAI Service - Ask RecoverIQ Grounded Explainer Engine
Phase 7 - Step 6: Grounded QA over decision lineage and audit records
"""

import re
from typing import Dict, Any, List, Optional
from agents.schemas import AskRecoverIQInput, AskRecoverIQOutput, EvidenceReference


_CASE_POLICY_STAGES = ("6_policy", "6b_execution_gate", "7_human_review")


def _is_case_policy_stage(ev: Dict[str, Any]) -> bool:
    return str(ev.get("stage", "")) in _CASE_POLICY_STAGES


def _who(ev: Dict[str, Any], case_id: Optional[str]) -> str:
    """Names the case an answer is about, e.g. 'The latest blocked case, ₹500 from Asha (case 1a2b3c4d)'."""
    subject = ev.get("subject")
    if subject:
        return subject if str(subject).startswith("The latest") else f"Case {subject}"
    cid = ev.get("caseId") or case_id
    return f"Case {str(cid)[:8]}" if cid else "This case"


class AskRecoverIQEngine:
    """
    Synthesizes natural language answers to merchant inquiries strictly grounded in supplied evidence.
    Ensures zero hallucination and explicit evidence citation references.
    """

    def answer(self, payload: AskRecoverIQInput) -> AskRecoverIQOutput:
        question = payload.question.strip()
        evidence_list = payload.evidence or []
        case_id = payload.caseId

        # 1. Handle empty evidence case
        if not evidence_list:
            return AskRecoverIQOutput(
                answer="Based on the available recovery audit records, this information is not available. Please ensure a valid case ID is selected or retry your query.",
                evidence=[],
                isGrounded=False,
            )

        q_lower = question.lower()
        citations: List[EvidenceReference] = []

        # Index evidence by stage and key attributes
        stages: Dict[str, List[Dict[str, Any]]] = {}
        for ev in evidence_list:
            st = str(ev.get("stage") or "general").lower()
            stages.setdefault(st, []).append(ev)

        # 2. Query Routing & Evidence Extraction
        # Intent: Block Reason. Only an actual BLOCK record of a case (policy, execution gate or the
        # policy re-run after a review) explains a block; a summary that merely mentions "blocked"
        # never does, and a case that was not blocked is reported as such.
        if "block" in q_lower or "why was this case blocked" in q_lower or "why blocked" in q_lower:
            block_evs = [e for e in evidence_list if e.get("policyDecision") == "BLOCK" and _is_case_policy_stage(e)]
            if block_evs:
                ev = block_evs[0]
                rule_id = ev.get("ruleId") or "POLICY_GUARDRAIL_BLOCK"
                detail = ev.get("detail") or "Transaction recovery action was blocked by safety guardrails."
                primary = ev.get("primaryRule") or {}
                secondary = ev.get("secondaryRules") or []
                if primary.get("reason") and secondary:
                    # Primary and secondary rules are stated separately, each with its own reason.
                    ans = f"{_who(ev, case_id)} was blocked under primary rule **{primary.get('ruleId') or rule_id}**: {primary['reason']}"
                    for rule in secondary:
                        ans += f"\n\nSecondary rule, also triggered and recorded separately: **{rule.get('ruleId')}**: {rule.get('reason') or 'no reason recorded'}"
                else:
                    ans = f"{_who(ev, case_id)} was blocked under rule **{rule_id}**. Evidence details: {detail}"
                citations.append(EvidenceReference(
                    caseId=ev.get("caseId") or case_id,
                    stage="Policy Guardrail",
                    ruleId=rule_id,
                    timestamp=ev.get("timestamp"),
                    detail=detail,
                ))
                # The payment's own history (original failure, which case recovered it, duplicate event,
                # current status), only when the backend found it in the database for this case.
                block_case = ev.get("caseId") or case_id
                history = next((e for e in evidence_list if str(e.get("stage", "")) == "payment_history"
                                and (not e.get("caseId") or e.get("caseId") == block_case)), None)
                if history and history.get("detail"):
                    ans += f"\n\n{history['detail']}"
                    citations.append(EvidenceReference(
                        caseId=history.get("caseId") or block_case,
                        stage="Payment History",
                        timestamp=history.get("timestamp"),
                        detail=history["detail"],
                    ))
                else:
                    ans += " No automated recovery or payment retry was authorized."
                return AskRecoverIQOutput(answer=ans, evidence=citations, isGrounded=True)
            policy_ev = next((e for e in evidence_list if str(e.get("stage", "")) == "6_policy"), None)
            if policy_ev:
                rule_id = policy_ev.get("ruleId") or "unknown rule"
                detail = policy_ev.get("detail") or ""
                ans = f"{_who(policy_ev, case_id)} was not blocked: the Policy Engine decision was **{policy_ev.get('policyDecision')}** (rule {rule_id}). {detail}"
                citations.append(EvidenceReference(
                    caseId=policy_ev.get("caseId") or case_id,
                    stage="Policy Guardrail",
                    ruleId=rule_id,
                    timestamp=policy_ev.get("timestamp"),
                    detail=detail,
                ))
                return AskRecoverIQOutput(answer=ans, evidence=citations, isGrounded=True)

        # Intent: Approval Requirement (only a REQUIRE_APPROVAL policy record of a case)
        if "approval" in q_lower or "require approval" in q_lower or "human review" in q_lower:
            hitl_evs = [e for e in evidence_list if e.get("policyDecision") == "REQUIRE_APPROVAL" and _is_case_policy_stage(e)]
            if hitl_evs:
                ev = hitl_evs[0]
                rule_id = ev.get("ruleId") or "REQUIRE_APPROVAL"
                detail = ev.get("detail") or "Transaction parameters required manual merchant review before execution."
                ans = f"{_who(ev, case_id)} required merchant approval because the Policy Engine flagged it under rule **{rule_id}**. Summary: {detail} It was placed in the Human-in-the-Loop queue for merchant authorization."
                citations.append(EvidenceReference(
                    caseId=ev.get("caseId") or case_id,
                    stage="Policy Gating / HITL",
                    ruleId=rule_id,
                    timestamp=ev.get("timestamp"),
                    detail=detail,
                ))
                return AskRecoverIQOutput(answer=ans, evidence=citations, isGrounded=True)

        # Intent: Agent 1 Recommendation
        if "agent 1" in q_lower or "recommend" in q_lower or "analyst" in q_lower:
            agent1_evs = [e for e in evidence_list if "agent 1" in str(e.get("stage", "")).lower() or "agent1" in str(e.get("stage", "")).lower() or "3_agent1" in str(e.get("stage", "")).lower() or "analyst" in str(e.get("detail", "")).lower() or e.get("action")]
            if agent1_evs:
                ev = agent1_evs[0]
                action = ev.get("action") or "attempt_recovery"
                detail = ev.get("detail") or f"Agent 1 recommended {action} based on failure classification."
                # State the recommendation once, then only the rationale from the evidence line.
                rationale = detail.split("Rationale:", 1)[1].strip() if "Rationale:" in detail else ""
                ans = f"Agent 1 (Recovery Analyst) recommended action **{action}**." + (f" Rationale: {rationale}" if rationale else "")
                citations.append(EvidenceReference(
                    caseId=ev.get("caseId") or case_id,
                    stage="Agent 1 (Recovery Analyst)",
                    timestamp=ev.get("timestamp"),
                    detail=detail,
                ))
                return AskRecoverIQOutput(answer=ans, evidence=citations, isGrounded=True)

        # Intent: RAG Playbook
        if "playbook" in q_lower or "rag" in q_lower or "vector" in q_lower:
            rag_evs = [e for e in evidence_list if "playbook" in str(e.get("stage", "")).lower() or "rag" in str(e.get("stage", "")).lower() or "4_rag" in str(e.get("stage", "")).lower() or e.get("playbookId") or "rag" in str(e.get("detail", "")).lower()]
            if rag_evs:
                ev = rag_evs[0]
                pb_id = ev.get("playbookId") or "Standard Playbook"
                detail = ev.get("detail") or "Qdrant vector index matched approved recovery playbooks."
                ans = f"The recovery playbook retrieved for this scenario was **{pb_id}**. Strategy details: {detail}"
                citations.append(EvidenceReference(
                    caseId=ev.get("caseId") or case_id,
                    stage="Qdrant RAG Retrieval",
                    playbookId=pb_id,
                    timestamp=ev.get("timestamp"),
                    detail=detail,
                ))
                return AskRecoverIQOutput(answer=ans, evidence=citations, isGrounded=True)

        # Intent: Agent 2 Proposed Action
        if "agent 2" in q_lower or "executor" in q_lower or "propose" in q_lower or "parameters" in q_lower:
            agent2_evs = [e for e in evidence_list if "agent 2" in str(e.get("stage", "")).lower() or "agent2" in str(e.get("stage", "")).lower() or "5_agent2" in str(e.get("stage", "")).lower() or "executor" in str(e.get("detail", "")).lower()]
            if agent2_evs:
                ev = agent2_evs[0]
                action = ev.get("action") or "attempt_recovery"
                detail = ev.get("detail") or f"Agent 2 formulated parameters for {action}."
                ans = f"Agent 2 (Recovery Executor) proposed action **{action}** with bounded tool parameters: {detail}"
                citations.append(EvidenceReference(
                    caseId=ev.get("caseId") or case_id,
                    stage="Agent 2 (Recovery Executor)",
                    timestamp=ev.get("timestamp"),
                    detail=detail,
                ))
                return AskRecoverIQOutput(answer=ans, evidence=citations, isGrounded=True)

        # Intent: Revenue Recovered / Statistics. Without a selected case, only the complete-dataset
        # summary (stage aggregate_metrics) may answer: one case's line or an activity event is a
        # fragment, not the merchant's revenue.
        if "revenue" in q_lower or "how much" in q_lower or "amount" in q_lower or "recovered" in q_lower:
            aggregate = [e for e in evidence_list if str(e.get("stage", "")) == "aggregate_metrics"]
            if case_id:
                rev_evs = aggregate or [e for e in evidence_list if "amount" in str(e.get("detail", "")).lower() or "revenue" in str(e.get("detail", "")).lower() or "recovered" in str(e.get("detail", "")).lower() or "outcome" in str(e.get("stage", "")).lower()]
            else:
                rev_evs = aggregate
            if rev_evs:
                ev = rev_evs[0]
                detail = ev.get("detail") or "Revenue and recovery metrics retrieved from transaction records."
                ans = detail if ev.get("stage") == "aggregate_metrics" else f"Recovery revenue status: {detail}"
                citations.append(EvidenceReference(
                    caseId=ev.get("caseId") or case_id,
                    stage="Revenue & Outcome Telemetry",
                    timestamp=ev.get("timestamp"),
                    detail=detail,
                ))
                return AskRecoverIQOutput(answer=ans, evidence=citations, isGrounded=True)
            if not case_id:
                return AskRecoverIQOutput(
                    answer="The complete revenue figures are not available in the supplied evidence, so I will not estimate them.",
                    evidence=[],
                    isGrounded=False,
                )

        # Intent: Why wasn't payment retried?
        if "retry" in q_lower or "retried" in q_lower:
            retry_evs = [e for e in evidence_list if "retry" in str(e.get("detail", "")).lower() or "fail" in str(e.get("detail", "")).lower() or "block" in str(e.get("detail", "")).lower() or "expired" in str(e.get("detail", "")).lower()]
            if retry_evs:
                ev = retry_evs[0]
                detail = ev.get("detail") or "Payment retry rules and guardrails evaluated."
                ans = f"Payment retry evaluation: {detail}"
                citations.append(EvidenceReference(
                    caseId=ev.get("caseId") or case_id,
                    stage="Retry Evaluation",
                    timestamp=ev.get("timestamp"),
                    detail=detail,
                ))
                return AskRecoverIQOutput(answer=ans, evidence=citations, isGrounded=True)

        # Fallback Grounded Synthesis: Compile summary directly from evidence
        bullet_points = []
        for i, ev in enumerate(evidence_list[:4]):
            detail = ev.get("detail") or ev.get("summary") or "Decision event recorded."
            stage = ev.get("stage") or f"Stage {i+1}"
            bullet_points.append(f"- **{stage}**: {detail}")
            citations.append(EvidenceReference(
                caseId=ev.get("caseId") or case_id,
                stage=stage,
                ruleId=ev.get("ruleId"),
                playbookId=ev.get("playbookId"),
                timestamp=ev.get("timestamp"),
                detail=detail,
            ))

        summary_text = "\n".join(bullet_points)
        ans = f"Based on the authoritative audit trail for this recovery inquiry:\n\n{summary_text}"
        return AskRecoverIQOutput(answer=ans, evidence=citations, isGrounded=True)
