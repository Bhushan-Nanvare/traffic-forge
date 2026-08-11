<div align="center">

<img src="artifacts/traffic-forge/public/favicon.svg" alt="TrafficForge AI Logo" width="80" height="80" />

# TrafficForge AI

**AI-powered load testing & traffic simulation platform**

Deploy up to 1,000 intelligent virtual agents that simulate real human behavior on any website — no scripting required.

[![CI](https://github.com/your-org/trafficforge/actions/workflows/ci.yml/badge.svg)](https://github.com/your-org/trafficforge/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-brightgreen)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-blue)](https://www.typescriptlang.org)


[Features](#features) · [Architecture](#architecture) · [Quick Start](#quick-start) · [Configuration](#configuration) · [API Reference](#api-reference) · [Deployment](#deployment)

</div>

---

## What is TrafficForge AI?

Traditional load testing tools like JMeter, k6, and Locust require manual scripting and significant setup time. Teams often skip load testing entirely — and then face production outages when real traffic hits.

**TrafficForge AI eliminates that barrier.** Give it a URL, and it automatically:

1. **Scans** the target site — crawls pages, discovers forms, detects app type (e-commerce, SaaS, blog, chat, etc.)
2. **Plans** realistic test scenarios using an LLM tailored to what the app actually does
3. **Executes** hundreds of concurrent virtual agents via HTTP or headless Playwright browsers
4. **Detects** race conditions, sync failures, persistence bugs, and more using heuristic + AI analysis
5. **Reports** root causes and fix suggestions, with PDF export

---

## Features

### 🔍 Site Scanner
- BFS-crawls any URL (up to 30 pages configurable)
- Discovers internal links, forms, and clickable elements
- Auto-detects app type: e-commerce, SaaS, blog, CMS, chat
- Measures real response times and HTTP status codes
- Returns suggested load behaviors based on discovered content

### ⚙️ Flexible Test Configuration
| Option | Range / Values |
|---|---|
| Virtual users (HTTP) | 1 – 1,000 |
| Virtual users (Browser) | 1 – 50 |
| Test duration | Custom (seconds) |
| Ramp-up period | Gradual start to simulate organic growth |
| Test mode | HTTP / Browser / Both |
| Persona | Power User · Casual Browser · Bot-like |
| Shadow mode | Run without polluting analytics |
| Auto-stop | Abort automatically above a target error rate |
| Auth | Optional login credentials for authenticated flows |

### 📡 Live Dashboard (Mission Control)
- Real-time agent activity feed (page visited, status code, response time)
- Live counters: requests/sec, error rate, avg response time, in-flight requests
- 60-point rolling response-time chart over WebSocket
- CPU and heap memory of the test server
- Per-agent view of exactly what each virtual user is doing
- Emergency stop button

### 🤖 Multi-Agent AI Engine
- **Planner Agent** — generates scenario steps from scanner output via LLM
- **Executor Agent** — runs Playwright actions (navigate, click, fill, verify, screenshot)
- **Healer Agent** — auto-repairs broken selectors mid-run
- **Swarm Agent** — coordinates multiple agents for concurrency testing
- Vector clock analysis for detecting race conditions across agents
- Bayesian confidence scoring on detected bugs

### 🐛 Intelligent Bug Detection
Detects bugs that only appear under concurrent load:

| Bug Type | Detection Signal |
|---|---|
| Race condition | Multiple writes to the same target within 100 ms |
| Persistence failure | Write actions returning failed results |
| Real-time sync failure | >10 % of events taking >3 s with multiple agents |
| Cart inconsistency | Final cart count diverges from expected after parallel adds |
| Order violation | Posts/items appear out of chronological order |
| Cross-session staleness | Verify fails after a write from a different agent |

### 📊 Analytics & Reports
- Post-run page traffic heatmap
- P50 / P95 / P99 latency percentiles
- Error breakdown by type (timeout, network, 4xx, 5xx)
- Historical test run table with pass/fail status
- PDF report export with AI-generated root cause analysis

---

## Architecture

```
┌─────────┐    ┌──────────┐    ┌──────────┐    ┌──────────┐    ┌──────────┐
│ Scanner │ -> │ Planner  │ -> │ Executor │ -> │ Detector │ -> │ Reporter │
└─────────┘    └──────────┘    └──────────┘    └──────────┘    └──────────┘
  HTTP            LLM            Playwright      Heuristics        LLM
  Cheerio                        BrowserPool   + Bug Patterns
```

### Monorepo Structure

```
trafficforge/
├── artifacts/
│   ├── api-server/           # Express backend (port 8080)
│   │   └── src/
│   │       ├── features/trafficforge/
│   │       │   ├── engine/   # Core engine: scanner, planner, executor, detector
│   │       │   │   ├── algorithms/   # Bayesian, vector clock, statistics
│   │       │   │   ├── multiAgent/   # Orchestrator, planner, executor, healer agents
│   │       │   │   └── patterns/     # App-specific bug patterns (chat, e-commerce, social)
│   │       │   └── types/    # Shared TypeScript types
│   │       └── shared/llm/   # LLM client abstraction (Anthropic, Groq, Ollama, …)
│   ├── traffic-forge/        # React/Vite frontend (port 5000 dev)
│   │   └── src/features/
│   │       ├── dashboard/    # Live mission control
│   │       ├── agent-monitor/
│   │       ├── analytics/
│   │       ├── bottleneck/
│   │       ├── prediction/
│   │       ├── rca/          # Root cause analysis with causality graph
│   │       ├── reports/
│   │       └── test-config/
│   └── demo-app/             # Simple demo chat app for self-testing
└── lib/
    ├── db/                   # Shared PostgreSQL schema (Drizzle ORM)
    ├── api-spec/             # OpenAPI specification
    └── api-zod/              # Auto-generated Zod validators
```

### Tech Stack

| Layer | Technologies |
|---|---|
| Frontend | React 19, Vite, TypeScript, Tailwind CSS, shadcn/ui, TanStack Query, React Router |
| Backend | Node.js 20, Express, TypeScript, WebSocket (ws), Pino, Cheerio, Playwright |
| Database | PostgreSQL, Drizzle ORM |
| LLM | Anthropic Claude, Groq, Cerebras, OpenRouter, DeepSeek, Ollama (pluggable) |
| Monorepo | pnpm workspaces |
| Testing | Vitest |
| CI/CD | GitHub Actions |
| Deploy | Docker, Render, Railway |

---

## Quick Start

### Prerequisites

- **Node.js** 20+
- **pnpm** 9+
- **PostgreSQL** database

### 1. Clone & Install

```bash
git clone https://github.com/your-org/trafficforge.git
cd trafficforge
pnpm install
```

### 2. Configure Environment

```bash
cp .env.example .env
```

Open `.env` and set at minimum:

```env
DATABASE_URL=postgresql://user:password@localhost:5432/trafficforge

# Choose an LLM provider (Groq is free and fast)
LLM_PROVIDER=groq
GROQ_API_KEY=your_groq_key_here
```

See [LLM Provider Configuration](#llm-provider-configuration) for all supported providers.

### 3. Set Up the Database

```bash
pnpm --filter @workspace/db run db:push
```

### 4. Start Development Servers

```bash
# Terminal 1 — backend (port 8080)
PORT=8080 pnpm --filter @workspace/api-server run dev

# Terminal 2 — frontend (port 5000)
PORT=5000 BASE_PATH=/ pnpm --filter @workspace/traffic-forge run dev
```

Open [http://localhost:5000](http://localhost:5000) and point TrafficForge at any URL.

### One-click Windows start

```bat
start.bat        # development (two ports)
start-prod.bat   # production build + single port
```

---

## Configuration

### Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `DATABASE_URL` | ✅ | — | PostgreSQL connection string |
| `PORT` | ✅ | — | Backend server port |
| `NODE_ENV` | No | `development` | Set to `production` to serve frontend as static files |
| `BASE_PATH` | Dev only | `/` | Vite dev server base path |
| `LOG_LEVEL` | No | `info` | Pino log level |

### LLM Provider Configuration

TrafficForge supports multiple LLM providers. Set `LLM_PROVIDER` to switch; list fallbacks in `LLM_FALLBACK`.

| Provider | Variable | Free Tier | Notes |
|---|---|---|---|
| **Groq** | `GROQ_API_KEY` | ✅ | Llama 3.3 70B — recommended default |
| **Cerebras** | `CEREBRAS_API_KEY` | ✅ | Very fast Llama inference |
| **OpenRouter** | `OPENROUTER_API_KEY` | ✅ (free models) | Many models |
| **DeepSeek** | `DEEPSEEK_API_KEY` | ❌ | ~50× cheaper than Claude |
| **Ollama** | `OLLAMA_HOST` | ✅ local | Fully offline; `ollama pull llama3.1:8b` |

Example `.env` for Groq:

```env
LLM_PROVIDER=groq
LLM_FALLBACK=anthropic,ollama
GROQ_API_KEY=gsk_...
GROQ_MODEL=llama-3.3-70b-versatile
```

Example for fully local / offline:

```env
LLM_PROVIDER=ollama
OLLAMA_HOST=http://localhost:11434
OLLAMA_MODEL=llama3.1:8b
```

---

## Production Build

```bash
# Build frontend + backend
pnpm run build

# Start single production server (serves React build + API on one port)
NODE_ENV=production PORT=8080 pnpm --filter @workspace/api-server run start
```

In production mode, the Express server serves the compiled React frontend as static files. No separate frontend process is needed.

---

## Docker

```bash
# Start everything (backend + frontend + PostgreSQL)
docker compose up --build
```

The `docker-compose.yml` wires up the API server, the frontend build, and a PostgreSQL instance.

---

## Deployment

### Render

A `render.yaml` is included. Create a new Render project, connect your repository, and add these environment variables:

- `DATABASE_URL` (from a Render PostgreSQL instance)
- `GROQ_API_KEY` (or your preferred LLM provider key)

### Railway

A `railway.toml` is included. Push to Railway and set the same variables above.

---

## API Reference

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/health` | Health check |
| `GET` | `/api/active-runs` | List currently running tests |
| `POST` | `/api/scan` | Scan a target URL |
| `POST` | `/api/test-configs` | Create a test configuration |
| `POST` | `/api/test-runs` | Create a test run |
| `GET` | `/api/test-runs` | List all historical test runs |
| `POST` | `/api/test-runs/:id/start` | Start a test run |
| `POST` | `/api/test-runs/:id/stop` | Stop a running test |
| `POST` | `/api/test-runs/:id/cleanup` | Delete a run and its config |
| `WS` | `/ws/live-metrics?runId=` | Live metrics WebSocket stream |

Full OpenAPI spec is in [`lib/api-spec/openapi.yaml`](lib/api-spec/openapi.yaml).

---

## Database Schema

Two primary tables managed by Drizzle ORM:

- **`test_configs`** — stores test settings (URL, agent count, duration, mode, persona, etc.)
- **`test_runs`** — stores test results (status, metrics, detected bugs, timestamps)

Apply or update the schema:

```bash
pnpm --filter @workspace/db run db:push
```

---

## Running Tests

```bash
# Run all unit tests
pnpm --filter @workspace/api-server run test

# Watch mode
pnpm --filter @workspace/api-server run test:watch
```

Tests live in `artifacts/api-server/src/features/trafficforge/engine/__tests__/` and cover the scanner, planner, agent executor, browser engine, bug detector, load engine, and algorithms.

---

## Docs

| Document | Description |
|---|---|
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Component responsibilities and data flow |
| [`docs/AGENT_SYSTEM.md`](docs/AGENT_SYSTEM.md) | Agent roles, action types, browser pool |
| [`docs/INTELLIGENT_TESTING.md`](docs/INTELLIGENT_TESTING.md) | How the AI pipeline works end-to-end |
| [`docs/BUG_PATTERNS.md`](docs/BUG_PATTERNS.md) | All detected bug patterns and triggers |
| [`PRD.md`](PRD.md) | Full product requirements document |

---

## Contributing

1. Fork the repository
2. Create a feature branch: `git checkout -b feat/your-feature`
3. Make your changes and add tests
4. Run `pnpm run lint` and `pnpm run test`
5. Open a pull request against `main`

CI runs automatically on every PR via GitHub Actions.

---
