'use strict';
// Tradutor automático: quando alguém escreve um texto sem a versão em inglês, o jogo pede a
// tradução a um serviço gratuito (MyMemory) antes de guardar. Jogador que joga em inglês tem o
// texto traduzido para o português, e o original vira a legenda.
// Se o serviço falhar, demorar ou o limite diário acabar, o texto segue sem tradução.
// Desligar: botão no painel (Configuração) ou variável JACK_TRANSLATE=off.

const ENDPOINT = () => process.env.JACK_TRANSLATE_URL || 'https://api.mymemory.translated.net/get';
const OFF = () => process.env.JACK_TRANSLATE === 'off';
const PER_TEXT_MS = 4000; // espera máxima por texto
const TOTAL_MS = 7000; // espera máxima por pedido, para ninguém ficar travado
const MAX_TEXTS = 60; // por pedido; o resto fica sem tradução
const PARALLEL = 6;

const memo = new Map(); // "par|texto" -> tradução
let quotaUntil = 0; // quando o limite diário acaba, para de tentar por um tempo

const squash = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const hasLetters = (s) => /\p{L}{2,}/u.test(s);
const entities = (s) => s.replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// Devolve a tradução, ou '' quando não deu.
async function one(text, pair, deadline) {
  const src = squash(text);
  if (!src || !hasLetters(src) || src.length > 450) return '';
  const key = `${pair}|${src}`;
  if (memo.has(key)) return memo.get(key);
  if (Date.now() < quotaUntil) return '';
  const left = Math.min(PER_TEXT_MS, deadline - Date.now());
  if (left < 300) return '';
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), left);
  try {
    const url = `${ENDPOINT()}?q=${encodeURIComponent(src)}&langpair=${encodeURIComponent(pair)}`;
    const res = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'jack-awards-server' } });
    if (res.status === 429) { quotaUntil = Date.now() + 10 * 60 * 1000; return ''; }
    if (!res.ok) return '';
    const data = await res.json();
    const got = squash(entities(String((data && data.responseData && data.responseData.translatedText) || '')));
    const limit = Number(data && data.responseStatus) === 429 || /MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID/i.test(got);
    if (limit) { if (/WARNING/i.test(got) || Number(data.responseStatus) === 429) quotaUntil = Date.now() + 10 * 60 * 1000; return ''; }
    if (Number(data && data.responseStatus) !== 200 || !got) return '';
    if (memo.size > 800) memo.clear();
    memo.set(key, got);
    return got;
  } catch (e) {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

async function many(texts, pair) {
  const deadline = Date.now() + TOTAL_MS;
  const out = new Array(texts.length).fill('');
  let next = 0;
  const worker = async () => {
    while (next < texts.length && next < MAX_TEXTS) {
      const i = next; next += 1;
      out[i] = await one(texts[i], pair, deadline);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, texts.length) }, worker));
  return out;
}

// Onde cada ação recebe texto. pairs: [campo em português, campo em inglês].
// lines: campo com várias linhas no formato "português | inglês".
const ADMIN = {
  catAdd: { pairs: [['pt', 'en']], lines: ['options'] },
  catAddMany: { lines: ['text'] },
  catEdit: { pairs: [['pt', 'en']] },
  pollCustom: { pairs: [['pt', 'en']], lines: ['options'] },
  stage: { pairs: [['pt', 'en']] },
  quoteAdd: { pairs: [['text', 'textEn']] },
  content: { lines: ['text'] },
};
const PLAYER = { correio: true, tribunal: true, sabotagem: true };

function spec(where, body) {
  if (!body || typeof body !== 'object' || typeof body.action !== 'string') return null;
  if (where === '/api/admin' && Object.prototype.hasOwnProperty.call(ADMIN, body.action)) return ADMIN[body.action];
  if (where === '/api/act' && Object.prototype.hasOwnProperty.call(PLAYER, body.action)) return { player: true };
  return null;
}

// Tem algo para traduzir neste pedido? (barato: não chama ninguém)
function needs(where, body) {
  if (OFF()) return false;
  const s = spec(where, body);
  if (!s) return false;
  if (s.player) return !!squash(body.text);
  return (s.pairs || []).some(([pt]) => squash(body[pt])) || (s.lines || []).some((f) => squash(body[f]));
}

// Preenche no próprio pedido as traduções que faltam. hints: { enabled, lang } (lang do jogador).
async function fill(where, body, hints) {
  const h = hints || {};
  if (OFF() || h.enabled === false) return;
  const s = spec(where, body);
  if (!s) return;

  if (s.player) {
    const text = squash(body.text);
    if (!text) return;
    if (h.lang === 'en') {
      // Escreveu em inglês: o telão mostra em português e a legenda fica com o original.
      const [pt] = await many([text], 'en-US|pt-BR');
      if (pt && pt.toLowerCase() !== text.toLowerCase()) { body.textEn = text; body.text = pt; }
      else body.textEn = text;
    } else {
      const [en] = await many([text], 'pt-BR|en-US');
      body.textEn = en && en.toLowerCase() !== text.toLowerCase() ? en : '';
    }
    return;
  }

  const jobs = []; // { text, done(tradução) }
  for (const [ptField, enField] of s.pairs || []) {
    const pt = squash(body[ptField]);
    const en = squash(body[enField]);
    if (pt && (!en || en === pt)) jobs.push({ text: pt, done: (t) => { if (t) body[enField] = t; } });
  }
  for (const field of s.lines || []) {
    if (typeof body[field] !== 'string') continue;
    const rows = body[field].split('\n');
    rows.forEach((row, i) => {
      const [pt, en] = row.split('|').map(squash);
      if (pt && (!en || en === pt)) jobs.push({ text: pt, done: (t) => { if (t) rows[i] = `${pt} | ${t.replace(/\|/g, '/')}`; } });
    });
    jobs.push({ text: '', done: () => { body[field] = rows.join('\n'); } });
  }
  const real = jobs.filter((j) => j.text);
  if (real.length) {
    const got = await many(real.map((j) => j.text), 'pt-BR|en-US');
    real.forEach((j, i) => j.done(got[i] && got[i].toLowerCase() !== j.text.toLowerCase() ? got[i] : ''));
  }
  jobs.filter((j) => !j.text).forEach((j) => j.done());
}

module.exports = { needs, fill, _reset() { memo.clear(); quotaUntil = 0; } };
