// filediff.js — pure helpers for the shoes file editor: turn "what the human
// changed" into edit_file tool calls (old_text / new_text pairs), and re-apply
// those pairs locally with the server's edit_file semantics, so generation
// proves its own output before anything is inserted into the turn.
// No DOM, no locale, no imports: diffLines (jsdiff) is passed in by the caller
// — app.js loads it from /vendor/jsdiff, the smoke suite from node_modules,
// both the real library. The smoke suite loads this exact file under node
// (vm.runInThisContext) and tests the rules directly.
(function (g) {
  // non-overlapping occurrence count — the exact thing the server's edit_file
  // checks before writing anything
  const countOccurrences = (hay, needle) => {
    if (!needle) return 0;
    let n = 0;
    let i = 0;
    while ((i = hay.indexOf(needle, i)) !== -1) { n += 1; i += needle.length; }
    return n;
  };

  // apply one edit exactly as the server's edit_file does: refuse unless
  // old_text occurs exactly once, then replace that occurrence
  const applyEdit = (content, oldText, newText) => {
    const n = countOccurrences(content, oldText);
    if (n !== 1) return { ok: false, count: n };
    const i = content.indexOf(oldText);
    return { ok: true, content: content.slice(0, i) + newText + content.slice(i + oldText.length) };
  };

  // apply a whole edit sequence the way a submitted turn would: sequentially,
  // each edit against the file as the previous edits left it
  const applyEdits = (original, edits) => {
    let c = String(original ?? '');
    for (const e of edits || []) {
      const r = applyEdit(c, e.old_text, e.new_text);
      if (!r.ok) return { ok: false, content: c, failed: e };
      c = r.content;
    }
    return { ok: true, content: c };
  };

  // ---- hunk generation ----------------------------------------------------
  // diffLines (jsdiff) returns parts {value, count, added?, removed?}; values
  // hold whole lines byte-exact (trailing newline included, \r preserved, a
  // final line may have no newline). A hunk is one run of removed/added lines
  // plus equal lines on both sides as context. old_text must occur exactly
  // once in the ORIGINAL: context grows until it does. A pure insertion has
  // no removed lines, so its old_text is the surrounding context itself (the
  // anchor the insertion hangs on). Generation ends with a round-trip proof —
  // applying the sequence must rebuild the edited text exactly — else the
  // whole change falls back to one write_file.

  const splitLines = (v) => {
    const out = [];
    let s = String(v);
    let i;
    while ((i = s.indexOf('\n')) !== -1) {
      out.push(s.slice(0, i + 1));
      s = s.slice(i + 1);
    }
    if (s !== '') out.push(s);
    return out;
  };

  const computeEdits = (original, current, diffLines) => {
    const orig = String(original ?? '');
    const cur = String(current ?? '');
    if (orig === cur) return { kind: 'none' };
    if (orig === '') return { kind: 'write', content: cur, reason: 'new file' };
    if (typeof diffLines !== 'function') return { kind: 'write', content: cur, reason: 'no diff engine' };
    const write = (reason) => ({ kind: 'write', content: cur, reason });

    // explode jsdiff parts into single line tokens, keeping their exact bytes
    const tokens = [];
    for (const p of diffLines(orig, cur) || []) {
      for (const text of splitLines(p.value)) {
        tokens.push({ text, added: !!p.added, removed: !!p.removed });
      }
    }

    // hunks: maximal runs of non-equal tokens, with the equal lines around
    // them (in order) as context. Myers output may split one logical change
    // into insert+delete hunks; that is fine — each hunk becomes its own
    // edit, applied and uniqueness-checked in sequence.
    const hunks = [];
    for (let t = 0; t < tokens.length; t++) {
      if (!tokens[t].added && !tokens[t].removed) continue;
      let b = t;
      while (b + 1 < tokens.length && (tokens[b + 1].added || tokens[b + 1].removed)) b++;
      const before = [];
      for (let k = t - 1; k >= 0 && !tokens[k].added && !tokens[k].removed; k--) before.unshift(tokens[k].text);
      const after = [];
      for (let k = b + 1; k < tokens.length && !tokens[k].added && !tokens[k].removed; k++) after.push(tokens[k].text);
      const removed = [];
      const added = [];
      for (let k = t; k <= b; k++) (tokens[k].removed ? removed : added).push(tokens[k].text);
      hunks.push({ before, after, removed, added });
      t = b;
    }

    const edits = [];
    for (const h of hunks) {
      // context sizing: a hunk with removed lines starts with no context
      // (the tightest transcript); a pure insertion needs an anchor, so it
      // starts with one line on each side
      let cb = h.removed.length ? 0 : 1;
      let ca = h.removed.length ? 0 : 1;
      for (;;) {
        const bCtx = h.before.slice(Math.max(0, h.before.length - cb)).join('');
        const aCtx = h.after.slice(0, ca).join('');
        const oldText = bCtx + h.removed.join('') + aCtx;
        const newText = bCtx + h.added.join('') + aCtx;
        if (oldText === '') return write('no anchor line for the insertion');
        if (countOccurrences(orig, oldText) === 1) {
          edits.push({ old_text: oldText, new_text: newText });
          break;
        }
        // not unique yet: grow whichever side still has context to give
        const canB = cb < h.before.length;
        const canA = ca < h.after.length;
        if (!canB && !canA) return write('the edits are not separable into unique replacements');
        if (canB) cb += 1;
        if (canA) ca += 1;
      }
    }

    // round-trip proof: the sequence must rebuild the edited text exactly,
    // the way the server will apply it at submit time
    const proof = applyEdits(orig, edits);
    if (!proof.ok || proof.content !== cur) return write('the edit sequence failed its round-trip check');
    return { kind: 'edit', edits };
  };

  g.FileDiff = { countOccurrences, applyEdit, applyEdits, computeEdits };
})(typeof window !== 'undefined' ? window : globalThis);
