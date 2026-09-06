---
title: Rate limiting strategies
tags: [backend, algorithms]
---

# Rate limiting strategies

Token bucket allows bursts; sliding window log is exact but costs memory.
See [[Redis notes]] for a distributed version and [[projects/API gateway]].

## Token bucket

Refill lazily from elapsed time. No timers.

## Sliding window

Keep timestamps, evict old ones.
