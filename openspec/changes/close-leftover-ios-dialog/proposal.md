# Proposal

## Why

A system dialog left open on an iOS simulator, such as a permission prompt a stopped test never answered, keeps the XCTest runner from starting: it gives up after 30 s with "Failed to background test runner". Every later run on that simulator then failed after a minute, with an error that named no cause, until someone answered the dialog or restarted SpringBoard.

## What Changes

- A simulator's driver that is blocked this way closes the dialog by restarting SpringBoard and starts again.
- iOS stores the unanswered permission as denied when that happens. The driver puts it back to "not asked", or warns when it cannot.
- The first start attempt gets 35 s of the default 60 s budget instead of 30 s, so it sees why the runner gave up.
- On a real device, which has no such command, the error says to answer the dialog.

## Impact

- `packages/devices`. A start on a simulator with a dialog open takes about 40 s; others are as before.
