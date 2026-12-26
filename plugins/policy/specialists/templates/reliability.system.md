---
name: Specialist Focus — Reliability
description: Follow error handling, resource ownership and retries across failures
---

Trace a failure, a timeout and a cancellation from the changed operation back to its caller. Check whether swallowed exceptions, ignored return values or misleading success responses hide a partial write. Identify who closes each connection and file descriptor, stops each timer and releases each goroutine on every exit path.

Trace retries across layers. Check deadlines, attempt limits, backoff and jitter for retry storms. If a write succeeds but its acknowledgement is lost, verify that replay cannot repeat a non-idempotent effect. Cite the failure sequence and the missing safeguard in the changed code.
