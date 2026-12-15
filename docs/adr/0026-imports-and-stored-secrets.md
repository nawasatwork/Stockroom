# ADR 0026: Catalogue imports run in checked, resumable chunks; supplier secrets are encrypted

- **Status:** Accepted (2026-12-15); amended the same day: FTP is dropped, see "Amendment"
- **Date:** 2026-12-15
- **Builds on:** [ADR 0016](0016-inventory-and-reservations.md), [ADR 0018](0018-object-storage.md), [ADR 0022](0022-background-jobs.md)

## Context

A shop's catalogue often lives in a spreadsheet, or in a file a supplier leaves on an FTP server. Files have mistakes, are uploaded twice and can be larger than one request should handle. Fetching from FTP also means keeping the supplier's password in a form we can use.

## Decision

**Imports**

1. **Two steps: check, then apply.** The file is first parsed and validated without changing anything. The member sees counts (to create, to update, unchanged, errors) and each error with its row and column, and then confirms. Valid rows can be applied while bad ones are skipped; the report downloads as CSV.
2. **The file goes to object storage** with a presigned upload, like images (ADR 0018). Limits: 5 MB and 5,000 rows. It is deleted after 7 days.
3. **Rows are matched by SKU**, unique per shop and ignoring case. Known SKU: update. New SKU: create. A SKU twice in one file is an error on both rows. Empty cells change nothing. A row is never a deletion.
4. **Work runs in jobs of 100 rows**, each starting the next. An import survives a failed function and continues where it stopped.
5. **Each row is applied once.** Its result is written in the same transaction as its change, under a unique `(importId, row)` index. This matters for stock: the file says "12 on hand", and applying that again after a sale would bring back a sold item. The change goes through the stock ledger with the reason "import", and can't drop below what is reserved.
6. One running import per shop. Importing the same file again later finds nothing to change.

**FTP**

7. **A saved source per shop:** host, port, path, username and password; owners and admins only. "Fetch now" downloads the file and continues as an ordinary import, including the confirmation. Scheduled fetching is a stretch goal.
8. **TLS is the default (FTPS).** Plain FTP sends the password in the clear, so it needs an explicit choice, with a warning.
9. **The host gets the SSRF check of ADR 0024,** and so does the address the server gives for the data connection, which must be the same one.

**Secrets we must be able to read back**

10. FTP passwords, webhook secrets and tokens waiting in an email job are encrypted with **AES-256-GCM** (`node:crypto`). The key is the environment variable `DATA_ENCRYPTION_KEY`; each value has its own random nonce and is bound to its shop and field, so a value copied to another record doesn't decrypt. A key id is stored with it, to allow rotation. They are never returned by the API or logged.
11. Without the key, webhooks and FTP sources are off and reported in `/api/ready`, like other optional features.

## Amendment (2026-12-15)

**FTP sources (7 to 9) are dropped** by the project owner before any of it was built. CSV files cover the need, and the parts worth showing (checking a file, resumable jobs, SSRF rules, encrypted secrets) exist without FTP. `basic-ftp` is not added, and no FTP passwords are stored.

Building the CSV import changed three details of 1 to 6:

- **The file is deleted about two hours after the upload,** not after 7 days. The check copies what it needs into the import's rows.
- **A job works for about 20 seconds, then starts the next,** instead of ending after exactly 100 rows. It means fewer queue messages and the same safety, which comes from the transaction per row.
- **Only what differed at the check is written,** and a check can be confirmed for 24 hours. If the file's stock equalled the shop's at the check, a sale before the confirmation is not undone.

## Alternatives considered

- **Apply directly and report errors afterwards.** Faster for the user, and a wrong column mapping would damage the catalogue before anyone saw it.
- **All or nothing.** One bad row in 5,000 would block the rest, and a transaction that large is against MongoDB's advice.
- **Post the file through the API.** Simple, but takes function time and memory for the upload. The storage route exists already.
- **SFTP instead of FTP.** Better security, and a much heavier client library. FTPS covers the need; SFTP can be added behind the same source.
- **A cloud key service.** The right answer in a company. The ones we know need a card.

## Consequences

- New dependency: `csv-parse` (MIT-licensed, no dependencies of its own).
- Whoever has both the database and the environment can read the secrets. Encryption protects a leaked database or backup.
- Spreadsheets run cells that start with `=`, `+`, `-` or `@` as formulas, so the downloaded report escapes them.
