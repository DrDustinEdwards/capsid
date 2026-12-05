---
paths:
  - "docs/backups.md"
  - "src/backup.ts"
  - "scripts/dump-invariants.ts"
  - ".github/workflows/**"
---

# Restore

Follow the per-table procedure in `docs/backups.md`: import `documents` first. The weekly `restore-rehearsal.yml` runs d1-dump's drill (`npx d1-dump drill`) plus `scripts/dump-invariants.ts`; it restores into a local SQLite file with no Cloudflare credential (test/workflow-policy.test.ts holds that). The drill against a real D1 database is run by hand, quarterly.
