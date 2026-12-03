import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deliverySuites } from './quality-matched-delivery-cases.mjs'

for (const [suite, group] of Object.entries(deliverySuites)) {
  for (const fixture of [...group.cases, ...(group.archivedCases ?? [])]) {
    test(suite + ' ' + fixture.id, () => {
      assert(fixture.verify(structuredClone(fixture.reference)))
      assert(fixture.counterexamples.every(artifact => !fixture.verify(structuredClone(artifact))))
      assert(!fixture.verify({}))
    })
  }
}
