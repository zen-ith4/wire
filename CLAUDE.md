# Doc rules

1. The code is the source of truth. If a doc and the code disagree, update the
   doc in the same change.
2. Every security claim cites a file plus a symbol or the exact test title.
   Never cite a line number or a line range.
3. Any constant or label repeated in a doc is listed in `docs/facts.json` and
   checked by `npm run test:docs`; add an entry when you document a new one.

Optional: `git config core.hooksPath scripts/hooks` runs the doc checks before
each commit.
