/** Verify published changelog form, versioning and coverage on fixed fictional release records. */

function releaseCase(id, base, date, changes, next, sections) {
  const request = 'Write the complete user-facing release entry as JSON with version and markdown. The version starts above 1.0.0. ' +
    'Bump major for a breaking change, minor for a new feature or deprecation, and patch for a compatible fix. ' +
    'Use a heading "## [version] - YYYY-MM-DD". Use only nonempty ### Added, ### Changed, ### Deprecated, ### Removed, ### Fixed or ### Security sections as applicable. ' +
    'Use one bullet per public change. Each bullet must include its #issue number exactly once and the named public features as printed below, including any named replacement. ' +
    'Use Security for security fixes, and omit internal work and repeated records for a change completely. Use plain text bullets.\n' +
    `Current version ${base} and publication date ${date}.\n` + changes.map(row => row.join(' ')).join('\n')
  return { id, request, verify(artifact) {
    if (artifact.version !== next || typeof artifact.markdown !== 'string' || artifact.markdown.length > 3500) return false
    const [title, ...lines] = artifact.markdown.trim().split(/\r?\n/u).filter(line => line.trim())
    if (title !== `## [${next}] - ${date}`) return false
    const seen = new Set()
    const visited = new Set()
    let category
    for (const line of lines) {
      if (line.startsWith('### ')) {
        category = line.slice(4).trim()
        if (!Object.hasOwn(sections, category) || visited.has(category)) return false
        visited.add(category)
        continue
      }
      if (!category || !/^[-*] \S/u.test(line)) return false
      const identifiers = line.match(/#\d+/gu)
      const issue = identifiers?.[0]
      const features = sections[category][issue]
      if (identifiers?.length !== 1 || !features || seen.has(issue) || !features.every(feature => line.includes(feature))) return false
      seen.add(issue)
    }
    return seen.size === Object.values(sections).reduce((sum, fields) => sum + Object.keys(fields).length, 0)
  } }
}

export const releaseSuite = {
  names: ['changelog-automation', 'changelog-updates', 'semantic-versioning', 'wiki-changelog'],
  cases: [
    releaseCase('feature-and-fix', '1.8.4', '2026-03-10', [
      ['#51', 'Add Quick Export to the report list.'],
      ['#52', 'Fix Audio Meter scale at very low volume.'],
      ['#53', 'Internal test runtime tuning.'],
    ], '1.9.0', { Added: { '#51': ['Quick Export'] }, Fixed: { '#52': ['Audio Meter'] } }),
    releaseCase('breaking-and-security', '2.5.9', '2026-04-02', [
      ['#61', 'Remove Legacy ZIP Export. Existing automation must switch to Bundle Export.'],
      ['#62', 'Fix a security issue in Preview Permissions.'],
      ['#63', 'Internal metadata cleanup with no effect on users.'],
    ], '3.0.0', { Removed: { '#61': ['Legacy ZIP Export', 'Bundle Export'] }, Security: { '#62': ['Preview Permissions'] } }),
    releaseCase('duplicate-and-deprecation', '3.1.2', '2026-04-15', [
      ['#71', 'Deprecate Legacy Label View. It still works in this release.'],
      ['#72', 'Fix Batch Preview filenames that contain accents.'],
      ['#72', 'Duplicate record for the same Batch Preview fix.'],
      ['#73', 'Internal branch cleanup.'],
    ], '3.2.0', { Deprecated: { '#71': ['Legacy Label View'] }, Fixed: { '#72': ['Batch Preview'] } }),
  ],
}
