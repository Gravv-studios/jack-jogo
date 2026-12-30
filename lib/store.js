'use strict';
// Onde a partida fica guardada na versão hospedada (Vercel).
// Banco: Upstash Redis, pela API REST. O Vercel cria as variáveis sozinho quando o banco é ligado ao projeto.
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
  };
}

// Só para testes no Mac (JACK_STORE=memory): mesma interface, guardando na memória.
function memoryStore() {
  const data = { json: null, version: '0', backups: [] };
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
  };
  return store;
}

let instance = null;
function getStore() {
  if (instance) return instance;
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
  if (process.env.JACK_STORE === 'memory') instance = memoryStore();
  else if (url && token) instance = redisStore(url, token);
  else instance = { kind: 'none', ready: false };
  return instance;
}

module.exports = { getStore, redisStore, memoryStore };
