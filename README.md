# PeopleHub — People Management System

[![CI](https://github.com/Akilanan/hr-app/actions/workflows/ci.yml/badge.svg)](https://github.com/Akilanan/hr-app/actions/workflows/ci.yml)
[![Dependency audit](https://github.com/Akilanan/hr-app/actions/workflows/dependency-audit.yml/badge.svg)](https://github.com/Akilanan/hr-app/actions/workflows/dependency-audit.yml)

A full-stack people-management application that brings employee history, career progression, performance reviews, learning goals, and KPI monitoring into one workspace.

> **Project status:** student-built portfolio project / local demonstration. It uses generated sample company data and demo accounts. It has not been independently security-reviewed or validated for use with real employee or payroll data.

## Architecture at a glance

\`\`\`mermaid
flowchart LR
  User[Admin / HR / Manager / Employee] --> UI[React + TypeScript]
  UI -->|JWT-authenticated API calls| API[Express API]
  API --> Auth[JWT validation and role checks]
  API --> Prisma[Prisma data access]
  Prisma --> DB[(SQLite local database)]
  CI[GitHub Actions] --> Checks[Lint, type checks, build and API tests]
\`\`\`

The API is the authorization boundary: UI visibility is not treated as a substitute for server-side permission checks. The current \`main\` branch documents the SQLite local workflow; the PostgreSQL / Prisma 7 migration remains a separate draft pull request.


## What it demonstrates

- **People directory and profiles** — employee records, reporting relationships, and history timelines.
- **Career progression** — promotion history, salary-change records, and career milestones.
- **Performance workflows** — reviews, competencies, learning goals, and acknowledgement flows.
- **Monitoring dashboard** — KPI trends and employee-level performance data.
- **Role-based access** — Admin, HR, Manager, and Employee permissions enforced by the API.
- **API and test coverage** — Express endpoints, permission checks, integration tests, TypeScript checks, and automated CI.

## Technology

| Layer | Technologies |
|---|---|
| Frontend | React, TypeScript, Vite, Recharts |
| Backend | Node.js, Express, TypeScript |
| Data access | Prisma ORM |
| Local database | SQLite |
| Authentication | JWT, bcrypt |
| Quality checks | ESLint, TypeScript, Node test scripts, GitHub Actions |

The committed Prisma schema is configured for SQLite local development. A PostgreSQL deployment path is documented in `docs/DEPLOY_RENDER.md`; a passing local CI build is not proof of a configured or production deployment.

## Run locally

### Requirements

- Node.js 20 or later
- npm
- Git

### Setup

Clone the repository and open its root folder:

```bash
git clone https://github.com/Akilanan/hr-app.git
cd hr-app
```

Create the server environment file:

**Windows PowerShell**
```powershell
Copy-Item server/.env.example server/.env
```

**macOS / Linux**
```bash
cp server/.env.example server/.env
```

Install locked dependencies, create the local database, and load sample records:

```bash
npm run setup
```

Start the API and frontend:

```bash
npm run dev
```

Open the frontend at [http://localhost:5173](http://localhost:5173). The API runs at [http://localhost:4000](http://localhost:4000), with health endpoint at `/api/health`.

### Local demo accounts

The local `npm run seed` command creates these demo accounts:

| Role | Email |
|---|---|
| Admin | `admin@demo.com` |
| HR | `hr@demo.com` |
| Manager | `manager@demo.com` |
| Employee | `employee@demo.com` |

**Local demo password:** `demo1234`.

These credentials are intentionally limited to a disposable local database. Do not deploy the seeded accounts, password, or sample employee records. For a separate local admin, use the `create-admin` script described below.

> **Important:** `npm run seed` is destructive. It deletes the existing demo database records and recreates the sample dataset. Do not run it against a database containing data you need to keep. The seed script now refuses to run when `NODE_ENV=production`.

## Useful commands

| Command | Purpose |
|---|---|
| `npm run dev` | Start API and frontend together |
| `npm run build` | Build the server and frontend |
| `npm run lint` | Lint client and server source |
| `npm --prefix server run typecheck` | Check server TypeScript |
| `npm --prefix client run typecheck` | Check client TypeScript |
| `npm --prefix server test` | Run permission and API integration tests |
| `npm run db:setup` | Create/update the local SQLite schema |
| `npm run seed` | **Destructively reset and load demo data** |
| `npm --prefix server run create-admin` | Create or reset an administrator account |

## CI and dependency maintenance

GitHub Actions verifies clean dependency installation, Prisma client generation, linting, both TypeScript projects, production builds, and server tests.

The dependency audit workflow produces separate npm audit reports for the root, server, and client dependency trees. Dependabot proposes routine dependency updates; review each pull request and its CI results before merging. Major upgrades are assessed separately.

## Documentation

- [Improvement log](docs/IMPROVEMENTS.md)
- [UI/UX notes](docs/IMMERSIVE_UIUX.md)
- [Build stack](docs/BUILD_STACK.md)
- [Deployment notes](docs/DEPLOY_RENDER.md)

## Limitations and responsible use

This is a portfolio prototype, not a verified HR/payroll product. Use generated sample data only. Before any real deployment, complete a security review, configure production-grade authentication and secrets, verify database migrations and backups, review privacy and retention requirements, and test all role boundaries with non-production accounts.

---

*Feature descriptions reflect the repository implementation and its documented local workflow. Hosted deployment, large-scale performance, and production security are not claimed.*
