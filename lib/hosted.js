'use strict';
// Jack Awards hospedado (Vercel): cada pedido lê a partida do banco, aplica as mesmas regras
// do server.js e grava de volta. Não existe programa ligado o tempo todo.
process.env.JACK_EXTERNAL_STORE = '1';
const fs = require('fs');
const path = require('path');
const { core } = require('./game.js');
const { getStore } = require('./store.js');
const translate = require('./translate.js');

const FRESH_MS = 600; // por quanto tempo uma leitura serve para os próximos pedidos desta instância
const MAX_BODY = 140000; // folga para uma foto já reduzida pelo celular
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const L = (pt, en) => ({ pt, en: en || pt });

let cache = null; // { version, json, at }: a partida como texto, para ninguém mexer na cópia do outro
let refreshing = null;
let chain = Promise.resolve();

const parse = (json) => (json ? JSON.parse(json) : core.freshState());

async function snapshot(store) {
  if (cache && Date.now() - cache.at < FRESH_MS) return cache;
  if (!refreshing) {
    refreshing = (async () => {
      try {
        if (cache && (await store.version()) === cache.version) { cache.at = Date.now(); return cache; }
        const got = await store.read();
        cache = { version: got.version, json: got.json, at: Date.now() };
        return cache;
      } finally { refreshing = null; }
    })();
  }
  return refreshing;
}

// Mudanças entram uma de cada vez nesta instância e só gravam se ninguém gravou antes;
// se outra instância gravou no meio, lê de novo e refaz.
function mutate(store, fn) {
  const run = chain.then(() => attempt(store, fn));
  chain = run.catch(() => {});
  return run;
}
async function attempt(store, fn) {
  for (let i = 0; i < 8; i += 1) {
    const got = await store.read();
    core.setState(parse(got.json));
    core.tick();
    const result = fn(); // se der erro de regra, nada é gravado
    const trash = core.takePhotoTrash();
    if (!core.isDirty() && got.json) {
      cache = { version: got.version, json: got.json, at: Date.now() };
      return result;
    }
    const json = JSON.stringify(core.getState());
    const backup = core.takeBackup();
    const next = String((Number(got.version) || 0) + 1);
    if (await store.cas(got.version, json, next)) {
      cache = { version: next, json, at: Date.now() };
      if (backup) await store.backup(backup).catch(() => {});
      for (const key of trash) await store.delBlob(key).catch(() => {});
      return result;
    }
    await sleep(10 + Math.random() * 30 * (i + 1));
  }
  throw new Error('Muita gente gravando ao mesmo tempo.');
}

function reply(code, body) {
  return new Response(JSON.stringify(body), {
    status: code,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

// Páginas que a função entrega quando o Vercel manda o site inteiro para cá.
const PAGES = { '/': 'index.html', '/tv': 'tv.html', '/admin': 'admin.html' };
function page(where) {
  const file = PAGES[where];
  if (!file) return null;
  try {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', file));
    return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' } });
  } catch (e) {
    return new Response(null, { status: 302, headers: { Location: `/${file}` } }); // o arquivo em si é servido pelo Vercel
  }
}

// q = { method, url (URL), headers (minúsculas), body (objeto já lido, ou null se veio quebrado) }
async function handle(q) {
  const { url, headers } = q;
  // O vercel.json manda /api/qualquer-coisa para cá com ?__route=qualquer-coisa.
  const routed = url.searchParams.get('__route');
  url.searchParams.delete('__route');
  const where = routed != null ? `/api/${routed}` : url.pathname.replace(/\/+$/, '') || '/';
  if (q.method === 'GET' && !where.startsWith('/api')) {
    return page(where) || reply(404, { error: L('Não encontrado.', 'Not found.') });
  }
  const origin = `${headers['x-forwarded-proto'] || url.protocol.replace(':', '')}://${headers['x-forwarded-host'] || headers.host || url.host}`;
  const store = getStore();

  if (where === '/api/health') {
    // Diz o que falta, sem mostrar nenhum segredo.
    let responde = false;
    if (store.ready) {
      try { await store.version(); responde = true; } catch (e) { responde = e.storePt || 'O banco não respondeu.'; console.error(e); }
    } else responde = store.falta ? `Falta a variável ${store.falta} no Vercel.` : 'Nenhum banco conectado ao projeto.';
    const pinOk = core.hasPin();
    return reply(200, { ok: responde === true && pinOk, banco: store.kind, bancoResponde: responde, senhaDoPainel: pinOk ? 'definida' : 'falta JACK_PIN' });
  }
  if (!store.ready) {
    return reply(503, { error: L(
      'Falta ligar o banco: no Vercel, abra o projeto, vá em Storage, conecte um banco (Supabase ou Upstash Redis) e publique de novo.',
      'The game database is not connected yet. Ask the host.') });
  }
  if (q.body === null) return reply(400, { error: L('Pedido inválido.', 'Bad request.') });
  const body = q.body && typeof q.body === 'object' ? q.body : {};

  const r = { method: q.method, path: where, query: url.searchParams, headers, body, ip: '' };
  const exec = () => { core.setPublicUrl(origin); return core.route(r); };

  // Fotos: a imagem fica numa linha própria do banco, fora da partida.
  const photoGet = q.method === 'GET' && /^\/api\/photo\/(p[a-z0-9]{1,8}-\d{1,5})$/.exec(where);
  if (photoGet) {
    try {
      const b64 = await store.getBlob(photoGet[1]);
      if (!b64) return reply(404, { error: L('Foto não encontrada.', 'Photo not found.') });
      // O número da foto nunca é reaproveitado, então o navegador pode guardar pra sempre.
      return new Response(Buffer.from(b64, 'base64'), { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=31536000, immutable' } });
    } catch (e) {
      console.error(e);
      return reply(503, { error: L('Não deu pra buscar a foto.', "Couldn't load the photo.") });
    }
  }
  // Música do jogo: cada pedaço fica numa linha própria do banco, como as fotos.
  const musicGet = q.method === 'GET' && /^\/api\/music\/(\d{6,15})\/(\d{1,2})$/.exec(where);
  if (musicGet) {
    try {
      const b64 = await store.getBlob(`musica-${musicGet[1]}-${musicGet[2]}`);
      if (!b64) return reply(404, { error: L('Música não encontrada.', 'Music not found.') });
      return new Response(Buffer.from(b64, 'base64'), { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, max-age=31536000, immutable' } });
    } catch (e) {
      console.error(e);
      return reply(503, { error: L('Não deu pra buscar a música.', "Couldn't load the music.") });
    }
  }
  if (q.method === 'POST' && where === '/api/music') {
    try {
      const snap = await snapshot(store);
      core.setState(parse(snap.json));
      const c = core.musicCheck(r);
      if (c.deny) return reply(c.deny.code, c.deny.body);
      await store.putBlob(c.key, c.buf.toString('base64')); // guarda o pedaço antes de a música valer
    } catch (e) {
      const known = core.errorReply(e);
      if (known) return reply(known.code, known.body);
      console.error(e);
      return reply(503, { error: L(e.storePt || 'Não deu pra guardar a música. Tente de novo.', "Couldn't save the music. Try again.") });
    }
  }
  if (q.method === 'POST' && where === '/api/photo') {
    try {
      const snap = await snapshot(store);
      core.setState(parse(snap.json));
      const c = core.photoCheck(r); // de quem é, se a imagem serve e que número recebe
      if (c.deny) return reply(c.deny.code, c.deny.body);
      await store.putBlob(c.key, c.buf.toString('base64')); // guarda a imagem antes de anunciar que ela existe
      r.photoN = c.n;
    } catch (e) {
      const known = core.errorReply(e);
      if (known) return reply(known.code, known.body);
      console.error(e);
      return reply(503, { error: L(e.storePt || 'Não deu pra guardar a foto. Tente de novo.', "Couldn't save the photo. Try again.") });
    }
  }

  // Tradutor automático: preenche o inglês que falta antes de aplicar a regra.
  if (q.method === 'POST' && translate.needs(where, body)) {
    try {
      const snap = await snapshot(store);
      if (snap.json) core.setState(parse(snap.json));
      const hints = snap.json ? core.translateHints(headers['x-token']) : { enabled: true, lang: 'pt' };
      await translate.fill(where, body, hints);
    } catch (e) { console.error(e); } // sem tradução o jogo segue
  }

  let result;
  try {
    if (q.method === 'GET') {
      const snap = await snapshot(store);
      if (!snap.json) result = await mutate(store, exec); // primeira vez: cria a partida
      else {
        core.setState(parse(snap.json));
        result = core.due() ? await mutate(store, exec) : exec();
        // Algumas telas sorteiam algo ao abrir (cartela do bingo, dupla do Mata-Mata): aí precisa gravar.
        if (core.isDirty()) result = await mutate(store, exec);
      }
    } else {
      result = await mutate(store, exec);
    }
  } catch (e) {
    const known = core.errorReply(e);
    if (known) return reply(known.code, known.body);
    console.error(e);
    if (e && e.storePt) return reply(503, { error: L(e.storePt, 'The game database is not ready yet. Ask the host.') });
    return reply(500, { error: L('Erro no servidor. Tente de novo.', 'Server error. Try again.') });
  }

  if (result.qr) {
    return new Response(await core.qrSvg(result.qr), { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' } });
  }
  return reply(result.code, result.body);
}

// Os pedaços da música são maiores que uma foto: só essa rota aceita o tamanho deles.
const bodyLimit = (url) => (/\/api\/music$/.test(url.pathname) || url.searchParams.get('__route') === 'music' ? core.MUSIC_PART + 2000 : MAX_BODY);
function parseBody(text, limit) {
  if (text.length > (limit || MAX_BODY)) return null;
  try { const v = JSON.parse(text || '{}'); return v && typeof v === 'object' ? v : {}; } catch (e) { return null; }
}

// Entrada no formato da web (Request → Response). Usada nos testes.
async function fetchHandler(request) {
  const headers = {};
  request.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  const url = new URL(request.url);
  const body = request.method === 'POST' ? parseBody(await request.text(), bodyLimit(url)) : {};
  return handle({ method: request.method, url, headers, body });
}

// Entrada no formato do Node (req, res). É a que o Vercel chama.
async function readNodeBody(req, limit) {
  let ready;
  try { ready = req.body; } catch (e) { return null; } // o Vercel às vezes já entrega o corpo lido
  if (ready !== undefined && ready !== null) {
    if (Buffer.isBuffer(ready)) return parseBody(ready.toString('utf8'), limit);
    if (typeof ready === 'string') return parseBody(ready, limit);
    if (typeof ready === 'object') return ready;
  }
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) return null;
    chunks.push(c);
  }
  return parseBody(Buffer.concat(chunks).toString('utf8'), limit);
}
async function listener(req, res) {
  try {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers || {})) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
    const url = new URL(req.url || '/', `https://${headers.host || 'localhost'}`);
    const body = req.method === 'POST' ? await readNodeBody(req, bodyLimit(url)) : {};
    const out = await handle({ method: req.method, url, headers, body });
    res.statusCode = out.status;
    out.headers.forEach((v, k) => res.setHeader(k, v));
    res.end(Buffer.from(await out.arrayBuffer()));
  } catch (e) {
    console.error(e);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: L('Erro no servidor. Tente de novo.', 'Server error. Try again.') }));
  }
}

module.exports = { fetch: fetchHandler, listener, _reset() { cache = null; } };
