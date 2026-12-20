// scan-dom-null.mjs — find native DOM insert calls whose arguments can be
// null/undefined. The project's el() skips null children; the browser's own
// append()/replaceChildren()/before()/after() stringify null into a text node
// reading "null" (the same bug family as passing an array where children were
// expected and getting "[object HTMLDivElement]").
//
// Used two ways:
//   - imported by test/smoke.mjs: scan(appJsText).risky must stay empty
//   - CLI sweep: node test/scan-dom-null.mjs public/app.js
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export function scan(src) {
  const RE = /\.(append|prepend|replaceChildren|before|after|replaceWith|insertBefore|appendChild)\(/g;
  const lineOf = (i) => src.slice(0, i).split('\n').length;

  // Top-level arguments of the call whose '(' is at src[open].
  function callArgs(open) {
    const args = [];
    let argStart = open + 1;
    // frames: code (with bracket depth) | quote | template | line comment | block comment | regex
    const stack = [{ kind: 'code', depth: 1 }];
    let i = open + 1;
    while (i < src.length) {
      const c = src[i];
      const f = stack[stack.length - 1];
      if (f.kind === 'code') {
        if (c === "'" || c === '"') { stack.push({ kind: 'quote', q: c }); i++; continue; }
        if (c === '`') { stack.push({ kind: 'template' }); i++; continue; }
        if (c === '/' && src[i + 1] === '/') { stack.push({ kind: 'lcomment' }); i += 2; continue; }
        if (c === '/' && src[i + 1] === '*') { stack.push({ kind: 'bcomment' }); i += 2; continue; }
        if (c === '/') {
          const prev = src.slice(0, i).replace(/\s+$/, '').slice(-1);
          const word = src.slice(0, i).replace(/\s+$/, '').match(/return$/);
          if (/[,(=:[!&|?{};\n]/.test(prev) || word) { stack.push({ kind: 'regex', cls: false }); i++; continue; }
        }
        if ('([{'.includes(c)) { f.depth++; i++; continue; }
        if (')]}'.includes(c)) {
          f.depth--;
          if (f.depth === 0) {
            if (c === ')') { args.push(src.slice(argStart, i)); return { args, close: i }; }
            stack.pop(); i++; continue; // '}' closing a ${ … } frame: back to the template
          }
          i++; continue;
        }
        if (c === ',' && f.depth === 1) { args.push(src.slice(argStart, i)); argStart = i + 1; i++; continue; }
        i++; continue;
      }
      if (f.kind === 'quote') {
        if (c === '\\') { i += 2; continue; }
        if (c === f.q) { stack.pop(); i++; continue; }
        i++; continue;
      }
      if (f.kind === 'template') {
        if (c === '\\') { i += 2; continue; }
        if (c === '`') { stack.pop(); i++; continue; }
        if (c === '$' && src[i + 1] === '{') { stack.push({ kind: 'code', depth: 1 }); i += 2; continue; }
        i++; continue;
      }
      if (f.kind === 'lcomment') { if (c === '\n') stack.pop(); i++; continue; }
      if (f.kind === 'bcomment') { if (c === '*' && src[i + 1] === '/') { stack.pop(); i += 2; continue; } i++; continue; }
      // regex literal
      if (c === '\\') { i += 2; continue; }
      if (c === '[') { f.cls = true; i++; continue; }
      if (c === ']') { f.cls = false; i++; continue; }
      if (c === '/' && !f.cls) { stack.pop(); i++; continue; }
      i++; continue;
    }
    return { args, close: -1 }; // unterminated: malformed input
  }

  const classify = (raw) => {
    const t = raw.trim();
    if (t === '') return { kind: 'empty', t };
    if (/^(null|undefined|false)$/.test(t)) return { kind: 'literal', t };
    if (/:\s*(null|undefined)\s*$/.test(t)) return { kind: 'conditional-null', t }; // cond ? node : null
    if (/(\|\||\?\?)\s*(null|undefined)\s*$/.test(t)) return { kind: 'fallback-null', t };
    if (/^\.\.\./.test(t)) return { kind: 'spread', t };
    if (/^[A-Za-z_$][\w$.]*$/.test(t)) return { kind: 'identifier', t };
    if (/querySelector|\|\|/.test(t)) return { kind: 'maybe-null', t };
    return { kind: 'expr', t };
  };

  const calls = [];
  RE.lastIndex = 0;
  let m;
  while ((m = RE.exec(src))) {
    const { args, close } = callArgs(m.index + m[0].length - 1);
    calls.push({
      line: lineOf(m.index), method: m[1], close,
      args: args.map((a) => classify(a)),
    });
    if (close > 0) RE.lastIndex = close; // nested calls of the same kind are visited through their own match
  }
  const RISK = new Set(['literal', 'conditional-null', 'fallback-null']);
  const risky = calls.filter((c) => c.args.some((a) => RISK.has(a.kind)));
  const review = calls.filter((c) => !risky.includes(c) && c.args.some((a) => a.kind === 'spread' || a.kind === 'maybe-null' || a.kind === 'identifier'));
  return { calls, risky, review };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = process.argv[2];
  if (!target || !fs.existsSync(target)) {
    console.error('usage: node test/scan-dom-null.mjs <file.js>');
    process.exit(2);
  }
  const src = fs.readFileSync(target, 'utf8');
  const { calls, risky, review } = scan(src);
  console.log(`native insert calls: ${calls.length}`);
  console.log(`\n== RISKY (${risky.length}) ==`);
  for (const c of risky) {
    console.log(`L${c.line} .${c.method}(`);
    for (const a of c.args) console.log(`    [${a.kind}] ${a.t.replace(/\s+/g, ' ').slice(0, 110)}`);
  }
  console.log(`\n== REVIEW (${review.length}) ==`);
  for (const c of review) {
    const kinds = c.args.filter((a) => a.kind !== 'expr').map((a) => `[${a.kind}] ${a.t.replace(/\s+/g, ' ').slice(0, 80)}`);
    console.log(`L${c.line} .${c.method}: ${kinds.join('  |  ')}`);
  }
}
