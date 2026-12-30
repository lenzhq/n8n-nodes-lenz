// Canonical Lenz API response shapes (protocol 2027-02-01) with unified 5-verdict scale.
/* eslint-disable */
export const shapes: Record<string, any> = {
 "extractRateLimited": {
  "detail": "Daily /extract limit of 1000 reached for this account. The allowance is shared by every key on the account and by extractions run from the Lenz website.",
  "code": "extract_daily_limit",
  "limit": 1000,
  "retry_after": 900,
  "docs_url": "https://lenz.io/docs/errors#rate-limits",
  "upgrade_url": "https://lenz.io/plans"
 },
 "capacity503": {
  "detail": "Lenz is at capacity right now \u2014 please resubmit after the stated wait. Nothing was charged.",
  "code": "capacity",
  "retry_after": 60,
  "docs_url": "https://lenz.io/docs/errors#unavailable"
 },
 "reviewInFlight429": {
  "detail": "This account already has 3 reviews running. Retry when one completes.",
  "code": "review_in_flight",
  "retry_after": 60
 },
 "noCredits402": {
  "detail": "No remaining checks.",
  "code": "no_credits",
  "docs_url": "https://lenz.io/docs/errors#quota",
  "upgrade_url": "https://lenz.io/plans?wall=3f2b8c1e-5a4d-4e6f-9a7b-1c2d3e4f5a6b",
  "wall_id": "3f2b8c1e-5a4d-4e6f-9a7b-1c2d3e4f5a6b",
  "remaining": 0,
  "resets_at": "2027-03-01T10:00:00+00:00",
  "credits_remaining": 0,
  "cost": 1
 },
 "reviewCompletedClean": {
  "review_id": "ee80cff5",
  "status": "completed",
  "result": "clean",
  "created_at": "2027-02-01T10:00:00.000000Z",
  "completed_at": "2027-02-01T10:00:10.000000Z",
  "language": "en",
  "policy": {
   "max_checks": null,
   "verifiers": ["fact", "citation", "math", "visual", "logic", "reference"],
   "suggest_edits": false
  },
  "stats": {
   "completed": 2,
   "failed": 0,
   "unchecked": 0,
   "triage": { "fix": 0, "review": 0, "ok": 2, "not_checked": 0 },
   "sources": 4,
   "domains": 3
  },
  "warnings": [],
  "unchecked": [],
  "pending_verifiers": [],
  "findings": [
   {
    "item_id": "itm_0000000000000001",
    "index": 0,
    "verifier": "fact",
    "status": "completed",
    "triage": "ok",
    "statement": "Paris is the capital of France.",
    "positions": [{ "start": 0, "end": 31 }],
    "verdict": "Supported",
    "confidence": "high",
    "rationale": "Official French government sources confirm Paris is the capital of France.",
    "suggestion": null,
    "fact": {
     "sources": [{ "title": "France.fr", "url": "https://france.example/paris" }],
     "url": "https://lenz.io/workbench/clm_001",
     "coverage": null
    }
   },
   {
    "item_id": "itm_0000000000000002",
    "index": 1,
    "verifier": "citation",
    "status": "completed",
    "triage": "ok",
    "statement": "Water boils at 100 C at sea level.",
    "positions": [{ "start": 32, "end": 66 }],
    "verdict": "Supported",
    "confidence": null,
    "rationale": "The cited reference states water boils at 100 C at standard atmospheric pressure.",
    "suggestion": null,
    "citation": {
     "url": "https://physics.example/water",
     "finding": "supported"
    }
   }
  ],
  "credits": {
   "charged": 2
  },
  "failure": null
 },
 "checkCompletedWithScale": {
  "check_id": "chk_scale_1",
  "verifier": "fact",
  "status": "completed",
  "result": "issues_found",
  "stats": {
   "completed": 5,
   "failed": 0,
   "unchecked": 0,
   "triage": { "fix": 2, "review": 2, "ok": 1, "not_checked": 0 },
   "sources": 10,
   "domains": 6
  },
  "warnings": [],
  "findings": [
   { "index": 0, "verifier": "fact", "status": "completed", "triage": "ok", "statement": "S1", "verdict": "Supported", "confidence": "high", "rationale": "Confirmed." },
   { "index": 1, "verifier": "fact", "status": "completed", "triage": "review", "statement": "S2", "verdict": "Partly supported", "confidence": "medium", "rationale": "Missing nuance." },
   { "index": 2, "verifier": "fact", "status": "completed", "triage": "review", "statement": "S3", "verdict": "Insufficient evidence", "confidence": "medium", "rationale": "No public record." },
   { "index": 3, "verifier": "fact", "status": "completed", "triage": "fix", "statement": "S4", "verdict": "Partly contradicted", "confidence": "high", "rationale": "Partly wrong." },
   { "index": 4, "verifier": "fact", "status": "completed", "triage": "fix", "statement": "S5", "verdict": "Contradicted", "confidence": "high", "rationale": "Refuted." }
  ],
  "credits": { "charged": 5 }
 }
};
