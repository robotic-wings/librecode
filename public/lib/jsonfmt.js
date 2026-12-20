// jsonfmt.js — the one display rule LibreCode needs for tool results (no
// DOM, no locale): deciding what counts as "a JSON result" and re-indenting
// it with the built-in JSON.stringify. Syntax coloring is not done here — it
// is highlight.js (vendored, called from app.js). The smoke suite loads this
// exact file under node.
// Nothing here changes stored data: a tool_result's text is reformatted for
// display only; the message editor and exports keep the raw bytes.
(function (g) {
  // above this many characters of indented JSON the text is shown plain
  // instead of highlighted — the span count would cost more than the color
  const COLOR_MAX = 60000;

  // a shell-style status line before the body: `exit 0`, `exit 1 (output
  // truncated)`. Returns the trimmed body either way; prefix is null when
  // there is no such line (or nothing follows it).
  const split = (raw) => {
    const text = String(raw ?? '');
    const t = text.trim();
    const m = t.match(/^exit \d+(?: \(output truncated\))?\r?\n([\s\S]*)$/);
    if (m && m[1].trim()) {
      return { prefix: m[0].slice(0, m[0].indexOf('\n')).trim(), body: m[1] };
    }
    return { prefix: null, body: t };
  };

  // format(raw) → { json: false, text, length } when the result stays as-is,
  // or { json: true, prefix, indented, length } when it is shown re-indented.
  // Only an object/array body (optionally behind a status line) qualifies: a
  // bare number/string/null reads no better re-indented, and non-JSON output
  // is never touched. length is the displayed size, used for the collapse
  // decision so a body that grew by indenting still folds.
  const format = (raw) => {
    const text = String(raw ?? '');
    const { prefix, body } = split(text);
    let v;
    try { v = JSON.parse(body); } catch { return { json: false, text, length: text.length }; }
    if (v === null || typeof v !== 'object') return { json: false, text, length: text.length };
    const indented = JSON.stringify(v, null, 2);
    return {
      json: true, prefix, indented,
      length: indented.length + (prefix ? prefix.length + 1 : 0),
    };
  };

  g.JsonFmt = { split, format, COLOR_MAX };
})(typeof window !== 'undefined' ? window : globalThis);
