// argsform.js — pure schema-driven helpers for tool_use argument editing.
// No DOM, no locale: app.js builds the controls and the texts; the smoke
// suite loads this exact file under node (vm.runInThisContext) and tests
// the rules directly. One source of truth for what the args editor calls
// valid — deliberately lenient: only an issue the schema actually declares
// (required, a type, an enum, additionalProperties:false) can ever fail.
// oneOf/anyOf/allOf/$ref and absent types are never judged.
(function (g) {
  // what control family a property gets in the form
  const kindOf = (p) => {
    if (!p || typeof p !== 'object') return 'complex';
    if (Array.isArray(p.enum) && p.enum.length) return 'enum';
    switch (p.type) {
      case 'string': return 'string';
      case 'number': case 'integer': return 'number';
      case 'boolean': return 'boolean';
      case 'array': return 'array';
      case 'object': return p.properties ? 'object' : 'complex';
      default: return p.properties ? 'object' : 'complex';
    }
  };

  // short type label shown next to a field name
  const typeName = (p) => {
    if (!p || typeof p !== 'object') return '?';
    if (Array.isArray(p.enum) && p.enum.length) return 'enum';
    if (p.type === 'integer') return 'integer';
    if (p.type === 'array') return `array<${p.items ? typeName(p.items) : '?'}>`;
    if (p.type === 'object') return 'object';
    return p.type || '?';
  };

  // JSON type name of a live value, for mismatch messages
  const gotName = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

  const pathJoin = (prefix, key) => (prefix ? `${prefix}.${key}` : String(key));
  const pathIdx = (prefix, i) => `${prefix || 'args'}[${i}]`;

  // validate one value against one (sub)schema — the recursive core
  const checkValue = (p, v, path, issues) => {
    if (v === undefined) return; // presence is the parent object's job
    if (Array.isArray(p?.enum) && p.enum.length) {
      const hit = p.enum.some((x) => x === v
        || (typeof x === 'number' && typeof v === 'number' && String(x) === String(v)));
      if (!hit) issues.push({ path, kind: 'enum', opts: p.enum, blocked: true });
      return;
    }
    switch (p?.type) {
      case 'string':
        if (typeof v !== 'string') issues.push({ path, kind: 'type', want: 'string', got: gotName(v), blocked: true });
        return;
      case 'number':
        if (typeof v !== 'number' || !Number.isFinite(v)) issues.push({ path, kind: 'type', want: 'number', got: gotName(v), blocked: true });
        return;
      case 'integer':
        if (typeof v !== 'number' || !Number.isInteger(v)) issues.push({ path, kind: 'type', want: 'integer', got: gotName(v), blocked: true });
        return;
      case 'boolean':
        if (typeof v !== 'boolean') issues.push({ path, kind: 'type', want: 'boolean', got: gotName(v), blocked: true });
        return;
      case 'array': {
        if (!Array.isArray(v)) { issues.push({ path, kind: 'type', want: 'array', got: gotName(v), blocked: true }); return; }
        if (p.items && typeof p.items === 'object') {
          for (let i = 0; i < v.length; i++) checkValue(p.items, v[i], pathIdx(path, i), issues);
        }
        return;
      }
      case 'object': {
        if (typeof v !== 'object' || v === null || Array.isArray(v)) {
          issues.push({ path, kind: 'type', want: 'object', got: gotName(v), blocked: true });
          return;
        }
        if (p.properties) checkObject(p, v, path, issues);
        return;
      }
      default:
        return; // no usable type and no enum: nothing to check
    }
  };

  const checkObject = (schema, obj, prefix, issues) => {
    const props = schema.properties || {};
    const req = schema.required || [];
    const noExtra = schema.additionalProperties === false;
    for (const k of req) {
      if (obj[k] === undefined) issues.push({ path: pathJoin(prefix, k), kind: 'required', blocked: true });
    }
    for (const [k, p] of Object.entries(props)) checkValue(p, obj[k], pathJoin(prefix, k), issues);
    for (const k of Object.keys(obj)) {
      if (k in props) continue;
      // extra key: a warning unless the schema explicitly forbids it
      issues.push({ path: pathJoin(prefix, k), kind: 'extra', blocked: noExtra });
    }
  };

  // validate a tool's args object against its parameters schema.
  // Returns [] when the schema is satisfied (or when the schema declares
  // nothing checkable). args '' / undefined / null are treated as {}.
  const validate = (schema, args) => {
    const issues = [];
    let obj = args;
    if (obj === undefined || obj === null || obj === '') obj = {};
    if (typeof obj !== 'object' || Array.isArray(obj)) {
      issues.push({ path: '', kind: 'type', want: 'object', got: gotName(obj), blocked: true });
      return issues;
    }
    if (schema && typeof schema === 'object') checkObject(schema, obj, '', issues);
    return issues;
  };

  // property-level defaults, for prefilling a fresh form after a tool pick
  const defaults = (schema) => {
    const out = {};
    for (const [k, p] of Object.entries(schema?.properties || {})) {
      if (p && typeof p === 'object' && p.default !== undefined) {
        try { out[k] = JSON.parse(JSON.stringify(p.default)); } catch { /* non-JSON default: skip */ }
      }
    }
    return out;
  };

  // can a control of this kind hold the current value? (otherwise the UI
  // falls back to a raw-JSON editor for that field)
  const holds = (kind, v) => {
    if (v === undefined) return true;
    switch (kind) {
      case 'string': return typeof v === 'string';
      case 'number': return typeof v === 'number' && Number.isFinite(v);
      case 'boolean': return typeof v === 'boolean';
      case 'enum': return true; // out-of-enum values stay visible via validation
      case 'array': return Array.isArray(v);
      case 'object': return typeof v === 'object' && v !== null && !Array.isArray(v);
      default: return false;
    }
  };

  const firstBlocking = (issues) => (issues || []).find((i) => i.blocked) || null;

  g.ArgsForm = { kindOf, typeName, gotName, validate, defaults, holds, firstBlocking, pathJoin, pathIdx };
})(typeof window !== 'undefined' ? window : globalThis);
