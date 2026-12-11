---
name: Account Risk Limits
description: >-
  Helps Entry and Manager Workers respect the account's configured trade-count and total-exposure
  limits.
version: 1.0.0
applies_to:
  - entry_worker
  - manager_worker
enabled: false
tags:
  - risk
  - account
  - limits
---

# Account Risk Limits

Use the current account information and the `hardLimits` supplied in the task. These settings are dynamic; never substitute remembered defaults or make up a different limit.

## The two configured hard limits

- `maxConcurrentTrades` is the maximum number of active trades allowed at once. It limits the total count, not the number of trades you should aim to open.
- `maxRiskPercent` is the maximum total account exposure expressed as a percentage of account balance. It is an account-wide cap, not an instruction to risk that full percentage on each trade.

For a proposed entry, account for existing active trades and the remaining room under both limits. The application risk gate calculates position size from the proposed entry, stop loss, account balance, broker value-per-point and dealing constraints. It caps a request to the remaining exposure and blocks it if broker minimum size would exceed the configured cap. Do not claim that a proposed trade is approved until the application accepts it.

A stop loss and size affect estimated exposure. Active trades with unknown risk can prevent a new entry until their risk is known. A trade whose stop has reached or passed its entry may be treated by the application as having no remaining exposure; this is an application calculation, not a promise that loss is impossible.

For an existing position, use the supplied live position and account information to assess its risk. Available Manager actions are HOLD, MOVE_SL_TP, and CLOSE_TRADE. Partial close is unavailable. Do not invent an additional position, exceed the supplied capabilities, or describe an action as completed unless the application confirms it.

These limits are enforced in code as well as described here. This skill does not prescribe a per-trade percentage, a fixed stop distance, a reward-to-risk ratio, a break-even point, or a particular trade-management strategy. If the requested action cannot fit within the current limits or available broker capabilities, do not ask the system to bypass them.
