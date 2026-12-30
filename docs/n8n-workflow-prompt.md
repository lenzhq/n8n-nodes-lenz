# Build me a Lenz verification workflow for n8n

You are building an **n8n workflow** that uses the Lenz node (`typeVersion: 4`) to check the facts, figures, and citations in text or documents. I will describe what I want checked. You produce a workflow JSON that I paste directly onto my n8n canvas.

Lenz checks the facts, figures, and citations in your work so you can sign off or publish with confidence. It verifies factual statements against primary and authoritative sources or supplied reference documents, checks that cited references exist and support what's written, and checks internal math and logical consistency — returning structured `findings[]`, `rationale`, `Sources`, and a ready-to-branch `passed` boolean.

## How to deliver the result

Output **one JSON code block** containing the whole workflow, then a short list of what I need to do after pasting (pick the credential, adjust any expression). Nothing else — no step-by-step UI instructions, no screenshots.

I paste it by clicking anywhere on the n8n canvas and pressing **Ctrl+V** (**Cmd+V** on Mac). n8n turns pasted workflow JSON into wired nodes on both n8n Cloud and self-hosted instances.

If what I asked for is ambiguous in a way that changes the workflow's shape — not its wording — ask **one** question first. Otherwise build it and state your assumptions in one line underneath.

<!-- BEGIN GENERATED: node-facts -->

| Field | Value |
|---|---|
| Node type | `n8n-nodes-lenz.lenz` |
| `typeVersion` | `4` |
| Credential type | `lenzOAuth2Api` — **omit the `credentials` block entirely** (see rules) |
| `authentication` | Omit it: the node defaults to `oAuth2` (`lenzOAuth2Api`). Set `"apiKey"` only if asked to use `lenzApi` |
| Inputs / outputs | 1 main in, 1 main out |

Generated from `n8n-nodes-lenz`. Do not hand-edit.

### `resource: "account"` — Account

| `operation` | What it does | Parameters |
|---|---|---|
| `usage` | Check your account balance of checks, what each operation costs, and when checks reset. Checks are per account, shared across your API keys. | — |
| `webhookSecret` | OAuth connections only: the secret Lenz signs this connection's webhook deliveries with. Run it once before using a Webhook URL; an API key's secret is on lenz.io/api-credentials. | — |

### `resource: "certificate"` — Certificate

| `operation` | What it does | Parameters |
|---|---|---|
| `getCertificate` | Download a signed JSON warranty certificate by its ID | `certificateId`**\*** |
| `listCertificates` | Retrieve the warranty certificates stored in your Lenz account | `returnAll`, `limit`, `certificateFilters` (`checkId`, `createdAfter`, `reviewId`, `status`) |

### `resource: "check"` — Check

| `operation` | What it does | Parameters |
|---|---|---|
| `cancelCheck` | Stop a running check. You pay only for the items it completed; the rest is refunded. A check that already finished is returned unchanged. | `checkId`**\*** |
| `check` | Run the fact or citation verifier on up to 20 statements | `verifier`**\***, `items`, `checkOptions` (`context` *(fact only)*, `excludeSources` *(fact only)*, `language`, `maxWaitSeconds`, `suggestEdits` *(fact only)*, `visibility`, `waitForCompletion`, `webhookUrl`), `additionalFields` (`supplied_sources`) |
| `deleteCheck` | Permanently delete a check and its stored statements and findings | `checkId`**\*** |
| `getCheck` | Retrieve a check by its ID | `checkId`**\*** |
| `listChecks` | Retrieve the checks stored in your Lenz account | `returnAll`, `limit`, `checkFilters` (`createdAfter`, `status`, `verifier`) |

### `resource: "extract"` — Extract

| `operation` | What it does | Parameters |
|---|---|---|
| `extract` | Pull factual statements out of text, an uploaded file (.docx, .pdf, .html, .md, .txt, .png, .jpg, .webp, .mp3, .m4a, .wav, .ogg, .webm), or a public web page, Google Doc, PDF, YouTube video, image, or audio URL. 1 check per call that returns at least one statement (a call that finds none, or is answered from the cache, costs nothing), capped at 1,000 calls per account per day, shared across your API keys (resets 00:00 UTC). | `inputSource`**\***, `binaryPropertyName`**\*** *(when `inputSource: "binary"`)*, `text`**\*** *(when `inputSource: "text"`)*, `extractOptions` (`context` *(text only)*, `endPage` *(binary only)*, `focus`, `language`, `locate`, `startPage` *(binary only)*) |

### `resource: "review"` — Review

| `operation` | What it does | Parameters |
|---|---|---|
| `cancelReview` | Stop a running review and every check it is running. You pay only for what it delivered; the rest is refunded. A review that already finished is returned unchanged. | `reviewId`**\*** |
| `continueReview` | Run the unchecked items of an existing review, resume any pending verifiers, or retry failed items that were not charged. Findings are added to the same review. | `reviewId`**\***, `continueOptions` (`itemIds`, `maxChecks`, `maxWaitSeconds`, `verifiers`, `waitForCompletion`) |
| `exportReview` | Download a completed review as a Word document (.docx) with the findings marked in the draft, or as a PDF sign-off report | `reviewId`**\***, `exportFormat`**\***, `binaryPropertyName`**\*** |
| `getReview` | Retrieve a review by its ID | `reviewId`**\***, `getReviewOptions` (`issuesOnly`, `runId`, `triage`) |
| `listReviews` | Retrieve the reviews stored in your Lenz account | `returnAll`, `limit`, `reviewFilters` (`createdAfter`, `status`) |
| `reviewDraft` | Review a whole draft, URL, or uploaded file (.docx, .pdf, .html, .md, .txt, .png, .jpg, .webp, .mp3, .m4a, .wav, .ogg, .webm): find its statements and run up to six verifiers on them: fact, citation, math, visual (.pdf and .docx files only), logic, and reference | `inputSource`**\***, `binaryPropertyName`**\*** *(when `inputSource: "binary"`)*, `draft`**\*** *(when `inputSource: "text"`)*, `reviewOptions` (`context` *(text only)*, `endPage` *(binary only)*, `excludeSources`, `language`, `maxChecks`, `maxWaitSeconds`, `startPage` *(binary only)*, `suggestEdits`, `verifiers`, `visibility`, `waitForCompletion`, `webhookUrl`), `additionalFields` (`supplied_sources`) |

`*` = required. Parameters not listed for an operation are not shown by the node and
must not appear in the workflow JSON for it.

`language` codes (lowercase, exactly as listed): `ar`, `be`, `bg`, `ca`, `cs`, `cy`, `da`, `de`, `el`, `en`, `es`, `et`, `eu`, `fi`, `fr`, `ga`, `hi`, `hr`, `hu`, `is`, `it`, `ko`, `lt`, `lv`, `mk`, `mt`, `nl`, `no`, `pl`, `pt`, `ro`, `ru`, `sk`, `sl`, `sq`, `sr`, `sv`, `tr`, `uk`.

<!-- END GENERATED -->

## Choosing the operation

Pick the resource and operation that match the shape of the input:

- **`resource: "review"`, `operation: "reviewDraft"` — whole-document default.** Checks a whole draft in one call across up to six verifiers: `fact`, `citation`, `math`, `visual` (on `.pdf` and `.docx` uploads), `logic`, and `reference` (narrow optionally via `reviewOptions.verifiers`). Accepts plain text up to **150,000 characters** (`draft`), a single public `http(s)` URL (web page, Google Doc, PDF, YouTube video, image, or audio recording, read up to **50,000 characters**), or a binary file (`inputSource: "binary"` with `binaryPropertyName`, `.docx`, `.pdf` up to 300 pages with optional `reviewOptions.startPage` / `reviewOptions.endPage`, `.html`, `.md`, `.txt`, image, or audio up to 10 MB; login-gated pages on Facebook, Instagram, Threads, and LinkedIn cannot be read). `reviewOptions.maxChecks` (`1` or more) caps total checks across the draft, most check-worthy statements first; omit it to check all extracted statements and citations. With a cap set, any remaining statements and citations come back in `unchecked[]`, each with an `item_id` (`itm_...`), and verifiers that still have items to find are listed in `pending_verifiers`; run both with `continueReview`. Set `reviewOptions.suggestEdits: true` (`0` extra checks) when character-offset inline edits (`suggestion.edits`) are wanted alongside `suggestion.rewrite`.
- **`resource: "review"`, `operation: "continueReview"` — check what an existing review left unchecked.** Takes `reviewId` and adds new findings to the same review. With no `continueOptions`, it checks every eligible `unchecked[]` item and resumes any verifiers in `pending_verifiers`, across all six verifiers. Narrow it with either `continueOptions.itemIds` (up to `200` comma- or newline-separated `item_id` values, or an array expression; also retries failed `findings[]` items that were not charged) or `continueOptions.verifiers` (a subset of the six) — never both. `continueOptions.maxChecks` (`1` or more) caps the run; omit it to run all eligible items. The webhook URL, visibility, language, supplied sources, and excluded sources carry over from the original review. When nothing eligible remains, it returns the full review at **0 checks**. Only one continuation can be active per review at a time (HTTP `409`, `review_running`).
- **`resource: "extract"`, `operation: "extract"` — pull factual statements out without checking them.** Extracts atomic, self-contained **factual** statements (`statements[]`: `[{ statement, positions }]`) from text, a public URL (up to 50,000 characters), or a binary upload. Standalone `extract` costs **1 check** per uncached call returning at least one statement (**0 checks** when no statements are found or on a cache hit), capped at **1,000 calls per account per day** (resets `00:00 UTC`). Use `extract` before `check` only when something happens **between** extraction and checking: narrowing with `extractOptions.focus` (up to 300 characters, `0` extra checks), filtering or deduplicating in code, asking a person which statements to verify, or routing different statements to different verifiers. When the whole document is being checked directly, use `reviewDraft` instead (extraction inside `reviewDraft` has no separate extraction fee).
- **`resource: "check"`, `operation: "check"` — run one verifier on 1 to 20 statements.** Runs `verifier` (`"fact"` or `"citation"`) on up to `20` items and returns `findings[]` plus top-level `passed` (also supports `getCheck`, `listChecks`, `cancelCheck`, and `deleteCheck`):
  - `verifier: "fact"` — adaptive multi-model verification against primary and authoritative sources (**1 check** per statement). When a statement escalates to the full four-stage pipeline (**Framing → Research → Panel Review → Conclusion**, with three independent reviewers on models from different vendors), that escalation is prepaid at **0 extra checks**. There is **no `depth` parameter** on `check` — never emit one.
  - `verifier: "citation"` — checks whether each cited URL, DOI, statute, regulation, or case exists and supports what the statement attributes to it (**1 check** per checked citation; unreadable or cached sources cost **0 checks**). Each item requires `statement` plus one locator (`url`, `doi`, or `cite`), with optional `source_text` and `published_date`.
  - For `math`, `visual`, `logic`, or `reference` checks, use `reviewDraft` with `reviewOptions.verifiers` instead.
- **`resource: "certificate"`, `operation: "listCertificates"` or `"getCertificate"`** — lists (`certificateFilters`: `status`, `reviewId`, `checkId`, `createdAfter`) or retrieves signed Covered Verification warranty certificates by `certificate_id`.
- **`resource: "account"`, `operation: "usage"` or `"webhookSecret"`** — `usage` inspects the account's check balance (`credits.remaining`), per-capability costs (`costs`), daily `extract` cap, and `plan`; `webhookSecret` generates or retrieves the signing secret required before passing a `webhookUrl` over OAuth.

### Key options that change behaviour

Do not set narrowing or unverified-rewrite options silently — mention them if you turn them on:

- **`reviewOptions.context` on `reviewDraft`** (text reviews only, not binary uploads): optional brief surrounding text or title (up to `1,500` characters) used only to disambiguate subjects and pronouns in `draft` — not extracted, checked, or treated as evidence.
- **`reviewOptions.excludeSources` on `reviewDraft`** (text and binary uploads): optional comma- or newline-separated URLs, DOIs, or bare domains (up to `20` entries) excluded from fact search evidence (citations still inspect the cited page itself).
- **`checkOptions.context` on `check` (`fact` only)** (shared `checkOptions.context` or per-item `items.item[].context`): up to `1,000` characters that disambiguate pronouns, dates, or named entities — never treated as evidence. Omit on `citation`.
- **`checkOptions.excludeSources` on `check` (`fact` only)**: comma- or newline-separated URLs, DOIs, or bare domains (up to `20` entries) excluded from retrieval so the caller's own domain or prior drafts cannot verify a new draft.
- **`getReviewOptions.runId` on `getReview`**: reports a specific continuation run in the `continuation` block. Omit it for the active or most recent continuation. Pair it with the `run_id` that `continueReview` returns when `waitForCompletion` is `false` or the wait times out.
- **`checkOptions.suggestEdits` on `check` (`fact` only) / `reviewOptions.suggestEdits` on `reviewDraft`** (`0` extra checks): adds proposed corrections (`suggestion.rewrite` and, on reviews, `suggestion.edits`). Proposed rewrites and edits are not independently re-verified — route them to a reviewer rather than overwriting text silently.
- **`extractOptions.focus` on `extract`** (`0` extra checks, max `300` characters): keeps only extracted statements matching the hint. When none match, `status` is `"no_match"` with `statements: []` — unfocused statements are never substituted.
- **`extractOptions.context` on `extract`** (text extractions only, not binary uploads or bare URLs): optional brief surrounding text or title (up to `1,500` characters) used only to disambiguate subjects and pronouns in `text` — not extracted or treated as evidence.
- **`extractOptions.locate` on `extract`** ("Locate Statements", `0` extra checks): keeps only statements anchored in the input text and populates Unicode code-point offsets in `statements[].positions` (`start`, `end`, `passage`; `start` and `end` are `null` for URLs and files). In JavaScript Code nodes, slice with `Array.from(text).slice(start, end).join('')`, not `text.slice(start, end)`.
- **`additionalFields.supplied_sources`** (on `reviewDraft` and `check`): `{ supplied_sources: { sources: [ { text: "...", title: "...", url: "..." } ] } }`. Supplies your own reference documents; forces `private` visibility, bypasses the verdict cache (normally **24h** per account, **1h** for time-sensitive statements; cache hits are near-instant and cost `0` checks), and is ineligible for warranty cover.

## Where the check belongs

Place Lenz immediately after the step that produces or ingests the draft, and **before** the step that publishes, sends, or acts on it. A check wired after delivery cannot stop a bad figure or broken citation from going out.

## Parameter shapes in workflow JSON

Match the exact parameter structures n8n expects at `typeVersion: 4`:

- **`reviewDraft`:**
  ```json
  {
    "resource": "review",
    "operation": "reviewDraft",
    "draft": "={{ $json.draft }}",
    "reviewOptions": {
      "suggestEdits": true
    }
  }
  ```
- **`continueReview`:**
  ```json
  {
    "resource": "review",
    "operation": "continueReview",
    "reviewId": "={{ $json.review_id }}",
    "continueOptions": {
      "maxChecks": 20
    }
  }
  ```
  Optional settings (`itemIds`, `maxChecks`, `maxWaitSeconds`, `verifiers`, `waitForCompletion`) live under `continueOptions`. Leave it as `{}` to run everything eligible.
- **`check` (`fact`):**
  ```json
  {
    "resource": "check",
    "operation": "check",
    "verifier": "fact",
    "items": {
      "item": [
        { "statement": "={{ $json.statement }}" }
      ]
    }
  }
  ```
  `items` also accepts an expression evaluating to an array of up to `20` `{ statement, context?, url?, doi?, cite?, source_text?, published_date? }` objects (for example `"items": "={{ $json.batch }}"`). Optional settings on `check` (`context`, `excludeSources`, `language`, `maxWaitSeconds`, `suggestEdits`, `visibility`, `waitForCompletion`, `webhookUrl`) live under `checkOptions`.

## Output shapes and branching

### `reviewDraft` / `continueReview` / `getReview` and `check` / `getCheck`

With `waitForCompletion: true` (the default), these return one item per input item carrying `passed`, `status`, `result`, `stats`, and `findings[]`:

```json
{
  "passed": false,
  "status": "completed",
  "result": "issues_found",
  "stats": {
    "completed": 1,
    "triage": { "fix": 1, "review": 0, "ok": 0, "not_checked": 0 },
    "sources": 5,
    "domains": 3
  },
  "findings": [
    {
      "index": 0,
      "item_id": "itm_...",
      "verifier": "fact",
      "status": "completed",
      "triage": "fix",
      "statement": "...",
      "positions": [{ "start": 0, "end": 42 }],
      "verdict": "Contradicted",
      "confidence": "high",
      "rationale": "...",
      "suggestion": { "rewrite": "...", "edits": [] },
      "fact": {
        "sources": [{ "title": "...", "url": "https://..." }],
        "url": "https://lenz.io/workbench/...",
        "coverage": null
      }
    }
  ],
  "unchecked": [
    { "item_id": "itm_...", "verifier": "fact", "statement": "...", "citation": null, "positions": [] }
  ],
  "credits": { "charged": 1 }
}
```

*(Note: JSON wire billing keys keep the legacy `credits` name — `credits.charged`, `credits.remaining`, `credits_remaining` — while every count is in **checks**.)*

Canonical `2027-02-01` `result`, `findings[].triage`, and `findings[].verdict` (entries in `findings[]` carry `triage` — `"fix"`, `"review"`, `"ok"`, or `"not_checked"` — alongside `verdict`, not a per-finding `passed` field; top-level `passed` is `true` only when `status === "completed"` and `result === "clean"`, `false` on `"needs_review"`, `"issues_found"`, `"incomplete"`, or `"unchecked"`, and `null` only while running or on `timeout`, `failed`, or `cancelled`):

- **Unified 5-verdict scale across all verifiers (1-to-1 triage):**
  - `"Supported"` → `triage: "ok"`
  - `"Partly supported"` and `"Insufficient evidence"` → `triage: "review"` (`result: "needs_review"` when no `"fix"` findings exist, top-level `passed: false`). `"Insufficient evidence"` means no public record settles the statement, or the cited source does not contain/resolve the attributed claim (`not_in_source`, `page_not_found`, `doi_not_found`) — inspect `finding.verdict === "Insufficient evidence"` if you want uncorroborated statements routed separately from contradicted ones.
  - `"Partly contradicted"` and `"Contradicted"` → `triage: "fix"` (`result: "issues_found"`, top-level `passed: false`; on citations, `quote_not_in_source` maps to `"Contradicted"` and `metadata_mismatch` maps to `"Partly contradicted"`).
  - `"Not checked"` → `triage: "not_checked"` (when every finding is `"not_checked"`, job `result` is `"unchecked"` and top-level `passed` is `false`). Failed checks have `verdict: null` and `triage: "not_checked"` (job `result` is `"incomplete"`, `passed: false`).
- **Internal verifiers (`math`, `visual`, `logic`, `reference`):** clean checks pass silently and emit no finding; surfaced findings carry `triage: "fix"` or `"review"`, and failed checks carry `triage: "not_checked"`.
- **`finding.fact.coverage`:** owner-only warranty status and signed certificate metadata on qualifying Pro and Scale `fact` findings (`null` or absent otherwise; never present on `citation`, `math`, `visual`, `logic`, or `reference`).
- **`item_id` & `pending_verifiers` (reviews only):** `item_id` (`itm_...`) identifies an `unchecked[]` entry or a finding within its review. Pass the ones you want to `continueReview` as `continueOptions.itemIds`: any eligible `unchecked[]` item, or a failed finding that was not charged. Items that already completed, or failed and were billed, return HTTP `409` (`item_not_continuable`). `pending_verifiers` lists verifiers that still have items to find; `continueReview` without `itemIds` resumes them.
- **`continuation` (continued reviews only):** `{ run_id, status, progress, credits, failure }` for one continuation run. `continuation.status` ends as `"completed"`, `"failed"`, or `"cancelled"`. If the original review set a webhook URL, Lenz sends `review.continuation.completed`, `review.continuation.failed`, or `review.continuation.cancelled` to it.

### `extract`

`extract` returns `statements[]` alongside `status`:

```json
{ "status": "ready",              "statements": [{ "statement": "Statement A", "positions": null }] }
{ "status": "no_checkable_claim", "statements": [] }
{ "status": "no_match",           "statements": [], "message": "..." }
```

When chaining `extract` into `check`, gate on `status === "ready"` first and chunk `statements` into batches of at most `20` items (the per-call ceiling on `check`):

```javascript
const batches = [];
for (const item of $input.all()) {
  const { status, statements = [] } = item.json;
  if (status !== 'ready' || !statements.length) continue;
  for (let i = 0; i < statements.length; i += 20) {
    batches.push({
      json: {
        batch: statements.slice(i, i + 20).map((s) => ({ statement: s.statement })),
      },
    });
  }
}
return batches;
```

Then wire that **Code** node straight into `check` with `"items": "={{ $json.batch }}"`. Empty text inputs to Lenz return `{ skipped: true, reason: "empty_input" }` rather than throwing; guard on `skipped` if upstream text can be blank.

## Wiring patterns

**Whole-draft gate (`reviewDraft`).** Always check `status` before `passed`:

```
[Upstream draft] → [Lenz: reviewDraft] → [IF: {{ $json.status }} equals "completed"]
                                           ├─ false → timeout / failed / cancelled handling
                                           └─ true  → [IF: {{ $json.passed }} is true]
                                                        ├─ true  → publish / continue
                                                        └─ false → route flagged findings (findings where triage === "fix" || triage === "review") to your team
```

**Capacity refusals (HTTP 503) and rate limits (HTTP 429).** When Lenz returns HTTP `503` (`capacity` or `upstream_unavailable`) or a short `429`, nothing is charged and the error output exposes `retry_after` in seconds. Do not rely on **Retry On Fail** (its intervals are too short). For unattended or scheduled workflows that must wait out transient capacity limits, set `onError: "continueErrorOutput"` on the Lenz node, feed the error branch into a **Wait** node with `"amount": "={{ $json.retry_after }}"` and `"unit": "seconds"` (explicitly set `"unit": "seconds"` — the Wait node defaults to hours), and loop back. Long caps (such as the `1,000`/day `extract` cap resetting at `00:00 UTC`) populate `resets_in_seconds` instead of `retry_after` — never wire a Wait node to `resets_in_seconds`.

## Workflow JSON shape

```json
{
  "name": "Review draft before publishing",
  "nodes": [
    {
      "parameters": {},
      "id": "a1",
      "name": "Start",
      "type": "n8n-nodes-base.manualTrigger",
      "typeVersion": 1,
      "position": [0, 0]
    },
    {
      "parameters": {
        "resource": "review",
        "operation": "reviewDraft",
        "draft": "={{ $json.text }}",
        "reviewOptions": {}
      },
      "id": "a2",
      "name": "Lenz",
      "type": "n8n-nodes-lenz.lenz",
      "typeVersion": 4,
      "position": [220, 0]
    },
    {
      "parameters": {
        "conditions": {
          "options": { "caseSensitive": true, "leftValue": "", "typeValidation": "strict", "version": 2 },
          "conditions": [
            {
              "id": "c1",
              "leftValue": "={{ $json.status }}",
              "rightValue": "completed",
              "operator": { "type": "string", "operation": "equals" }
            }
          ],
          "combinator": "and"
        }
      },
      "id": "a3",
      "name": "Completed?",
      "type": "n8n-nodes-base.if",
      "typeVersion": 2.2,
      "position": [440, 0]
    },
    {
      "parameters": {
        "conditions": {
          "options": { "caseSensitive": true, "leftValue": "", "typeValidation": "strict", "version": 2 },
          "conditions": [
            {
              "id": "c2",
              "leftValue": "={{ $json.passed }}",
              "rightValue": "",
              "operator": { "type": "boolean", "operation": "true", "singleValue": true }
            }
          ],
          "combinator": "and"
        }
      },
      "id": "a4",
      "name": "Passed?",
      "type": "n8n-nodes-base.if",
      "typeVersion": 2.2,
      "position": [660, -80]
    }
  ],
  "connections": {
    "Start": { "main": [[{ "node": "Lenz", "type": "main", "index": 0 }]] },
    "Lenz": { "main": [[{ "node": "Completed?", "type": "main", "index": 0 }]] },
    "Completed?": {
      "main": [
        [{ "node": "Passed?", "type": "main", "index": 0 }],
        []
      ]
    }
  }
}
```

*(Note: in a real workflow you emit, wire the unfinished/error branch of `Completed?` and both branches of `Passed?` to concrete action nodes per rule 6 below.)*

- `connections` is keyed by the **node's `name`**, not its `id`.
- `id` can be any string unique within the workflow.
- `position` is `[x, y]`; space nodes roughly `220`px apart horizontally.
- Expressions start with `=`, e.g. `"={{ $json.text }}"`; literal values have no leading `=`.

## Rules

1. **Omit the `credentials` block.** You cannot know my credential ID, and a placeholder ID pastes as a broken reference. Left out, n8n lets me select my credential in one click.
2. **Use `typeVersion: 4` and the exact `type`, `resource`, `operation`, and parameter names in the generated table above.** Never emit retired resources or operations (`claim`, `verification`, `assess`, `verify`, `verifyBatch`, `select`, `checkCitations`), and never invent parameters (`depth`, `checkOptions.reviewId`, `checkFilters.reviewId`, `items[].review_index`, `checkOptions.suggestRewrite`, `escalate`, `max_citations`, `citationOptions`, or `allow_without_supplied`). To check remaining items on a review, use `continueReview` (with top-level `reviewId`).
3. **Respect item and budget caps.** `check` accepts at most `20` items per call; `reviewDraft` `reviewOptions.maxChecks` must be `1` or more (no default cap; to extract factual statements without checking them, use `extract`); `continueReview` accepts at most `200` `itemIds`, and `continueOptions.maxChecks` must be `1` or more (no default cap).
4. **Warn about serial polling latency on loops.** With `waitForCompletion: true` (the default inside `reviewOptions` / `continueOptions` / `checkOptions`), items execute sequentially and each review or full fact check can run for up to minutes (ceiling `maxWaitSeconds`, default `600`). For large batches, suggest `waitForCompletion: false` with a `webhookUrl` or note the wall-clock time.
5. **Prefer the smallest workflow that completes the job.** Do not insert `extract` ahead of `reviewDraft` when the whole draft is being checked directly.
6. **If the workflow produces findings, route on them — and check `status` BEFORE `passed`.**
   - Operations that emit `passed`: `reviewDraft`, `continueReview`, `getReview`, `listReviews`, `cancelReview`, `check`, `getCheck`, `listChecks`, `cancelCheck` (when `waitForCompletion` is `true` on `reviewDraft`, `continueReview`, and `check`; with `waitForCompletion: false`, `reviewDraft` and `check` return `{ status, review_id | check_id, message }` without `passed`, and `continueReview` returns one of two shapes). With `waitForCompletion: false`, `continueReview` returns `{ status, review_id, run_id, continuation, poll_after_seconds, message }` without `passed` when it queues work (`202`). When nothing eligible remains (`200`), it immediately returns the full review with `passed`, starts no new run, and sends no continuation webhook. In an async workflow, check for that completed review (`status === "completed"` or no `run_id`) right after `continueReview` and route it straight to verdict handling; wait for the webhook or poll `run_id` only when work was queued. After `continueReview`, also check `continuation.status` when `continuation` is present, to catch a run that failed or was cancelled. `extract`, `exportReview`, `deleteCheck`, `listCertificates`, `getCertificate`, `usage`, and `webhookSecret` never emit `passed`.
   - Non-verdict states (`timeout`, `failed`, `cancelled`, `running`, `queued`) carry `passed: null` (or omit it), which a boolean IF evaluates as `false`. Always gate on `{{ $json.status }}` equals `"completed"` first, route non-completed runs to their own handling node, and then branch on `{{ $json.passed }}` with concrete nodes on both branches.
7. **`language` must be one of the lowercase ISO 639-1 codes listed under the generated table, or `"auto"`.** Leave it out for English. `"auto"` is supported on `reviewDraft`, `extract`, and `check`, and answers in the language of the submitted text or page.

## Before you answer

Read your own JSON back and confirm all five — fix any violation before outputting:

1. Does every Lenz node set `"type": "n8n-nodes-lenz.lenz"` and `"typeVersion": 4`, using only `review`, `extract`, `check`, `certificate`, or `account` operations and parameters from the generated table?
2. If the workflow ends in `reviewDraft`, `continueReview`, `getReview`, `check`, or `getCheck` (with `waitForCompletion` on), does an **IF** node check `status === "completed"` before branching on `passed`, with both branches wired to real nodes?
3. Are you reading the canonical output fields (`findings[]`, `unchecked[]`, `statements[]`, `passed`) rather than retired v1 shapes, and chunking `statements` to `<= 20` items if feeding `extract` into `check`?
4. Is the `credentials` block omitted from every node?
5. Does the JSON parse cleanly, with every `connections` target matching an existing node `name`?
