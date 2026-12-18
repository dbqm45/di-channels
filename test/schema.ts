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



/**
 * A wider check for a definition of a schema with `$defs` (model-connection): `$ref` within the file, type (one or a
 * list), enum, const, string limits and pattern, integer limits, arrays (items, maxItems, uniqueItems), objects
 * (required, additionalProperties: false) and if/then/else with `not: { required }`. Enough for the contract's answers.
 */
export function defViolations(root: any, def: string, value: unknown): string[] {
  const check = (schema: any, v: any, path: string): string[] => {
    if (schema.$ref) {
      const name = String(schema.$ref).replace('#/$defs/', '');
      return check({ ...root.$defs[name], ...Object.fromEntries(Object.entries(schema).filter(([k]) => k !== '$ref')) }, v, path);
    }
    const out: string[] = [];
    const types: string[] | undefined = schema.type === undefined ? undefined : [schema.type].flat();
    const typeOf = (x: any) => (x === null ? 'null' : Array.isArray(x) ? 'array' : Number.isInteger(x) ? 'integer' : typeof x);
    if (types && !types.some((t) => t === typeOf(v) || (t === 'number' && typeof v === 'number'))) return [`${path} is not ${types.join('/')}`];
    if (schema.enum && !schema.enum.includes(v)) out.push(`${path} is not one of ${schema.enum.join('/')}`);
    if ('const' in schema && schema.const !== v) out.push(`${path} is not ${schema.const}`);
    if (typeof v === 'string') {
      if (schema.minLength !== undefined && v.length < schema.minLength) out.push(`${path} is too short`);
      if (schema.maxLength !== undefined && v.length > schema.maxLength) out.push(`${path} is too long`);
      if (schema.pattern && !new RegExp(schema.pattern).test(v)) out.push(`${path} does not match ${schema.pattern}`);
    }
    if (typeof v === 'number') {
      if (schema.minimum !== undefined && v < schema.minimum) out.push(`${path} is below ${schema.minimum}`);
      if (schema.maximum !== undefined && v > schema.maximum) out.push(`${path} is above ${schema.maximum}`);
    }
    if (Array.isArray(v)) {
      if (schema.maxItems !== undefined && v.length > schema.maxItems) out.push(`${path} has too many items`);
      if (schema.uniqueItems && new Set(v.map((x) => JSON.stringify(x))).size !== v.length) out.push(`${path} repeats an item`);
      if (schema.items) v.forEach((x, i) => out.push(...check(schema.items, x, `${path}[${i}]`)));
    }
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const key of schema.required ?? []) if (!(key in v)) out.push(`${path}.${key} is required`);
      for (const [key, x] of Object.entries(v)) {
        if (schema.properties?.[key]) out.push(...check(schema.properties[key], x, `${path}.${key}`));
        else if (schema.additionalProperties === false) out.push(`${path}.${key} is not in the contract`);
      }
      if (schema.not?.required && schema.not.required.every((k: string) => k in v)) out.push(`${path} may not have ${schema.not.required.join(', ')}`);
    }
    if (schema.if) {
      const branch = check(schema.if, v, path).length === 0 ? schema.then : schema.else;
      if (branch) out.push(...check(branch, v, path));
    }
    return out;
  };
  return check({ $ref: `#/$defs/${def}` }, value, def);
}
