# Contributing

`main` is protected and every merge redeploys production, so all changes go through a pull request.

## Branches

Branch from an up-to-date `main` and name the branch after the kind of change:

| Prefix      | For                                         | Example                    |
| ----------- | ------------------------------------------- | -------------------------- |
| `feat/`     | New behavior                                | `feat/retenciones-tarjeta` |
| `fix/`      | Bug fixes                                   | `fix/filtro-vencimientos`  |
| `test/`     | Tests only                                  | `test/red-de-seguridad`    |
| `refactor/` | Code changes that keep the behavior         | `refactor/db-caja`         |
| `chore/`    | Tooling, formatting, dependencies, cleanup  | `chore/formato`            |
| `ci/`       | GitHub Actions                              | `ci/cache-mongo`           |
| `docs/`     | Documentation only                          | `docs/arquitectura`        |

One topic per branch and per pull request.

## Commits

[Conventional Commits](https://www.conventionalcommits.org/), with the subject in Spanish and the body explaining **why**:

```
fix(caja): registrar el pago en la fecha real al confirmar

Antes quedaba en el día que se estaba mirando y el saldo del día no cerraba.
```

Types: `feat`, `fix`, `test`, `refactor`, `chore`, `ci`, `docs`. A commit that only reformats goes alone and its hash is added to `.git-blame-ignore-revs`.

## Before opening a pull request

```bash
npm run lint          # 0 errors (complexity warnings are known debt)
npm run format:check  # Prettier
npm test              # the whole suite, in-memory MongoDB
```

- A change in behavior comes with a test that fails before it and passes after it.
- Do not change a test's expectation to make it pass.
- Never run scripts against a real database, and never commit `.env` or files in `backups/`.

## Pull requests

1. Push the branch and open the pull request against `main`.
2. Say what changes, why, and how it was checked (number of tests, manual steps).
3. The `verificar` job (lint, format and tests) must be green.
4. Merge with a **merge commit** (not squash or rebase), so the hashes in `.git-blame-ignore-revs` stay valid.
