# Good tests

These checks caught mistakes in Falcon. If you replace one, try the new check against the revision before the fix as well.

| Failure | Where to look | Evidence |
| --- | --- | --- |
| Save opened a dialog for a file the user already had open | `scripts/electron-smoke.mjs`, save in place | [PR #226](https://github.com/Wizard780/Falcon/pull/226) |
| The desktop bridge changed without updating its allowlist | `scripts/electron-smoke.mjs`, bridge keys | [PR #190](https://github.com/Wizard780/Falcon/pull/190), [PR #227](https://github.com/Wizard780/Falcon/pull/227) |
| The Home clock called a missing animation API | `home-idle.test.ts`, minute change without Web Animations | [PR #217](https://github.com/Wizard780/Falcon/pull/217) |
| The PDF importer failed on CI's Node 22 | `pdf-import.test.ts`, Verbatim styles | [PR #192](https://github.com/Wizard780/Falcon/pull/192) |
| A one-letter PDF search overflowed the call stack | `pdf-find-many.test.ts`, 200,001 highlights and a second search | [7ea72cce](https://github.com/Wizard780/Falcon/commit/7ea72cce) |
| Moving cards rebuilt the citation pattern. A localized diff walked unchanged text | `card-links.test.ts` and `version-history.test.ts` check work directly | [8882f073](https://github.com/Wizard780/Falcon/commit/8882f073), [e141fa49](https://github.com/Wizard780/Falcon/commit/e141fa49) |
| A timeout appeared as a missing round decision | `debate-decisions.test.ts`, timeout and no-decision rows | [3b93c617](https://github.com/Wizard780/Falcon/commit/3b93c617) |
| Edits around Replace All changed what undo restored | `replace-ranges.test.ts`, including seed 972 of the undo and redo comparison | [4eb38303](https://github.com/Wizard780/Falcon/commit/4eb38303) |
| A tab switch lost a mark or broke redo | `live-tab-switch.test.ts`, switching after an undo | [c500137a](https://github.com/Wizard780/Falcon/commit/c500137a), [2c4c4e9b](https://github.com/Wizard780/Falcon/commit/2c4c4e9b) |
| Other windows received the delivery ID instead of the card ID | `audit-collab-fixes.test.ts`, CR-1 checks what a second window receives | [472e8541](https://github.com/Wizard780/Falcon/commit/472e8541) |
| Missing or delayed messages lost a queued edit on reconnect | `audit-collab-fixes.test.ts`, CR-3 | [472e8541](https://github.com/Wizard780/Falcon/commit/472e8541) |

## Replaying seeds

The default run covers ten three-peer sequences, both fast and slow tab-switch paths, and more than 5,000 comparisons of the incremental card index with a full read. To exercise more sequences locally, run these from the repository root in a POSIX shell.

```sh
LIVE_SEEDS=10 LIVE_LOSSY_SEEDS=1,2,3,4,5,6 npm test -- tests/live-narrow.test.ts
LIVE_SEEDS=12 npm test -- tests/live-tab-switch.test.ts
CARDS_SEEDS=7-9 npm test -- tests/cards.test.ts
```

To reproduce one failure, use `-t` with the reported case name. The generator must also include the seed. For example, `LIVE_SEED_LIST=9 npm test -- tests/live-tab-switch.test.ts` selects just that random sequence alongside the fixed cases.
