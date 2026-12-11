# Arohi Trading Dashboard

A local-first trading dashboard and autonomous worker server built with React, TypeScript, Node.js, and Vite. The project connects to Capital.com market data, presents multi-timeframe charts and analysis, and coordinates AI-assisted entry and trade-management workers with configurable memory, skills, plugins, and indicators.

## Highlights

- React dashboard with live market charts, technical analysis, worker status, and trade views.
- Node.js API and WebSocket server with input validation and persistent local state.
- Capital.com client for market data and optional demo/live account integration.
- Separate OpenAI-compatible endpoints for assistant, workers, memory, and embeddings.
- Worker orchestration, risk gates, trade audit context, and read-only lesson search.
- Extensible indicator, plugin, and skill managers with built-in examples.
- Unit tests for API validation, risk controls, indicator loading, worker behavior, and trade logic.

## Requirements

- Node.js 20 or newer
- npm (or Bun, using the included `bun.lock`)

## Setup

```sh
npm install
cp .env.example .env
```

Fill in the local `.env` file with the endpoints and credentials you choose. The checked-in template contains only empty values. For the web interface and initial checks, leave broker credentials unset; start with a Capital.com demo account before enabling any trading integration.

```sh
npm run lint
npm test
npm run dev
```

The dashboard is served locally at `http://localhost:3000`. For production assets:

```sh
npm run build
npm start
```

## Configuration and data

Configuration is read from `.env`. Local databases, account state, logs, and generated runtime data are not included in the repository. Keep API keys and broker credentials private. The server includes powerful actions, including optional broker trading and Termux shell tools; review configuration and permissions before enabling them. Do not expose a locally configured trading server to an untrusted network.

## Tests and limits

`npm run lint` runs the TypeScript check, `npm test` runs the automated test suite, and `npm run build` produces the Vite client build. External model/broker behavior and device-specific Termux functionality require separate integration testing. AI-generated analysis is not guaranteed to be correct; this software makes no profitability claim and is not investment advice.
