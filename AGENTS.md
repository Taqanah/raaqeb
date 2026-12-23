# Raaqeb

Raaqeb (راقب, "keep watch") is a source-available (FSL-1.1-ALv2), self-hosted, single-tenant monitoring and status page tool for engineers and companies running production systems. One monitor runs on 1 vCPU and 240 MB RAM with no external service. Arabic first (default locale `ar`, RTL). The bar is polish in every detail.

`CONTRIBUTING.md` holds setup, the pull request process and the CLA. This file holds how to write code here. `docs/adr/` holds the decisions, and `CONTEXT.md` the words that mean two things here.

Ambitious ideas, simple systems, software that feels obvious. Find the real constraint, then the smallest model that makes correct behaviour unsurprising. Bun and the platform before a dependency, the standard library before custom code, one line before fifty.

## Before you write code

1. **A feature passes two questions,** answered in its issue: would an engineering team running production systems need it, and is that worth what it adds to each surface (the forms, settings, status page, API, export, docs, both languages)? Another tool having it is no reason.
2. **A fix that needs a new concept, cookie, setting or stored format,** or more than about 150 source lines, is agreed in its issue first. So is adding or removing a dependency, and any change to a URL, a JSON document, an environment variable, a CLI command or the export file.
3. **Find the sibling first.** A new field, label, limit or flag takes its name, type and wording from the closest existing one, which the pull request names. A pull request that adds a helper or a component converts every existing copy, or does not add it.
4. Read the ADRs that touch your area. A change that contradicts one says so in the pull request body.
5. Ask when two readings of the issue would produce different work.

## Layout

One package, no workspaces (ADR-0002). ADR-0007 holds the layout and the import rules; Biome fails the build on a violation, and its message says the right import.

```
src/raaqeb.ts   the raaqeb command: loads what each one needs
src/server.ts   serve and the commands that open the install
src/handler.ts  Start's server entry
src/start.ts    request middleware, CSRF, error logging
src/routes/     TanStack Start file routes: parse, check auth, call one module. A file starting with `-` is shared and is not a route
src/server/     the deep modules, one folder per domain area
src/admin/      admin UI, one folder per feature
src/public/     status page UI
src/shared/     Zod schemas, pure domain rules, i18n, ui primitives, the OpenAPI document
locales/        ar (source) and en message catalogs
website/        public website: its own Vite root and TS program, imports `src/shared/` and nothing else of `src/`
```

- **Direction:** `routes -> server`, `routes -> admin | public -> shared`. This keeps the browser bundle free of server code.
- **Storage is sealed.** Only `server/storage` imports Drizzle or a driver, so the two backends stay swappable.
- **Deep modules.** Each folder under `server/` is a small interface hiding a large implementation: grow the implementation, not the interface. A repository speaks domain words (`monitors.dueAt(now)`), never query-builder terms, and never returns a Drizzle row type.
- **Pure where it can be.** `checks`, `status` and `shared/domain` do no I/O; `now` is a parameter, so tests need no clock.
- **Optional capabilities** are reached only through the registry's dynamic `import()` (ADR-0001).

## Database parity

SQLite and Postgres work under one rule: a feature works on both or on neither.

- `src/server/storage/schema/sqlite.ts` and `postgres.ts` change in the same commit; `schema/parity.test.ts` fails on a difference.
- `bun run db:generate <name>` writes the migration under both `migrations/sqlite/` and `migrations/postgres/`. Hand-write only what the generator cannot: a data step such as a seed row, and `WITHOUT ROWID` on a SQLite head table.
- Columns are the lowest common denominator: JSON as text, timestamps as integer milliseconds (`bigint` on Postgres), booleans as integers, packed blobs as `blob` and `bytea`. Every day boundary is UTC.

## Tests

Anything with logic is written test first (ADR-0008).

- **A bug** starts with its failing test: reproduce the report through the real entry point and commit that test (`test:`) before the fix. "Fixed" means the same test, green.
- **A feature** goes one behaviour at a time: a failing test at the highest seam that reaches the behaviour, then the least code that passes it, then the next behaviour.
- **A test has a named loser:** a user, an operator or a named attacker who loses something real, on a path they can reach, when the behaviour breaks. Without one there is no test.
- **It never asserts how:** no call counts, function identity, driver flags or restated constants. Change the internals and keep the behaviour, and it stays green.
- **Nothing outside a test decides it:** not the real clock's second, hour or zone, not a port it let go, not another test's records.
- **It stops what it starts** (a loop, a server, a poller), and does not replace `Bun.sleep`, `setTimeout` or the clock for the whole process while it awaits real I/O: a Postgres run puts many files into one process, where a loop left running then spins.
- **Its title** is `<situation>: <outcome>`, with its own noun, one behaviour, 100 characters at most.
- A test is never weakened or deleted to reach green. `bun run flip` breaks one line and says whether a test notices.

Tests sit in `<name>.test.ts` beside `<name>.ts`. Integration tests use a real SQLite file in a temp directory. Styling and copy have no tests. Playwright specs in `e2e/` walk every flow an operator or visitor finishes in the browser, each test on records it creates or on an install of its own: `retries: 0`, `expectPath(page, "/...")` never a regex `toHaveURL`, every `expect.poll` awaited, selectors are attributes (`input[name=email]`) never copy.

## The gate

```
bun run gate                    catalog check, lint, typecheck, unit and integration tests on SQLite
docker compose up -d            a local Postgres, Mailpit for the email channel, MySQL, Redis and two MongoDB servers for the database monitors
bun run test:postgres           the same integration files against Postgres, Mailpit, MySQL, Redis and MongoDB; a missing service fails the run; needed when your change reaches a database
bun run e2e:install && bun run e2e    Playwright specs: the full suite once when your work is done, only the spec of your red test while working
```

`bun run fix` formats; formatting is never a review topic. A change an operator or visitor can see or click is done after you have used it in the built app (`bun run build`).

## Forms and their text

- A large form opens on one screen: what it is, what it reaches, who is told. The rest sits under a closed "Advanced" section that opens by itself when it holds a value other than the default.
- A new control names who changes it and why Raaqeb cannot guess it. A picker past seven items has search and groups.
- Every input from outside shows its refusals, and nothing reads as fine before it has worked once.
- A hint stays only where an engineer would otherwise enter a wrong value or lose data: one sentence of at most 80 English characters, at most 3 on a form's first load, and one title per thing. How it works inside goes to the website docs.
- The line under a choice (select, segmented, radio, option cards) is true of the option selected. A switch's line says what turning it on does, or holds in both states. A line under a disabled control says why it is disabled.

## Arabic first

- Default locale `ar`, layout RTL. Use Tailwind logical utilities (`ms-`, `pe-`, `start-`); physical ones (`ml-`, `pr-`) break RTL.
- Every user-visible string crosses `shared/i18n` (ADR-0003); a literal in a component is a bug. `ar` is the source catalog and `en` stays complete. `bun run catalog` regenerates `message-ids.ts` and `fallback.ts` in `locales/`.
- Western digits 0 to 9. Dates follow the calendar setting, Gregorian by default. Machine tokens (URLs, codes, IDs) stay LTR in a monospace font.
- Write the English first and short, then the Arabic as its own sentence, not a copy of the English one. `locales/README.md` says how to choose a word; one you are unsure of goes in the pull request for a native speaker to confirm.

## Code rules

- No `any`. No `as` outside a parse boundary. A `@ts-expect-error` carries a comment naming the upstream issue. Dependencies are exact-pinned.
- **Comments: none by default.** Write one only where a competent reader would otherwise make a wrong change: the reason, subject first, in ordinary and industry words, at most 3 lines of 100 columns.
- Prose in plain words, no em-dashes, no emoji.
- Print an environment variable's name and length, never its value.
- Read `node_modules/` for the installed version of Better Auth or TanStack before asserting how an API behaves; both move fast. `bun run docs:pull` fills a local docs mirror.

## Commits

Conventional Commits (`feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `perf`), subject in the imperative, the body says why. One branch per issue off `main`, named `<number>-<slug>`.

## Gotchas

Check the installed version before relying on one.

- **`createStart()` drops TanStack's default CSRF middleware.** `src/start.ts` re-adds `createCsrfMiddleware`; an end-to-end spec pins it.
- **Server functions return a result object and never throw.** Start's error plugin strips custom properties off `Error` in transit, and in production an uncaught error reaches the client with absolute file paths. Reason codes (ADR-0004) travel in the result.
- **Hydration.** Read state and browser checks in an effect after mount, never in render scope (ADR-0006).
- **Request code reads storage from the request's `RequestContext`,** never from a module-level variable: onboarding swaps the storage while the process runs.
- **A write that changes what a status page shows calls `storage.bump()`,** with its row in `src/server/memo/counter.test.ts`.
- **Better Auth swallows mail transport errors** and still answers success. The email channel reports its own failures.
- **`Bun.password.verify` throws on a malformed hash** instead of returning false.
- **A `$` in an `.env` value is escaped** (`ab\$cd`).
- **Binaries from `node_modules/.bin` run on Bun** through `bunfig.toml` (`[run] bun = true`); without it Vite's node shebang starts Node and every `Bun.*` call dies.
