---
"durable-objects-sql-tag": minor
---

`migrate()` records the name of each applied migration and throws `MigrationHistoryMismatchError` when the applied names no longer head the list (a migration renamed, removed, reordered or inserted after a database applied it), instead of applying the rest onto a schema the list no longer describes. A database migrated before names were recorded has its applied migrations trusted and recorded on its next `migrate()`.
