'use strict';
process.env.JACK_TRANSLATE = process.env.JACK_TRANSLATE || 'off'; // testes não chamam o tradutor de verdade
// Testes só da versão hospedada: gente votando junto, conflito de gravação, banco REST e falta de configuração.
const assert = require('node:assert/strict');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const harness = require('./hosted-harness');
const { redisStore, supabaseStore } = require('../lib/store.js');
const hostedPath = path.join(__dirname, '..', 'lib', 'hosted.js');

(async () => {
  await new Promise((r) => harness.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${harness.server.address().port}`;
  const call = async (method, url, headers, body) => {
    const res = await fetch(base + url, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers), body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: await res.json() };
  };
  const pin = { 'x-pin': harness.pin };

  // saúde
  const health = (await call('GET', '/api/health', {})).data;
  assert.deepEqual(health, { ok: true, banco: 'memory', bancoResponde: true, senhaDoPainel: 'definida' });

  // 12 pessoas entram ao mesmo tempo: ninguém some
  const names = Array.from({ length: 12 }, (_, i) => `Jogador${i + 1}`);
  const joined = await Promise.all(names.map((name) => call('POST', '/api/join', {}, { name, lang: 'pt' })));
  joined.forEach((r) => assert.equal(r.status, 200, JSON.stringify(r.data)));
  const tokens = joined.map((r) => r.data.token);
  let adminView = (await call('GET', '/api/state?role=admin', pin)).data;
  assert.equal(adminView.players.length, 12);

  // todos votam ao mesmo tempo, com outra "instância" gravando no meio (conflito forçado)
  const cat = adminView.categories[0];
  assert.equal((await call('POST', '/api/admin', pin, { action: 'catOpen', catId: cat.id })).status, 200);
  const ids = adminView.players.map((p) => p.id);
  let conflicts = 0;
  harness.store().beforeCas = (data) => { conflicts += 1; data.version = String(Number(data.version) + 1); };
  const votes = await Promise.all(tokens.map((t, i) => call('POST', '/api/act', { 'x-token': t }, { action: 'vote', catId: cat.id, target: ids[(i + 1) % ids.length] })));
  votes.forEach((r) => assert.equal(r.status, 200, JSON.stringify(r.data)));
  assert.equal(conflicts, 1, 'o conflito forçado deveria ter acontecido');
  const saved = JSON.parse(harness.store().data.json);
  const savedCat = saved.categories.find((c) => c.id === cat.id);
  assert.equal(Object.keys(savedCat.votes).length, 12, 'os 12 votos precisam estar gravados');

  // muita leitura junta não quebra e o endereço do jogo vem do pedido
  const reads = await Promise.all(Array.from({ length: 40 }, () => call('GET', '/api/state?role=tv', { 'x-forwarded-host': 'jack.exemplo.test', 'x-forwarded-proto': 'https' })));
  reads.forEach((r) => assert.equal(r.status, 200));
  assert.equal(reads[0].data.joinUrl, 'https://jack.exemplo.test');
  assert.equal(reads[0].data.playerCount, 12);

  // senha errada e troca de senha pelo painel (bloqueada: vale a JACK_PIN)
  assert.equal((await call('GET', '/api/state?role=admin', { 'x-pin': '0000' })).status, 401);
  assert.equal((await call('POST', '/api/admin', pin, { action: 'settings', pin: '1234' })).status, 400);

  // zerar guarda cópia de segurança no banco
  assert.equal((await call('POST', '/api/admin', pin, { action: 'resetGame', confirm: 'ZERAR' })).status, 200);
  assert.equal(harness.store().data.backups.length, 1);
  adminView = (await call('GET', '/api/state?role=admin', pin)).data;
  assert.equal(adminView.players.length, 0);
  harness.server.close();

  // cliente do banco REST (formato do Upstash): comando inteiro num vetor JSON, resposta em { result }
  const mem = new Map();
  const seen = [];
  const fake = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const cmd = JSON.parse(Buffer.concat(chunks).toString());
    seen.push({ auth: req.headers.authorization, name: cmd[0] });
    let result = null;
    if (cmd[0] === 'GET') result = mem.has(cmd[1]) ? mem.get(cmd[1]) : null;
    else if (cmd[0] === 'MGET') result = cmd.slice(1).map((k) => (mem.has(k) ? mem.get(k) : null));
    else if (cmd[0] === 'SET') { mem.set(cmd[1], cmd[2]); result = 'OK'; }
    else if (cmd[0] === 'EVAL') {
      assert.equal(cmd[2], '2');
      const [stateKey, verKey, expected, json, next] = cmd.slice(3);
      if ((mem.get(verKey) || '0') !== expected) result = 0;
      else { mem.set(stateKey, json); mem.set(verKey, next); result = 1; }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ result }));
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const store = redisStore(`http://127.0.0.1:${fake.address().port}/`, 'segredo-de-teste');
  assert.deepEqual(await store.read(), { json: null, version: '0' });
  assert.equal(await store.cas('0', '{"a":1}', '1'), true);
  assert.equal(await store.cas('0', '{"a":2}', '1'), false);
  assert.deepEqual(await store.read(), { json: '{"a":1}', version: '1' });
  assert.equal(await store.version(), '1');
  await store.backup('{"b":1}');
  assert.ok(seen.every((s) => s.auth === 'Bearer segredo-de-teste'));
  fake.close();

  // cliente do Supabase (API REST de tabelas): filtros na URL, chave no cabeçalho apikey, resposta em lista
  const rows = new Map();
  let tableExists = false;
  const supaSeen = [];
  const supa = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const u = new URL(req.url, 'http://x');
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    supaSeen.push({ apikey: req.headers.apikey, auth: req.headers.authorization, path: u.pathname });
    const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(data === undefined ? '' : JSON.stringify(data)); };
    if (req.headers.apikey !== 'sb_secret_teste') return send(401, { message: 'Invalid API key' });
    if (!tableExists) return send(404, { code: 'PGRST205', message: "Could not find the table 'public.jack_state' in the schema cache" });
    const eq = (k) => (u.searchParams.get(k) || '').replace(/^eq\./, '');
    const pick = (row) => Object.fromEntries((u.searchParams.get('select') || 'id,version,data').split(',').map((k) => [k, row[k]]));
    const match = [...rows.values()].filter((r) => (!u.searchParams.has('id') || r.id === eq('id')) && (!u.searchParams.has('version') || String(r.version) === eq('version')));
    if (req.method === 'GET') return send(200, match.map(pick));
    if (req.method === 'PATCH') { match.forEach((r) => Object.assign(r, body)); return send(200, match.map(pick)); }
    if (req.method === 'POST') {
      if (rows.has(body.id) && (req.headers.prefer || '').includes('merge-duplicates')) { Object.assign(rows.get(body.id), body); return send(201); }
      if (rows.has(body.id)) return (req.headers.prefer || '').includes('ignore-duplicates') ? send(201, []) : send(409, { code: '23505' });
      rows.set(body.id, Object.assign({ version: 0, data: null }, body));
      return (req.headers.prefer || '').includes('return=minimal') ? send(201) : send(201, [pick(rows.get(body.id))]);
    }
    if (req.method === 'DELETE') { match.forEach((r) => rows.delete(r.id)); return send(204); }
    return send(405, {});
  });
  await new Promise((r) => supa.listen(0, '127.0.0.1', r));
  const supaUrl = `http://127.0.0.1:${supa.address().port}`;
  const sb = supabaseStore(`${supaUrl}/`, 'sb_secret_teste');
  await assert.rejects(() => sb.version(), /Falta criar a tabela/);
  await assert.rejects(() => supabaseStore(supaUrl, 'chave-errada').version(), /recusou a chave/);
  tableExists = true;
  assert.deepEqual(await sb.read(), { json: null, version: '0' }); // tabela criada, linha ainda não
  assert.equal(await sb.cas('0', '{"a":1}', '1'), true); // cria a linha
  assert.equal(await sb.cas('0', '{"a":2}', '1'), false); // outro que leu a versão antiga perde
  assert.deepEqual(await sb.read(), { json: '{"a":1}', version: '1' });
  assert.equal(await sb.cas('1', '{"a":3}', '2'), true);
  assert.equal(await sb.version(), '2');
  rows.clear();
  rows.set('main', { id: 'main', version: 0, data: null }); // como o supabase.sql deixa
  assert.deepEqual(await sb.read(), { json: null, version: '0' });
  assert.equal(await sb.cas('0', '{"b":1}', '1'), true);
  await sb.backup('{"c":1}');
  assert.equal(rows.size, 2);
  // fotos: uma linha por imagem, trocar grava por cima, apagar remove só aquela
  assert.equal(await sb.getBlob('p1-1'), null);
  await sb.putBlob('p1-1', 'QUJD');
  await sb.putBlob('p1-2', 'REVG');
  await sb.putBlob('p1-1', 'R0hJ');
  assert.equal(await sb.getBlob('p1-1'), 'R0hJ');
  assert.equal(rows.size, 4);
  await sb.delBlob('p1-1');
  assert.equal(await sb.getBlob('p1-1'), null);
  assert.equal(await sb.getBlob('p1-2'), 'REVG');
  assert.deepEqual(await sb.read(), { json: '{"b":1}', version: '1' }, 'a partida não é tocada pelas fotos');
  await sb.delBlob('p1-2');
  assert.ok(supaSeen.every((x) => x.path === '/rest/v1/jack_state' && !x.auth), 'chave nova vai só no apikey');
  const legacy = supabaseStore(supaUrl, 'eyJ.chave.antiga');
  await legacy.version().catch(() => {});
  assert.equal(supaSeen[supaSeen.length - 1].auth, 'Bearer eyJ.chave.antiga');

  // a festa inteira com a partida guardada nesse Supabase de mentira
  rows.clear();
  const party = `
    const http = require('node:http');
    const entry = require(${JSON.stringify(path.join(__dirname, '..', 'server.js'))});
    const srv = http.createServer(entry);
    srv.listen(0, '127.0.0.1', async () => {
      const base = 'http://127.0.0.1:' + srv.address().port;
      const call = async (m, p, h, b) => { const r = await fetch(base + p, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, h), body: b ? JSON.stringify(b) : undefined }); return [r.status, await r.json()]; };
      const out = {};
      out.health = (await call('GET', '/api/health'))[1];
      const names = ['Ana', 'Bia', 'Caio', 'Duda'];
      const tokens = (await Promise.all(names.map((name) => call('POST', '/api/join', {}, { name, lang: 'pt' })))).map((r) => r[1].token);
      const pin = { 'x-pin': '246810' };
      const adm = (await call('GET', '/api/state?role=admin', pin))[1];
      out.open = (await call('POST', '/api/admin', pin, { action: 'catOpen', catId: adm.categories[0].id }))[0];
      const ids = adm.players.map((p) => p.id);
      out.votes = (await Promise.all(tokens.map((t, i) => call('POST', '/api/act', { 'x-token': t }, { action: 'vote', catId: adm.categories[0].id, target: ids[(i + 1) % 4] })))).map((r) => r[0]);
      out.tv = (await call('GET', '/api/state?role=tv'))[1].playerCount;
      console.log(JSON.stringify(out));
      srv.close();
    });`;
  const cleanEnv = Object.assign({}, process.env);
  ['JACK_STORE', 'JACK_PIN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'].forEach((k) => delete cleanEnv[k]);
  const { execFile } = require('node:child_process');
  const partyOut = JSON.parse(await new Promise((resolve, reject) => execFile(process.execPath, ['-e', party],
    { env: Object.assign(cleanEnv, { VERCEL: '1', JACK_PIN: '246810', SUPABASE_URL: supaUrl, SUPABASE_SECRET_KEY: 'sb_secret_teste' }) },
    (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout)))));
  assert.deepEqual(partyOut, { health: { ok: true, banco: 'supabase', bancoResponde: true, senhaDoPainel: 'definida' }, open: 200, votes: [200, 200, 200, 200], tv: 4 });
  const stored = JSON.parse(rows.get('main').data);
  assert.equal(Object.keys(stored.categories[0].votes).length, 4, 'os votos ficaram no banco');
  supa.close();

  // sem banco configurado e sem JACK_PIN: avisa em vez de quebrar
  const probe = `
    const hosted = require(${JSON.stringify(hostedPath)});
    (async () => {
      const a = await hosted.fetch(new Request('https://x.test/api?__route=state&role=tv'));
      const b = await hosted.fetch(new Request('https://x.test/api?__route=health'));
      console.log(JSON.stringify([a.status, (await a.json()).error.pt.slice(0, 20), await b.json()]));
    })();`;
  const clean = Object.assign({}, process.env);
  ['JACK_STORE', 'JACK_PIN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'].forEach((k) => delete clean[k]);
  const noDb = JSON.parse(execFileSync(process.execPath, ['-e', probe], { env: clean }).toString());
  assert.deepEqual(noDb, [503, 'Falta ligar o banco:', { ok: false, banco: 'none', bancoResponde: 'Nenhum banco conectado ao projeto.', senhaDoPainel: 'falta JACK_PIN' }]);

  const probePin = `
    const hosted = require(${JSON.stringify(hostedPath)});
    (async () => {
      const a = await hosted.fetch(new Request('https://x.test/api?__route=state&role=admin', { headers: { 'x-pin': '1234' } }));
      console.log(JSON.stringify([a.status, (await a.json()).error.pt.slice(0, 16)]));
    })();`;
  const noPin = JSON.parse(execFileSync(process.execPath, ['-e', probePin], { env: Object.assign({}, clean, { JACK_STORE: 'memory' }) }).toString());
  assert.deepEqual(noPin, [401, 'Painel desligado']);

  // o Vercel usando o server.js da raiz como servidor do site inteiro (foi o que ele fez na primeira publicação)
  const whole = `
    const http = require('node:http');
    const entry = require(${JSON.stringify(path.join(__dirname, '..', 'server.js'))});
    const srv = http.createServer(entry);
    srv.listen(0, '127.0.0.1', async () => {
      const base = 'http://127.0.0.1:' + srv.address().port;
      const out = { tipo: typeof entry };
      for (const p of ['/', '/tv', '/admin', '/package.json', '/api/health', '/api/state?role=tv']) {
        const r = await fetch(base + p);
        out[p] = [r.status, (r.headers.get('content-type') || '').split(';')[0]];
      }
      const j = await fetch(base + '/api/join', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Teste', lang: 'pt' }) });
      out.join = [j.status, typeof (await j.json()).token];
      out.count = (await (await fetch(base + '/api/state?role=tv')).json()).playerCount;
      console.log(JSON.stringify(out));
      srv.close();
    });`;
  const asEntry = JSON.parse(execFileSync(process.execPath, ['-e', whole], { env: Object.assign({}, clean, { VERCEL: '1', JACK_STORE: 'memory', JACK_PIN: '246810' }) }).toString());
  assert.deepEqual(asEntry, {
    tipo: 'function',
    '/': [200, 'text/html'], '/tv': [200, 'text/html'], '/admin': [200, 'text/html'], '/package.json': [404, 'application/json'],
    '/api/health': [200, 'application/json'], '/api/state?role=tv': [200, 'application/json'],
    join: [200, 'string'], count: 1,
  });

  console.log('OK: versão hospedada passou nos testes extras.');
})().catch((e) => { console.error('FALHOU:', e); process.exit(1); });
