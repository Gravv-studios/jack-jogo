'use strict';
// Onde a partida fica guardada na versão hospedada (Vercel).
// Banco: Supabase (tabela jack_state, criada com o supabase.sql) ou Upstash Redis, os dois pela API REST.
// O Vercel cria as variáveis sozinho quando o banco é ligado ao projeto.
// A partida inteira é um texto JSON numa chave, com um número de versão em outra: só grava quem
// leu a versão mais recente, para dois celulares votando juntos não apagarem o voto um do outro.

const KEY = 'jack:state';
const VER = 'jack:ver';

const CAS = `
local cur = redis.call('GET', KEYS[2])
if not cur then cur = '0' end
if cur ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
redis.call('SET', KEYS[2], ARGV[3])
return 1`;

function redisStore(url, token) {
  const base = url.replace(/\/+$/, '');
  async function cmd(...args) {
    const res = await fetch(base, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(`Banco respondeu ${res.status}: ${data.error || 'erro'}`);
    return data.result;
  }
  return {
    kind: 'redis',
    ready: true,
    async version() { return String((await cmd('GET', VER)) || '0'); },
    async read() {
      const [json, ver] = await cmd('MGET', KEY, VER);
      return { json: json || null, version: String(ver || '0') };
    },
    async cas(expected, json, next) { return (await cmd('EVAL', CAS, '2', KEY, VER, String(expected), json, String(next))) === 1; },
    // Cópia de segurança feita antes de "Zerar partida". Some sozinha em 30 dias.
    async backup(json) { await cmd('SET', `jack:backup:${Date.now()}`, json, 'EX', 60 * 60 * 24 * 30); },
    // Fotos: uma chave por imagem, em base64.
    async putBlob(key, b64) { await cmd('SET', `jack:foto:${key}`, b64); },
    async getBlob(key) { return (await cmd('GET', `jack:foto:${key}`)) || null; },
    async delBlob(key) { await cmd('DEL', `jack:foto:${key}`); },
  };
}

// Supabase: uma linha da tabela public.jack_state guarda a partida (texto JSON) e a versão.
// Usa a chave secreta (só no servidor); a tabela fica fechada para as chaves públicas.
function supabaseStore(rawUrl, rawKey) {
  const url = String(rawUrl || '').trim();
  // Chave não tem espaço: se veio um espaço ou quebra de linha na hora de colar, ignora.
  const key = String(rawKey || '').replace(/[\s\u200b\ufeff]+/g, '');
  const base = `${url.replace(/\/+$/, '')}/rest/v1/jack_state`;
  const headers = { apikey: key, 'Content-Type': 'application/json', 'User-Agent': 'jack-awards-server' };
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`; // chave antiga (service_role) é um JWT
  const problem = (pt) => Object.assign(new Error(pt), { storePt: pt });
  // Confere o formato do que foi salvo no Vercel antes de chamar, para o aviso dizer o que arrumar.
  // Nunca devolve o valor da chave: só o tipo do problema.
  function badConfig() {
    let okUrl = false;
    try { okUrl = /^https?:$/.test(new URL(url).protocol); } catch (e) { /* não é endereço */ }
    if (!okUrl) return 'A SUPABASE_URL salva no Vercel não é um endereço. O certo é algo como https://xxxx.supabase.co, sem nada depois.';
    if (key.startsWith('sb_publishable_')) return 'Em SUPABASE_SECRET_KEY foi salva a chave pública (sb_publishable_…). Copie a de baixo, em "Secret keys" (sb_secret_…), e salve de novo no Vercel.';
    if (/[^\x21-\x7e]/.test(key)) {
      // Diz o tipo do defeito e o tamanho, nunca o conteúdo.
      const tipo = /[\u2022\u2026\u25cf*]/.test(key) ? 'tem as bolinhas da tela (é o texto escondido, não a chave)'
        : /\s/.test(key) ? 'tem espaço ou quebra de linha no meio (parece outro texto colado, não a chave)'
        : 'tem símbolos que uma chave não tem';
      const comeco = key.startsWith('sb_secret_') ? 'começa com sb_secret_' : 'nem começa com sb_secret_';
      return `A SUPABASE_SECRET_KEY salva no Vercel não é a chave inteira: ${tipo}; ${comeco}; ${key.length} caracteres. No Supabase, use o botão de copiar ao lado de sb_secret_… e salve de novo no Vercel.`;
    }
    return '';
  }
  async function call(method, query, body, prefer) {
    const bad = badConfig();
    if (bad) throw problem(bad);
    let res;
    try {
      res = await fetch(`${base}?${query}`, {
        method,
        headers: prefer ? Object.assign({ Prefer: prefer }, headers) : headers,
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      const why = (e && e.cause && e.cause.code) || (e && e.name) || 'erro';
      throw problem(`O servidor do jogo não conseguiu chegar no Supabase (${why}). Confira se a SUPABASE_URL é o endereço do projeto.`);
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { /* resposta sem JSON */ }
    if (res.ok) return data || [];
    const code = (data && data.code) || '';
    if (res.status === 404 || code === 'PGRST205' || code === '42P01') throw problem('Falta criar a tabela do jogo no Supabase: rode o arquivo supabase.sql no SQL Editor.');
    if (res.status === 401 || res.status === 403 || code === '42501') throw problem('O Supabase recusou a chave ou a permissão da tabela: confira a SUPABASE_SECRET_KEY e rode o supabase.sql de novo.');
    throw problem(`O Supabase respondeu com erro ${res.status}${code ? ' ' + code : ''}.`);
  }
  return {
    kind: 'supabase',
    ready: true,
    async version() {
      const rows = await call('GET', 'id=eq.main&select=version');
      return rows[0] ? String(rows[0].version) : '0';
    },
    async read() {
      const rows = await call('GET', 'id=eq.main&select=version,data');
      return rows[0] ? { json: rows[0].data || null, version: String(rows[0].version) } : { json: null, version: '0' };
    },
    async cas(expected, json, next) {
      const row = { version: Number(next), data: json, updated_at: new Date().toISOString() };
      const changed = await call('PATCH', `id=eq.main&version=eq.${Number(expected)}&select=version`, row, 'return=representation');
      if (changed.length === 1) return true;
      if (String(expected) !== '0') return false;
      // primeira gravação e a linha ainda não existe
      const made = await call('POST', 'select=version', Object.assign({ id: 'main' }, row), 'return=representation,resolution=ignore-duplicates');
      return made.length === 1;
    },
    async backup(json) {
      await call('POST', 'select=id', { id: `backup-${Date.now()}`, version: 0, data: json }, 'return=minimal');
    },
    // Fotos: uma linha por imagem (id "foto-<chave>"), em base64.
    async putBlob(key, b64) {
      await call('POST', 'on_conflict=id', { id: `foto-${key}`, version: 0, data: b64, updated_at: new Date().toISOString() }, 'resolution=merge-duplicates,return=minimal');
    },
    async getBlob(key) {
      const rows = await call('GET', `id=eq.foto-${encodeURIComponent(key)}&select=data`);
      return rows[0] ? rows[0].data || null : null;
    },
    async delBlob(key) { await call('DELETE', `id=eq.foto-${encodeURIComponent(key)}`, null, 'return=minimal'); },
  };
}

// Só para testes no Mac (JACK_STORE=memory): mesma interface, guardando na memória.
function memoryStore() {
  const data = { json: null, version: '0', backups: [], blobs: {} };
  const wait = () => new Promise((r) => setTimeout(r, 1));
  const store = {
    kind: 'memory',
    ready: true,
    data,
    beforeCas: null,
    async version() { await wait(); return data.version; },
    async read() { await wait(); return { json: data.json, version: data.version }; },
    async cas(expected, json, next) {
      await wait();
      if (store.beforeCas) { const hook = store.beforeCas; store.beforeCas = null; hook(data); }
      if (data.version !== String(expected)) return false;
      data.json = json;
      data.version = String(next);
      return true;
    },
    async backup(json) { data.backups.push(json); },
    async putBlob(key, b64) { await wait(); data.blobs[key] = b64; },
    async getBlob(key) { await wait(); return data.blobs[key] || null; },
    async delBlob(key) { await wait(); delete data.blobs[key]; },
  };
  return store;
}

let instance = null;
function getStore() {
  if (instance) return instance;
  const env = process.env;
  const redisUrl = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || '';
  const redisToken = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || '';
  const supaUrl = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || '';
  const supaKey = env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (env.JACK_STORE === 'memory') instance = memoryStore();
  else if (supaUrl && supaKey) instance = supabaseStore(supaUrl, supaKey);
  else if (redisUrl && redisToken) instance = redisStore(redisUrl, redisToken);
  else instance = { kind: 'none', ready: false, falta: supaUrl ? 'SUPABASE_SECRET_KEY' : '' };
  return instance;
}

module.exports = { getStore, redisStore, supabaseStore, memoryStore };
