'use strict';
process.env.JACK_TRANSLATE = 'off';
process.env.JACK_AUTO_SCALE = '0.02'; // 60 s viram 1,2 s
// Piloto automático: a cerimônia anda sozinha, fecha quando todo mundo votou ou quando o tempo acaba,
// termina no ranking dos premiados e monta a lista de ganhadores. Roda nos dois modos.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOSTED = process.env.JACK_TARGET === 'hosted';
process.env.JACK_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'jack-auto-'));
const harness = HOSTED ? require('./hosted-harness') : null;
const { server: localServer, _state } = require('../server');
const server = HOSTED ? harness.server : localServer;
let base = '';
let pin = '';
const call = async (method, url, headers, body) => {
  const res = await fetch(base + url, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers), body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};
const admin = async (action, args, expect) => { const r = await call('POST', '/api/admin', { 'x-pin': pin }, Object.assign({ action }, args)); assert.equal(r.status, expect || 200, `${action}: ${JSON.stringify(r.data)}`); return r.data; };
const adminView = async () => (await call('GET', '/api/state?role=admin', { 'x-pin': pin })).data;
const tv = async () => (await call('GET', '/api/state?role=tv', {})).data;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Espera o telão chegar numa situação (o relógio do servidor é quem anda).
const until = async (what, test, ms) => {
  const end = Date.now() + (ms || 8000);
  let last;
  while (Date.now() < end) { last = await tv(); if (test(last)) return last; await sleep(80); }
  assert.fail(`não chegou em: ${what} (ficou em ${last.mode}/${last.step || ''}/${last.cat ? last.cat.pt : ''})`);
};

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  if (HOSTED) { pin = harness.pin; await call('GET', '/api/state?role=tv', {}); } else pin = _state().settings.pin;

  await admin('playerAddMany', { text: 'Ana\nBeto\nCaio' });
  let a = await adminView();
  const tok = {};
  for (const p of a.players) tok[p.name] = (await call('POST', '/api/join', {}, { playerId: p.id, lang: 'pt' })).data.token;
  const pid = Object.fromEntries(a.players.map((p) => [p.name, p.id]));
  // deixa só duas categorias, pra cerimônia caber no teste
  const cats = a.categories.filter((c) => !c.surprise);
  for (const c of cats.slice(2)) await admin('catDelete', { catId: c.id });
  const [c1, c2] = cats;

  assert.equal(a.auto.on, false);
  assert.equal(a.winnersText, '');
  await admin('settings', { autoSeconds: 60 });
  await admin('autoStart');
  assert.equal((await adminView()).auto.on, true);

  // abre a primeira sozinho
  let t = await until('primeira categoria em votação', (s) => s.mode === 'category' && s.step === 'voting' && s.cat.pt === c1.pt);
  assert.equal(t.auto, true);
  assert.ok(t.autoLeft >= 0 && t.autoLeft <= 2, `autoLeft ${t.autoLeft}`);

  // dois votaram, falta um: continua aberta
  const vote = (who, target) => call('POST', '/api/act', { 'x-token': tok[who] }, { action: 'vote', catId: c1.id, target: pid[target] });
  assert.equal((await vote('Ana', 'Beto')).status, 200);
  assert.equal((await vote('Beto', 'Caio')).status, 200);
  await sleep(300);
  assert.equal((await tv()).step, 'voting');
  // o último votou: fecha, mostra e revela sem ninguém apertar nada
  assert.equal((await vote('Caio', 'Beto')).status, 200);
  t = await until('vencedor da primeira', (s) => s.mode === 'category' && s.step === 'winner' && s.cat.pt === c1.pt);
  assert.deepEqual(t.winners.map((w) => w.pt), ['Beto']);

  // segunda abre sozinha; ninguém vota e o tempo acaba: fecha, revela sem vencedor e encerra
  await until('segunda categoria em votação', (s) => s.mode === 'category' && s.step === 'voting' && s.cat.pt === c2.pt);
  t = await until('fim da cerimônia', (s) => s.mode === 'ranking', 12000);
  assert.equal(t.ranking.title.pt, 'Mais Premiados da Noite');
  assert.deepEqual(t.ranking.rows.map((r) => `${r.name}:${r.value}`), ['Beto:1']);
  assert.equal(t.auto, false);

  a = await adminView();
  assert.equal(a.auto.on, false);
  assert.equal(a.auto.done, true);
  assert.ok(a.categories.filter((c) => !c.surprise).every((c) => c.status === 'revealed'));
  assert.ok(a.winnersText.includes(`${c1.pt}: Beto`), a.winnersText);
  assert.ok(!a.winnersText.includes(c2.pt), 'categoria sem vencedor não entra na lista');
  assert.ok(a.winnersText.includes('Mais premiados: Beto (1)'));
  // não tem mais o que rodar
  await admin('autoStart', {}, 400);

  // pausar: com o piloto desligado nada anda sozinho
  await admin('catAdd', { pt: 'Categoria Extra', en: 'Extra' });
  await admin('autoStart');
  await until('categoria extra em votação', (s) => s.mode === 'category' && s.step === 'voting' && s.cat.pt === 'Categoria Extra');
  await admin('autoStop');
  await sleep(2000);
  t = await tv();
  assert.equal(t.step, 'voting');
  assert.equal(t.auto, false);

  // abertura: o telão recebe o elenco e o relógio; sem piloto automático, volta pra entrada quando acaba
  await admin('autoStop');
  await admin('catClose', { catId: (await adminView()).categories.find((c) => c.status === 'voting').id });
  await admin('introStart');
  t = await tv();
  assert.equal(t.mode, 'intro');
  assert.deepEqual(t.intro.cast, ['Ana', 'Beto', 'Caio']);
  assert.ok(t.intro.t < 200, `relógio da abertura ${t.intro.t}`);
  await until('entrada depois da abertura', (s) => s.mode === 'lobby', 6000);
  // com o piloto ligado, a abertura toca inteira e depois vem a pergunta
  await admin('catRedoAll');
  const began = Date.now();
  await admin('introStart');
  await admin('autoStart');
  await until('primeira pergunta depois da abertura', (s) => s.mode === 'category' && s.step === 'voting', 6000);
  assert.ok(Date.now() - began >= 1230, `o piloto cortou a abertura (${Date.now() - began} ms)`); // 61,5 s na escala do teste
  await admin('autoStop');

  // recomeçar as perguntas: tudo volta a "aguardando", a lista esvazia e ninguém é tirado do cadastro
  await admin('catRedoAll');
  a = await adminView();
  assert.ok(a.categories.every((c) => c.status === 'pending'));
  assert.equal(a.winnersText, '');
  assert.equal(a.players.length, 3);
  assert.equal(a.present, 3);
  assert.equal((await tv()).mode, 'lobby');

  // Quem É Mais Provável: jogo separado da premiação, com piloto automático próprio
  await admin('likelyAdd', { text: 'de dormir no rolê\nQuem é mais provável de perder o celular? | Most likely to lose their phone?' });
  a = await adminView();
  const lk = a.categories.filter((c) => c.likely);
  assert.deepEqual(lk.map((c) => c.pt), ['Quem é mais provável de dormir no rolê?', 'Quem é mais provável de perder o celular?']);
  const mine = (await call('GET', '/api/state', { 'x-token': tok.Ana })).data;
  assert.ok(Array.isArray(mine.cats) && !JSON.stringify(mine.cats).includes('mais provável'), 'pergunta do jogo apareceu no Bolão');
  await admin('autoStart', { deck: 'likely' });
  t = await until('primeira do mais provável', (s) => s.mode === 'category' && s.step === 'voting' && s.likely === true);
  assert.equal(t.cat.pt, lk[0].pt);
  const pick = (who, target) => call('POST', '/api/act', { 'x-token': tok[who] }, { action: 'vote', catId: lk[0].id, target: pid[target] });
  // voto travado: confirmou, não troca
  assert.equal((await pick('Ana', 'Beto')).status, 200);
  const again = await pick('Ana', 'Caio');
  assert.equal(again.status, 400, JSON.stringify(again.data));
  assert.equal((await pick('Beto', 'Ana')).status, 200);
  assert.equal((await pick('Caio', 'Beto')).status, 200);
  t = await until('o mais provável', (s) => s.mode === 'category' && s.step === 'winner' && s.cat.pt === lk[0].pt);
  assert.deepEqual(t.winners.map((w) => w.pt), ['Beto']); // o voto trocado da Ana não valeu
  t = await until('fim do mais provável', (s) => s.mode === 'ranking', 12000);
  assert.equal(t.ranking.title.pt, 'Os Mais Prováveis da Noite');
  assert.deepEqual(t.ranking.rows.map((r) => `${r.name}:${r.value}`), ['Beto:1']);
  a = await adminView();
  assert.ok(a.winnersText.includes('*QUEM É MAIS PROVÁVEL*') && a.winnersText.includes('🎯 Quem é mais provável de dormir no rolê? Beto'), a.winnersText);
  assert.ok(!a.winnersText.includes('GANHADORES'), 'a premiação não teve vencedor nesta rodada');
  assert.ok(a.categories.filter((c) => !c.likely).every((c) => c.status === 'pending'), 'o jogo mexeu na premiação');
  assert.deepEqual((await call('GET', '/api/state?role=tv', {})).data.ranking.rows.length, 1);
  await admin('stage', { mode: 'ranking', kind: 'awards' });
  assert.equal((await tv()).ranking.rows.length, 0); // não conta como prêmio
  await admin('catRedoAll', { deck: 'likely' });
  assert.ok((await adminView()).categories.every((c) => c.status === 'pending'));

  server.close();
  fs.rmSync(process.env.JACK_DATA, { recursive: true, force: true });
  console.log(`OK: piloto automático passou (${HOSTED ? 'versão hospedada' : 'servidor do Mac'}).`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
