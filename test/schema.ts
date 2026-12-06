/** The part of JSON Schema the contract's `problem_reported` uses: required, additionalProperties, type, enum, length, pattern. */
export function violations(schema: any, value: any, path = 'payload'): string[] {
  const out: string[] = [];
  if (schema.type === 'object') {
    for (const key of schema.required ?? []) if (!(key in value)) out.push(`${path}.${key} is required`);
    for (const [key, v] of Object.entries(value)) {
      if (!schema.properties?.[key]) out.push(`${path}.${key} is not in the contract`);
      else out.push(...violations(schema.properties[key], v, `${path}.${key}`));
    }
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') return [`${path} is not a string`];
    if (schema.enum && !schema.enum.includes(value)) out.push(`${path} is not one of ${schema.enum.join('/')}`);
    if (schema.minLength && value.length < schema.minLength) out.push(`${path} is too short`);
    if (schema.maxLength && value.length > schema.maxLength) out.push(`${path} is too long`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) out.push(`${path} does not match ${schema.pattern}`);
  }
  return out;
}


