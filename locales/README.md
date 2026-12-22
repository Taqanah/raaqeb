# Message catalogs

One PO file per locale, `ar` and `en`, both complete before merge (ADR-0003). Code carries message ids only; the words live here.

- Every message carries the `#. js-lingui-explicit-id` comment, so Lingui keeps the id as written instead of hashing it.
- An id is snake_case with an area prefix: `monitor_status_down`. The prefixes are listed in `scripts/catalog.ts`.
- Plurals are ICU `{count, plural, ...}` with every category the locale needs: six for Arabic (`zero one two few many other`), two for English (`one other`).
- `bun run catalog` checks both files, writes `message-ids.ts` and compiles the catalogs; `bun run catalog:check` only checks, and the gate runs it. Both then write `fallback.ts` (gitignored): the error notice's three words in each locale, taken from the compiled catalogs, for a document whose own read failed.

To add a message: append its three lines (`#. js-lingui-explicit-id`, `msgid "<area>_<words>"`, `msgstr "<text>"`) and a blank line to both PO files, anywhere in each, then run `bun run catalog`. It refuses an id whose prefix is not an area and lists the areas.

To translate: write each sentence as its own language would say it, not word by word from the other. Keep the word these files already use for a sense, or the Arabic line `CONTEXT.md` gives; for a new one take the word Microsoft, Apple and Mozilla share, else plain words. Then open a pull request that edits the PO file. A translation platform arrives with the third language.
