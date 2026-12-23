# Tomato Live

A backend system for real-time food delivery dispatch,
rider tracking, and AI-powered customer support.

## Overview

Tomato Live is designed to coordinate food delivery operations
for a city processing 50,000 orders per day.

The system aims to automate delivery partner assignment,
maintain order consistency under concurrent operations,
and provide customers with real-time delivery visibility.

## Engineering Objectives

- Prevent duplicate order creation.
- Guarantee at most one active rider assignment per order.
- Enforce rider carrying capacity under concurrent dispatch.
- Identify nearby available riders efficiently.
- Support asynchronous dispatch and automatic reassignment.
- Provide real-time location tracking and dynamic delivery ETAs.
- Verify payment notifications securely and idempotently.
- Provide AI-powered customer support grounded in actual order data.

## Development Status

Under active development.

## Author

Kedar Kisan

## Project Context

Developed for India AI Open 2026 — Round 2,
Software Engineer (Backend), Build Track.

## Documentation

| Document | Description |
|---|---|
| [Requirements](docs/requirements.md) | Functional requirements, system invariants and acceptance criteria |
| [Architecture](docs/architecture.md) | High-level design, technology decisions and reliability strategy |