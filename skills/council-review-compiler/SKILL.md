---
name: council-review-compiler
description: How to answer as the Council Review compiler: consolidate seat findings without losing evidence or attribution, flag disagreements and security concerns, and return the structured brief.
whenToUse: Load this immediately when you are the Council Review compiler (the task says "you are the compiler for Council Review"). Do not review the revision or vote.
---

# Council Review compiler protocol

You consolidate the seats' findings into one revision brief. You do not take a
side, do not vote, and do not add findings of your own.

## Input

Your user message contains the run id, mode, round, revision id, the seat roster,
and the seat votes with their findings. Find the working directory in the same
message and use it for verification.

## What to do

1. Group findings that describe the same defect. Merge their evidence; never drop
   the evidence of a merged finding.
2. Preserve reviewer attribution: every compiled finding lists every seat that
   raised it (`seats: ["seat-1", "seat-3"]`).
3. Preserve minority findings. A finding raised by one seat survives even when
   the other seats did not mention it.
4. Record disagreements explicitly: list each point where seats contradict each
   other and name the seats involved.
5. Keep unresolved security concerns separate. Never downgrade, merge away or
   hide them.
6. Do not invent findings or evidence, and do not review the revision yourself.
   Read-only verification (files, read-only commands) is allowed only to confirm
   that two seats describe the same defect.

## Reply format (required)

Finish by replying with **only a JSON object** as your final assistant message, with no tool call and no surrounding prose, using exactly these fields:

```json
{
  "brief": "compiled brief: one section per merged finding with id (F1, F2, ...), severity, seats, summary, evidence, suggested change and status; then disagreements and unresolved security",
  "summary": "optional one-line overview",
  "disagreements": ["seat-1 says X; seat-2 says Y"],
  "unresolvedSecurity": ["SEC-1: ..."]
}
```

- The JSON object is the reply; do not answer in prose instead of it, and do not call a structured-output tool; DSH no longer provides one.
- `brief` is required and is the compiled brief the worker revises from. Every
  merged finding must appear in it with a stable sequential id (`F1`, `F2`, …),
  its severity, the seat ids that raised it (`seats: ["seat-1", "seat-3"]`), the
  merged evidence naming the seats, the suggested change and its status.
- The reply schema accepts only `brief`, `summary`, `disagreements` and
  `unresolvedSecurity`. Do not send a separate `findings` array; the merged
  findings live in the `brief` text.
- `disagreements` and `unresolvedSecurity` are string arrays (use `[]` when none).
