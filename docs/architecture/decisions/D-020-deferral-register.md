# D-020: Deferral register: work deferred from PRD v2.3, with revisit triggers

- **Status:** accepted, 2026-12-09
- **Owner decision:** -
- **Tasks:** 42 to 48 (deferred)
- **Relation:** New

## Context

The consensus kept PRD v2.3's heavier machinery out of the first slices, without dropping it. Each deferred item needs an observable trigger, so deferral cannot become silent abandonment.

## Decision

Deferred tasks and their revisit triggers:

| Task | Item                                                     | Revisit when                                                                                                                                                                         |
| ---- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 42   | Transactional scheduler and worker-thread ledger         | Jetson measurement shows p95 admission overhead above 10 ms (PRD section 17 target) or p99 event-loop lag above 50 ms, or interactive work is seen waiting behind background traffic |
| 43   | OTel GenAI export                                        | An operational question Tokemetry cannot answer, or the GenAI conventions reach stable                                                                                               |
| 44   | Benchmark runner, outcomes, policy activate and rollback | A proposed routing-policy change needs evidence of cost per verified task or non-inferiority                                                                                         |
| 45   | LiteLLM / Bifrost / AI SDK migration evaluation          | Task 40 shows AI SDK maintenance savings, or translator upkeep cost spikes                                                                                                           |
| 46   | Registry v2 (capabilities, geography, execution path)    | A second Bedrock target, or an EU-residency requirement                                                                                                                              |
| 47   | Codex ChatGPT-login passthrough                          | The owner wants Codex subscription traffic to flow through aipp                                                                                                                      |
| 48   | Bedrock `previous_response_id` and SigV4 relay           | Task 39 is a go and API-key auth or stateless operation proves insufficient                                                                                                          |

The authoritative trigger text is in each task's details in Task Master; this table summarises it.

## Consequences

- Nothing in this list is dropped; each task stays in Task Master as deferred.
- Reviewing the triggers is part of each milestone review.
