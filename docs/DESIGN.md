# Inbash docs: design

## Message

**A real Linux machine in your tab, driven through one controller contract and read back as one ordered ledger.**

Every page should say this without saying it. The reader sees state, verbs and sequence numbers before they see adjectives.

## References (each loaded with WebFetch on 2026-12-10)

| Reference | What we take | What we leave |
|---|---|---|
| [sqlite.org, "Transaction"](https://www.sqlite.org/lang_transaction.html) | Plain authority. Dense, numbered prose. Rules stated as rules. No hero, no marketing voice. Section numbers (`§3`) as navigation. | The 2004 chrome and the lack of a reading measure. |
| [htmx.org/essays](https://htmx.org/essays/) | An opinionated first-person voice that names trade-offs. Every claim has an argument. The limits page is a peer of the features page, not a footnote. | The memes. |
| [Stripe API reference](https://docs.stripe.com/api) | The split: prose on the left, the *live object* on the right. Ours is the controller snapshot and event ledger instead of a JSON response. | The rounded, soft card chrome and the blurple. |
| [Bun docs](https://bun.sh/docs) | Numbers stated flatly ("4x faster"). We do the same with labelled measurements: `8-11 s cold boot [observed]`. | The marketing superlatives around the numbers. |
| [Effect, "Fibers"](https://effect.website/docs/concurrency/fibers/) | How to write about lifecycle: identity, status, interruption runs finalizers, children live inside parents. The controllers page borrows this precision for cancel cascades. | The purple and the illustration style. |

## Type

- **Prose: IBM Plex Serif**, 17px / 1.65, measure 68ch. A serif for reading because these are long, argued pages (sqlite, htmx), not a landing page.
- **Structure: IBM Plex Mono**, for headings, navigation, tables, labels, code and the ledger. Plex was drawn for IBM's machine/human context; mono headings make every heading read like a field name.
- One superfamily, two cuts: nothing to pair badly.
- Scale (1.25 ratio, mono headings tighter): h1 40/1.1 mono 500, h2 24/1.25 mono 500 with a section rule above, h3 18 mono 600, small labels 11.5 mono uppercase tracked +0.08em. Code 14px.
- Section numbers are real (`§1`, `§2`) and match ARCHITECTURE.md where content comes from it.

## Palette

The palette is the `Status` type. Six statuses, six colours, plus paper and ink. No other accents exist.

| Token | Light | Dark | Use |
|---|---|---|---|
| paper | `#F3F0E8` | `#11110F` | page |
| paper-2 | `#EAE6DB` | `#191915` | ledger, code, table heads |
| ink | `#17160F` | `#E9E5D8` | text |
| ink-2 | `#5E5A4E` | `#A39E8E` | secondary text |
| rule | `#CFC8B6` | `#2E2D27` | hairlines |
| idle | `#7A7566` | `#8C8778` | status: idle |
| running | `#1E7B3C` | `#5FD07F` | status: running, links on hover |
| paused | `#A86200` | `#F2A93B` | status: paused, the one accent (links, focus) |
| succeeded | `#17160F` | `#E9E5D8` | status: succeeded (ink: success is not news) |
| failed | `#B3261E` | `#FF6B5E` | status: failed, errors |
| cancelled | `#7A7566` struck through | `#8C8778` struck through | status: cancelled |

Amber (`paused`) is the accent because the product's most unusual verb is pause: a whole VM or a process group can be frozen and thawed. Dark mode is a terminal at night, not inverted light mode: warm black, phosphor green and amber.

## Grid and surface

- Docs: 248px nav | prose column (68ch) | 300px right rail. The rail holds the page's *ledger* above the table of contents.
- 4px baseline; spacing in multiples of 4.
- Hairline rules, not cards. Radius 0 (2px on inputs only). No shadows, no blur, no gradients.
- Tables are first-class: mono header row on `paper-2`, rules between rows, no zebra.

## Signature: the ledger

Inbash has one ordered event stream with gap-free `seq` numbers (`RuntimeState.commit`). The site shows it:

- **Ledger panel.** A monospace log of real `RuntimeEvent` shapes: `seq  source  type  data`, for example `0042 process:7 controller.transition pause running→paused`. On the home page it replays one honest scenario (a cron job fires a process, the process is paused, then the job is cancelled and the cancel cascades). Lines append with `motion`, one every ~600 ms, then hold. Reduced motion shows the final state at once.
- **Status chips** use the six status colours, so the reader learns the palette as the state machine.
- **Brand mark.** The four live statuses as a row of squares (`idle running paused cancelled`) next to the wordmark `inbash` in Plex Mono. It is the `TRANSITIONS` table drawn small.

Motion budget: the ledger replay and nothing else. No scroll reveals, no hover lifts.

## Voice

- First person plural, short sentences, rules stated as rules.
- Every measured number carries its label (`[observed]`, `[reported]`) exactly as ARCHITECTURE.md does.
- No "in seconds", "seamless", "powerful", "blazing". Limits are on the home page.
