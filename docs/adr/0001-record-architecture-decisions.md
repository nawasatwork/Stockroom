# ADR 0001: Record architecture decisions

- **Status:** Accepted
- **Date:** 2026-12-05

## Context

Stockroom is built over several milestones, and many of its choices (how tokens rotate, how tenants are isolated, how stock is reserved) are only defensible if the reasoning behind them is written down. Reasoning that lives only in someone's head or in chat history is lost.

## Decision

Significant decisions are recorded as Architecture Decision Records (ADRs) in `docs/adr/`, one Markdown file per decision, numbered in order: `NNNN-short-title.md`.

A decision is "significant" if it is hard to reverse, affects more than one module, or someone could reasonably ask "why didn't you just…?".

Each ADR has: **Status** (Proposed, Accepted, Superseded by NNNN), **Context**, **Decision**, **Alternatives considered**, **Consequences** (good and bad).

ADRs are not edited after they are accepted, except to update their status. A changed decision gets a new ADR that supersedes the old one, so the history of thinking stays visible.

## Alternatives considered

- **Comments in code.** Good for local "why", but decisions that span modules have no natural home there.
- **A single design document.** Grows into a wall of text where old and new decisions are mixed together.
- **No written decisions.** Fastest now, slowest later.

## Consequences

- Every non-obvious choice has a written answer to "why?", which is also interview preparation.
- Small overhead per decision. Keep ADRs short: one page is plenty.
