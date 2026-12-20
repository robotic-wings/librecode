// i18n.js — LibreCode UI localization. No build step: language packs are plain
// JSON in /locales, shared with the server (it localizes API errors from the
// exact same files). Fallback chain: selected language -> en -> the key itself.
// The chosen language persists in localStorage; a fresh browser picks it from
// navigator.languages. The UI language is also sent as Accept-Language on every
// API call so server-side error messages follow the UI language.
/* global document, fetch, localStorage, navigator, window */
window.I18N = (() => {
  const FALLBACK = 'en';
  const LS_KEY = 'librecode.lang';
  // each language names itself in its own script (shown in the selector)
  const LANGUAGES = [
    { id: 'en', label: 'English' },
    { id: 'zh-CN', label: '简体中文' },
  ];
  const packs = new Map(); // id -> { key: text }
  let current = FALLBACK;
  const listeners = [];

  const normalize = (tag) => String(tag || '').trim().toLowerCase();
  const known = (id) => LANGUAGES.some((l) => l.id.toLowerCase() === normalize(id));
  // 'zh', 'zh-cn', 'zh-CN' -> 'zh-CN'; 'en-GB' -> 'en'
  const resolve = (tag) => {
    const t = normalize(tag);
    if (!t) return null;
    const exact = LANGUAGES.find((l) => l.id.toLowerCase() === t);
    if (exact) return exact.id;
    const base = t.split('-')[0];
    const near = LANGUAGES.find((l) => l.id.toLowerCase().startsWith(base + '-'))
      || LANGUAGES.find((l) => l.id.toLowerCase() === base);
    return near ? near.id : null;
  };

  function pickInitial() {
    try {
      const saved = localStorage.getItem(LS_KEY);
      if (saved && known(saved)) return saved;
    } catch { /* private mode etc. */ }
    const nav = [...(navigator.languages || []), navigator.language];
    for (const tag of nav) {
      const hit = resolve(tag);
      if (hit) return hit;
    }
    return FALLBACK;
  }

  async function loadPack(id) {
    try {
      const res = await fetch(`/locales/${id}.json`, { cache: 'no-cache' });
      if (!res.ok) return;
      const pack = await res.json();
      if (pack && typeof pack === 'object') packs.set(id, pack);
    } catch { /* fetch failed: fallback chain covers it */ }
  }

  function interpolate(text, params) {
    if (!params) return text;
    return String(text).replace(/\{(\w+)\}/g, (m, k) => (params[k] != null ? String(params[k]) : m));
  }

  function t(key, params) {
    const pack = packs.get(current) || {};
    const en = packs.get(FALLBACK) || {};
    const text = key in pack ? pack[key] : (key in en ? en[key] : undefined);
    if (text === undefined) return key;
    return interpolate(text, params);
  }

  // static index.html text: data-i18n (textContent), data-i18n-ph (placeholder),
  // data-i18n-title (title). The markup keeps English as the no-JS fallback.
  function applyStatic() {
    document.documentElement.lang = current;
    for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
    for (const node of document.querySelectorAll('[data-i18n-ph]')) node.setAttribute('placeholder', t(node.dataset.i18nPh));
    for (const node of document.querySelectorAll('[data-i18n-title]')) node.setAttribute('title', t(node.dataset.i18nTitle));
  }

  async function init() {
    current = pickInitial();
    await Promise.all(LANGUAGES.map((l) => loadPack(l.id)));
    applyStatic();
    return current;
  }

  function setLang(id) {
    if (!known(id) || id === current) return current;
    current = id;
    try { localStorage.setItem(LS_KEY, id); } catch { /* ignore */ }
    applyStatic();
    for (const fn of listeners) fn(id);
    return current;
  }

  return {
    init,
    t,
    setLang,
    lang: () => current,
    languages: () => LANGUAGES.map((l) => ({ ...l })),
    onChange: (fn) => { listeners.push(fn); },
    applyStatic,
  };
})();
