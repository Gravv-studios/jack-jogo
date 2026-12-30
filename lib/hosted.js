'use strict';
// Jack Awards hospedado (Vercel): cada pedido lê a partida do banco, aplica as mesmas regras
// do server.js e grava de volta. Não existe programa ligado o tempo todo.
process.env.JACK_EXTERNAL_STORE = '1';
const { core } = require('../server.js');
const { getStore } = require('./store.js');

const FRESH_MS = 600; // por quanto tempo uma leitura serve para os próximos pedidos desta instância
const MAX_BODY = 30000;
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

async function handle(request) {
  const url = new URL(request.url);
  // O vercel.json manda /api/qualquer-coisa para cá com ?__route=qualquer-coisa.
  const routed = url.searchParams.get('__route');
  url.searchParams.delete('__route');
  const where = routed != null ? `/api/${routed}` : url.pathname;
  const headers = {};
  request.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  const origin = `${headers['x-forwarded-proto'] || url.protocol.replace(':', '')}://${headers['x-forwarded-host'] || headers.host || url.host}`;
  const store = getStore();

  if (where === '/api/health') return reply(200, { ok: store.ready && core.hasPin(), banco: store.kind, senhaDoPainel: core.hasPin() ? 'definida' : 'falta JACK_PIN' });
  if (!store.ready) {
    return reply(503, { error: L(
      'Falta ligar o banco: no Vercel, abra o projeto, vá em Storage, crie um Upstash Redis, conecte ao projeto e publique de novo.',
      'The game database is not connected yet. Ask the host.') });
  }

  let body = {};
  if (request.method === 'POST') {
    const text = await request.text();
    if (text.length > MAX_BODY) return reply(400, { error: L('Texto grande demais.', 'Too much text.') });
    try { body = JSON.parse(text || '{}'); } catch (e) { return reply(400, { error: L('Pedido inválido.', 'Bad request.') }); }
    if (!body || typeof body !== 'object') body = {};
  }

  const r = { method: request.method, path: where, query: url.searchParams, headers, body, ip: '' };
  const exec = () => { core.setPublicUrl(origin); return core.route(r); };

  let result;
  try {
    if (request.method === 'GET') {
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
    return reply(500, { error: L('Erro no servidor. Tente de novo.', 'Server error. Try again.') });
  }

  if (result.qr) {
    return new Response(await core.qrSvg(result.qr), { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' } });
  }
  return reply(result.code, result.body);
}

module.exports = { fetch: handle, _reset() { cache = null; } };
