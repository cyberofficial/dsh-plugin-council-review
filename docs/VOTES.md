# Council votes — how a verdict is counted

This document works through the tally arithmetic with explicit numbers. It
matches the shipped engine (`lib/engine/council.js`, `tallyVotes`) and
`docs/CONTRACTS.md` §3.

## The rule

```text
regular seat weight      = 1
security seat weight     = securityWeight   (setting; default 2, range 2..3)
totalWeight              = sum of the weight of EVERY assigned seat
approvedWeight           = sum of the weight of seats that voted "approve"
approve                  <=>  approvedWeight * 4 > totalWeight * 3
threshold                = 0.75
```

The comparison is **strict**: `approvedWeight * 4 == totalWeight * 3` (exactly
75%) is a rejection. The minimum approving weight is therefore
`floor(3 * totalWeight / 4) + 1`.

`totalWeight` is the sum of every **assigned** seat and never changes while a
revision is under vote. A seat that is missing, failed, or cast an invalid vote
adds **0** approval weight but keeps its weight in `totalWeight`. A failed
reviewer makes the lock harder, never easier.

A council always has an odd number of seats and exactly one security seat, so
with the default `securityWeight: 2`:

```text
3 seats: 2 regular * 1 + 1 security * 2 = 4 total weight
5 seats: 4 regular * 1 + 1 security * 2 = 6 total weight
7 seats: 6 regular * 1 + 1 security * 2 = 8 total weight
```

## 3 seats — 4 total weight

`3 * 4 = 12`, so approval needs `approvedWeight * 4 > 12`.

| approvedWeight | `approvedWeight * 4` | `totalWeight * 3` | Comparison | Verdict | Share |
| --- | --- | --- | --- | --- | --- |
| 0 | 0 | 12 | `0 > 12` false | rejected | 0% |
| 1 | 4 | 12 | `4 > 12` false | rejected | 25% |
| 2 | 8 | 12 | `8 > 12` false | rejected | 50% |
| 3 | 12 | 12 | `12 > 12` **false** | **rejected — exactly 75%** | 75% |
| 4 | 16 | 12 | `16 > 12` true | approved | 100% |

Worked examples (seats: security = weight 2, two regular seats = weight 1 each):

```text
A) security approve + seat-1 approve + seat-2 reject
   approvedWeight = 2 + 1 + 0 = 3    totalWeight = 4
   3 * 4 = 12  >  4 * 3 = 12  ->  false  ->  REJECTED
   (3/4 = exactly 75% — does not pass)

B) security approve + seat-1 approve + seat-2 approve
   approvedWeight = 2 + 1 + 1 = 4    totalWeight = 4
   4 * 4 = 16  >  4 * 3 = 12  ->  true   ->  APPROVED
```

## 5 seats — 6 total weight

`6 * 3 = 18`, so approval needs `approvedWeight * 4 > 18`.

| approvedWeight | `approvedWeight * 4` | `totalWeight * 3` | Comparison | Verdict | Share |
| --- | --- | --- | --- | --- | --- |
| 0 | 0 | 18 | false | rejected | 0% |
| 1 | 4 | 18 | false | rejected | 16.67% |
| 2 | 8 | 18 | false | rejected | 33.33% |
| 3 | 12 | 18 | false | rejected | 50% |
| 4 | 16 | 18 | `16 > 18` false | rejected | 66.67% |
| 5 | 20 | 18 | `20 > 18` true | approved | 83.33% |
| 6 | 24 | 18 | true | approved | 100% |

With 6 total weight, exactly 75% would be `4.5` weight — impossible, because
weights are integers. `4/6` is below 75% and fails; `5/6` is above and passes.

Worked examples:

```text
C) security approve + 3 regular approve + 1 regular reject
   approvedWeight = 2 + 1 + 1 + 1 + 0 = 5    totalWeight = 6
   5 * 4 = 20  >  6 * 3 = 18  ->  true   ->  APPROVED
   (5/6 = 83.33%)

D) security approve + 2 regular approve + 2 regular reject
   approvedWeight = 2 + 1 + 1 = 4    totalWeight = 6
   4 * 4 = 16  >  6 * 3 = 18  ->  false  ->  REJECTED
   (4/6 = 66.67%)
```

## 7 seats — 8 total weight

`8 * 3 = 24`, so approval needs `approvedWeight * 4 > 24`.

| approvedWeight | `approvedWeight * 4` | `totalWeight * 3` | Comparison | Verdict | Share |
| --- | --- | --- | --- | --- | --- |
| 4 | 16 | 24 | false | rejected | 50% |
| 5 | 20 | 24 | false | rejected | 62.5% |
| 6 | 24 | 24 | `24 > 24` **false** | **rejected — exactly 75%** | 75% |
| 7 | 28 | 24 | `28 > 24` true | approved | 87.5% |
| 8 | 32 | 24 | true | approved | 100% |

Worked examples:

```text
E) security approve + 4 regular approve + 2 regular reject
   approvedWeight = 2 + 4 = 6    totalWeight = 8
   6 * 4 = 24  >  8 * 3 = 24  ->  false  ->  REJECTED
   (6/8 = exactly 75% — does not pass)

F) security approve + 5 regular approve + 1 regular reject
   approvedWeight = 2 + 5 = 7    totalWeight = 8
   7 * 4 = 28  >  8 * 3 = 24  ->  true   ->  APPROVED
   (7/8 = 87.5%)
```

## Exactly 75% is always a rejection

Exactly 75% happens when `3 * totalWeight` is divisible by 4, i.e. when
`totalWeight` is a multiple of 4. Then `approvedWeight = 3 * totalWeight / 4`
gives `approvedWeight * 4 = totalWeight * 3`, which is **not** greater:

```text
totalWeight 4  -> approvedWeight 3  -> 12 > 12  false  (3 seats)
totalWeight 8  -> approvedWeight 6  -> 24 > 24  false  (7 seats)
totalWeight 12 -> approvedWeight 9  -> 36 > 36  false  (11 seats)
```

For totals that are not multiples of 4 (`6`, `10`, ...) no integer approving
weight lands exactly on 75%; the rule is simply `approvedWeight > 3 *
totalWeight / 4`.

## A failed reviewer keeps its weight in the denominator

A reviewer whose child activation failed or was aborted casts no vote: its seat
contributes `0` approval weight, but it is still one of the assigned seats, so
its weight remains in `totalWeight`.

```text
3 seats (total weight 4): security approve, seat-1 approve, seat-2 FAILED
   approvedWeight = 2 + 1 + 0(from failed) = 3
   totalWeight    = 2 + 1 + 1             = 4     <- denominator unchanged
   3 * 4 = 12  >  4 * 3 = 12  ->  false  ->  REJECTED

WRONG arithmetic (seat weight silently dropped from the denominator):
   totalWeight would be 3   ->  3 * 4 = 12  >  3 * 3 = 9  ->  true -> APPROVED
```

The second calculation must never be used: excluding the failed seat would flip
a rejection into an approval.

Second example, 5 seats (6 total weight — within `maxSeats` 7 when
`securityWeight: 2`):

```text
security approve (2) + regular approve (1) + regular approve (1)
  + regular reject (1) + regular FAILED (0)
approvedWeight = 4    totalWeight = 6
4 * 4 = 16  >  6 * 3 = 18  ->  false  ->  REJECTED

Wrong (failed seat removed): totalWeight = 5 -> 16 > 15 -> would APPROVE.
```

A malformed vote (`invalid`) and a missing vote behave identically: 0 approval
weight, full weight still in the denominator.

## Stale and duplicate votes

Votes are keyed by `(seatId, revisionId)` and every vote must be tied to the
revision it actually reviewed.

```text
Revision r2 is under vote. 3 seats, totalWeight 4.
Accepted votes for r2:
  seat-1 (regular, 1)  approve
  seat-2 (regular, 1)  reject
  seat-3 (security, 2) approve
approvedWeight = 1 + 0 + 2 = 3   totalWeight = 4
3 * 4 = 12  >  4 * 3 = 12  ->  false  ->  REJECTED (exactly 75%)

Then a late vote arrives from seat-2 for revision r1 ("approve"):
  -> stale: r1 != r2, ignored. Tally is unchanged: approvedWeight = 3,
     totalWeight = 4, still REJECTED.

Then seat-1 votes a second time on r2 ("reject"):
  -> duplicate (same seat, same revision): ignored, never counted.
     The first accepted vote (approve) stands.
     Tally is still approvedWeight = 3, totalWeight = 4.
```

Recording: `duplicateVoteCount` counts the ignored duplicate(s) — including a
stale vote from a seat whose vote for the current revision was already accepted.
The stale vote never changes `approvedWeight`, `totalWeight`, or the verdict. A
seat can change nothing by voting twice — to change its verdict it must vote
again on a **new** revision in the next round.

## General formula and other `securityWeight` settings

`securityWeight` is a setting (`2..3`, default `2`). With `n` seats (odd,
`n - 1` regular seats) the total weight is:

```text
totalWeight       = (n - 1) * 1 + securityWeight
minimum approvals = floor(3 * totalWeight / 4) + 1   (approving weight needed)
```

| Seats `n` | `securityWeight: 2` (default) | `securityWeight: 3` |
| --- | --- | --- |
| 3 | total 4, need 4 | total 5, need 4 |
| 5 | total 6, need 5 | total 7, need 6 |
| 7 | total 8, need 7 | total 9, need 7 |

With the default `securityWeight: 2`, a 3-seat council must be unanimous, a
5-seat council needs the security seat plus at least 3 of the 4 regular seats,
and a 7-seat council needs the security seat plus at least 5 of the 6 regular
seats.
