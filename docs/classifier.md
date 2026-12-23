# The difficulty classifier

aipp rates a request `simple`, `moderate` or `complex`. The rating is used
by `routing.mode: complexity` and `auto` (which model tier), by the routing
policy (rules per difficulty) and by dynamic routing (the quality floor a
candidate must meet). It is decided at a session's start and kept for the
session.

The classifier is a score with two thresholds. Everything it scores with is
configuration (`routing.classifier`), and the defaults score exactly as aipp
did before Task 111.

## Two modes

|                                                                               | `keywords` (default) | `structural`                                                    |
| ----------------------------------------------------------------------------- | -------------------- | --------------------------------------------------------------- |
| Word groups in the last user message                                          | yes                  | yes, the same list                                              |
| Length of that message                                                        | yes                  | yes                                                             |
| Count of the English word "and"                                               | yes                  | no                                                              |
| Size of the conversation                                                      | the text parts only  | every message with its tool calls, tool results and attachments |
| Number of messages                                                            | yes                  | yes                                                             |
| Tools offered, tool results so far, reasoning asked for, an image or document | no                   | yes                                                             |

Why a second mode. The `keywords` mode reads English words and sees only
text. An agent's request is mostly tool calls and tool results, which are
not text parts, so a conversation that has read forty files looks as small
as its first question. And a request written in German or Hungarian finds
none of the word groups. The `structural` mode adds what can be read from
the shape of a request in any language.

What is left out on purpose in both modes: the system prompt and the tool
definitions. An agent client sends the same tens of thousands of tokens of
them on every turn, so they say nothing about this turn. (The check that a
request fits a model's context window does count them.)

## Before switching the mode

`structural` is a proposal, not a measured improvement. Its weights were
chosen by reasoning, and no run has compared the routes it leads to. Two
things show what it would change, both free and local:

- `aipp classifier-eval` runs both modes over the requests in the content
  log and prints a table of verdicts, how many requests are rated
  differently, and for each kind of difference the median conversation
  size, tool results and tools offered. It prints counts, never text. It
  needs `contentLog.enabled`; `--history <file>` reads another log.
- In dynamic routing's shadow log (`dynamic-shadow.jsonl`) every record
  carries `classifierOther`: the mode that is not in effect, its verdict
  and its score, next to `complexity`, the verdict that was used.

Whether a different rating is a better one is a question for the replay
tool (`aipp replay-eval`), which costs money and needs an approved amount.

## Settings

All under `routing.classifier`.

| Key                                | Default                             | Meaning                                                                                                                                                                                                                              |
| ---------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mode`                             | `"keywords"`                        | `keywords` or `structural`, see above.                                                                                                                                                                                               |
| `thresholds.moderate` / `.complex` | `2` / `4`                           | The score from which a request is `moderate`, and `complex`.                                                                                                                                                                         |
| `keywords`                         | eight English groups                | A list of `{name, pattern, score}`. `pattern` is a regular expression matched against the lower-cased last user message; a group that matches adds its score once. Replace the list for another language; `[]` scores without words. |
| `promptTokenSteps`                 | `500: 1`, `2000: 2`, `5000: 2`      | Steps on the estimated tokens of the scored message. Every step passed adds its score.                                                                                                                                               |
| `contextTokenSteps`                | `20000: 2`, `50000: 3`, `100000: 5` | Steps on the conversation's estimated tokens. The highest step passed counts.                                                                                                                                                        |
| `messageCountSteps`                | `20: 1`, `50: 2`                    | Steps on the number of messages. The highest step passed counts.                                                                                                                                                                     |
| `structural.reasoning`             | `2`                                 | Added when the client asked the model to reason (`thinking`, `reasoning.effort`, `reasoning_effort`).                                                                                                                                |
| `structural.attachments`           | `1`                                 | Added when the request carries an image or a document.                                                                                                                                                                               |
| `structural.toolCountSteps`        | `0: 1`                              | Steps on the number of tools offered; the highest passed counts.                                                                                                                                                                     |
| `structural.toolResultSteps`       | `2: 1`, `9: 2`                      | Steps on the number of tool results in the conversation; the highest passed counts.                                                                                                                                                  |

A step is written `{ "above": 20000, "score": 2 }`.

The built-in word groups: code (2), analysis (2), math and logic (2),
several steps (2), architecture (3), writing and building (2),
implementation (2), planning (1). `aipp config show` prints their patterns.

A pattern runs on every routed request. Keep patterns simple: a pattern
with nested repetition can take very long on a long message. The config is
refused when a pattern is not a valid regular expression or is longer than
400 characters.

Tokens are estimated at four characters each, by the estimator the budget
uses; an image or document counts a fixed allowance.

## What the scored message is

The last user message that has text. A user turn that holds only tool
results, or only context the client injected (`<system-reminder>` blocks),
is passed over, so in an agent loop the instruction that started the loop
is scored.

## One gap the classifier cannot close

Dynamic routing asks for a `strong` model for a `moderate` request. No
shipped model is rated `strong`, so such a request can only go to a
`frontier` model, the same as a `complex` one. `aipp doctor` and
`aipp models status` say so. Rating a model `strong` is the owner's
decision (`routing.dynamic.qualityTiers`); see `docs/dynamic-routing.md`.
