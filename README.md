# Kontia — Backend

[![CI](https://github.com/TomasLlera/Contability-app-back/actions/workflows/ci.yml/badge.svg)](https://github.com/TomasLlera/Contability-app-back/actions/workflows/ci.yml)

> **Resumen en español.** Kontia es una app de gestión contable para comercios: proveedores y sus facturas, pagos, caja diaria con varios bancos, IVA, ventas y tarjetas, stock y reportes en Excel. Este repositorio es la API (Node.js, Express y MongoDB). Hoy la usan dos comercios reales, cada uno con su propia instancia. Tiene 530 tests automáticos y un CI que corre lint, formato y tests en cada pull request.

Kontia is the REST API behind an accounting and cash-management app for small retail businesses. It is in daily use by two businesses, each running its own instance (backend + database).

<!-- SCREENSHOTS: add 2–3 images or a GIF here (Caja del Día, a supplier ledger, the IVA summary). Use demo data only. -->

## The problem

A small shop usually tracks supplier invoices in one spreadsheet, the cash register in another, and taxes in a third. Payments get recorded twice or not at all, nobody knows what is due this week, and closing the month means reconciling everything by hand.

Kontia keeps one source of truth: each supplier account (_subrubro_) holds its invoices and payments, and the daily cash register (_Caja del Día_) is kept in sync with it automatically. A payment made from either side shows up in both, in the right bank, on the day it really happened.

## Features

- **Supplier ledgers** — invoices, payments, credit notes and adjustments per account; a payment is applied to the oldest open invoices first (FIFO); custom fields per category; search; Excel import with duplicate detection, and Excel export.
- **Due dates** — computed from each account's rule (N days after the invoice, a weekday, or a day of the month); upcoming payments can be paid early from the cash register.
- **Receivables** — accounts of type _deuda_ for money owed to the business.
- **Daily cash register** — income, expenses and pending items per day; confirming a pending item records the payment in its ledger (with optional discount → credit note, or a partial amount); opening balance, charts and an integrity check between cash register and ledgers.
- **Multiple banks** — every transfer belongs to a bank, a bank balance per day, and transfers between own banks that never count as income or expense.
- **Running totals** (_sumatorias_) — accounts that only accumulate amounts by concept (e.g. owner withdrawals), optionally mirrored in the cash register.
- **IVA (VAT)** — purchases imported from the tax authority's Excel export (with dedup), sales, credits and manual adjustments; monthly summary exported to Excel and PDF.
- **Sales & card register** — daily system sales (receipt vs. invoiced, 21% VAT), card payments by type and employee, and an invoiced-vs-cards comparison.
- **Reminders** — scheduled pop-ups per user with checklists, complete/postpone actions and history.
- **Stock** — products, bulk price updates, stock movements, low-stock alerts, Excel import/export and charts.
- **Reports** — monthly Excel workbooks for accounts, cash register, system sales and cards (formatted currency, colors and in-cell data bars).
- **Exchange rates** — cached USD quotes from a public API.
- **Due-date email** — the list of upcoming and overdue invoices, sent on demand to the configured address.
- **Users & audit** — roles `superadmin`, `admin` and `viewer`; every mutation is stored with user, IP and before/after diff (passwords and tokens redacted).
- **Backup** — ZIP export with one JSON file per collection, and a validated import (superadmin only, no passwords).

## Stack

| Piece | Why |
| --- | --- |
| **Node.js + Express** | Small, well-known HTTP layer; middleware fits auth, roles and audit. |
| **MongoDB + Mongoose** | Flexible documents for per-category custom fields; schemas, indexes and validation in one place. |
| **JWT + bcryptjs** | Stateless sessions (7 days) with a token version to revoke them; hashed passwords. |
| **helmet + express-rate-limit** | Secure headers and a login limit of 15 attempts per 15 minutes. |
| **pino** | Structured JSON logs with sensitive fields redacted. |
| **ExcelJS, xlsx, pdfkit** | The businesses live in Excel: import their files and give reports back in the same format. |
| **Resend** | Email with the list of upcoming and overdue invoices, sent on demand. |
| **Jest + supertest + mongodb-memory-server** | API tests over real HTTP against a throwaway in-memory MongoDB. |
| **ESLint + Prettier + GitHub Actions** | The same checks locally and on every pull request. |

## Architecture

Requests go through a fixed middleware chain — security headers, CORS, JWT authentication (the user's role and active status are checked against the database, so a deactivated user loses access right away), a role guard and an audit decorator — before reaching one router per resource (21 route files, 161 endpoints plus a public health check). Business rules live in a data-access/service module (`db.js`) over 29 Mongoose models. Writes that can be retried use idempotency keys backed by unique indexes, and the cash register is a mirror of the supplier ledgers kept consistent by idempotent sync functions. The layers, patterns, the full path of a payment, design decisions and known technical debt are in **[docs/ARQUITECTURA.md](docs/ARQUITECTURA.md)** (in Spanish).

## Running it locally

**Requirements:** Node.js 20.19 or later and a MongoDB instance (local or Atlas).

```bash
git clone https://github.com/TomasLlera/Contability-app-back.git
cd Contability-app-back
npm install
cp .env.example .env   # fill in MONGODB_URI and JWT_SECRET (32+ characters)
npm run dev            # http://localhost:3001 — try GET /api/health
```

On the first login, if the database has no users, a `superadmin` is created from `ADMIN_USER` / `ADMIN_PASSWORD`. All variables are documented in [`.env.example`](.env.example).

| Script | What it does |
| --- | --- |
| `npm run dev` | Server with auto-reload (nodemon). |
| `npm start` | Server (production). |
| `npm test` | Full test suite against an in-memory MongoDB. |
| `npm run coverage` | Tests with a coverage report. |
| `npm run lint` | ESLint. |
| `npm run format` / `format:check` | Prettier write / check. |
| `npm run new-tenant -- <name>` | Prints the secrets for a new business instance (touches no database). |
| `npm run backup` / `restore` | Dump / restore as JSON, with the same collections as the web backup. **They connect to the database in `MONGODB_URI`, and the file includes users with their password hashes: never share it.** |
| `npm run migrar-bancos -- --dry-run` | Multi-bank migration report (without `--dry-run` it applies it; idempotent). |

## Tests and quality

- **530 tests in 38 files**, all passing. They hit the API over HTTP (status codes, permissions, validation) and cover money and dates: payment allocation, cash-register sync, partial payments, VAT, imports, backup and restore.
- **Coverage:** 80.5% of lines, 76.3% of statements, 76% of functions, 61.8% of branches.
- **ESLint:** 0 errors. Functions with cyclomatic complexity above 25 are reported as warnings (20 today) and tracked as technical debt.
- **Prettier** formatting, checked in CI.
- **CI:** the `verificar` job runs install, lint, format check and tests on every pull request and every push to `main`, which is protected: changes reach it only through pull requests.
- Tests never read the real `.env`: environment variables are fixed in `tests/env.js` and `dotenv` is stubbed.

## Author

**Tomás Llera** — [GitHub: TomasLlera](https://github.com/TomasLlera) · [LinkedIn: tomas-llera](https://www.linkedin.com/in/tomas-llera)
