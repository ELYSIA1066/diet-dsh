const schemaMaps = new Set(['properties', '$defs', 'definitions', 'patternProperties', 'dependentSchemas'])
const schemaLists = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems'])
const schemaChildren = new Set(['items', 'additionalProperties', 'contains', 'not', 'if', 'then', 'else', 'propertyNames', 'unevaluatedProperties', 'unevaluatedItems'])
const presentationFields = new Set(['title', '$comment', 'examples'])
const routineDescription = /^(?:(?:Existing|New) workspace-relative (?:input|output) path\.|Exact field or column name\.)/u

/** Model-facing projection. The original tool receives and validates the actual arguments. */
export function compactMountedParameters(schema) {
  if (!schema || typeof schema !== 'object') return schema
  if (Array.isArray(schema)) return schema.map(compactMountedParameters)
  const fields = []
  for (const [key, value] of Object.entries(schema)) {
    if (presentationFields.has(key) || key === 'minLength' && value === 1 || key === 'maxLength' && value >= 64) continue
    if (key === 'description' && routineDescription.test(value)) continue
    if (schemaMaps.has(key)) {
      fields.push([key, Object.fromEntries(Object.entries(value).map(([name, child]) => [name, compactMountedParameters(child)]))])
    } else if (schemaLists.has(key) || schemaChildren.has(key)) {
      fields.push([key, compactMountedParameters(value)])
    } else fields.push([key, value])
  }
  return Object.fromEntries(fields)
}
