# Historical engine reference (tests only)

This fixture runs the former synchronous orchestration and Pi adapter in the test
process. The historical tests preserve behavioral assertions and are useful as a
reference, **not as validation of the product path**. Do not use this fixture to
sign off worker isolation, worker lifecycle, production recovery, or the public
`openDokana` API. It belongs in `.test-dist/legacy`, outside the packaged `dist`.

The fixture deliberately reuses the production journal, history reader, tools,
and mail/identity definitions rather than maintaining clones of that logic. Its
`openEngine` opens the old V3 journal mode. The separate
`storage-migration.test.ts` seeds a frozen V3 database, then exercises V4
migration and recovery over the real Storage worker client on a temporary copy.
