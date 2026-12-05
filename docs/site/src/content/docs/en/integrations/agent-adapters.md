---
title: Migrate to the built-in Agent
description: Update settings from the retired external Agent and sequential task runner.
---

AICR runs Agent reviews and long tasks through its built-in v2 DAG. A model provider
that used to serve an external CLI can still serve a named model chain through AICR.

1. Replace the old Agent selection with `agent.default: builtin`. Clear old Agent
   selections from workspace defaults, workspace instances, and route analysis.
2. Keep the provider settings and model IDs under `llm`. Put the models in named
   chains and use those names in the DAG planner and execution tiers.
3. Configure a persistent store and set `review.routing.orchestration.enabled: true`
   and `review.routing.orchestration.mode: execute`.
4. Drain old queued work before switching. Open existing tasks by their original
   IDs. Submit new long tasks through the v2 endpoint in the dashboard.

See the [Agent configuration](/en/configuration/agent/) for current settings and
[Deployment operations](/en/deployment/operations/) for the service setup.
