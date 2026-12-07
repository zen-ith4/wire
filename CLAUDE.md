# Doc rules

(a) After touching `public/js/crypto/`, `controllers/groups*`, `services/group*` or `middleware/`, run `npm run test:docs`.

(b) Update `docs/SECURITY_CLAIMS.md` and the skill in `.claude/skills/group-e2ee-sender-keys/` in the same commit.

(c) Never state a guarantee without a named test; cite file + symbol or file + test title, never line numbers. A constant repeated in a doc goes in `docs/facts.json`.

Optional: `git config core.hooksPath scripts/hooks` runs the doc checks before each commit.
