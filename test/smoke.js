'use strict';
process.env.JACK_TRANSLATE = process.env.JACK_TRANSLATE || 'off'; // testes não chamam o tradutor de verdade
// Festa simulada: sobe o servidor numa pasta temporária e joga uma partida inteira por HTTP.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// JACK_TARGET=hosted testa a versão do Vercel (banco de mentira); sem isso, o servidor do Mac.
const HOSTED = process.env.JACK_TARGET === 'hosted';
process.env.JACK_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'jack-test-'));
const harness = HOSTED ? require('./hosted-harness') : null;
const { server: localServer, crc16, _state } = require('../server');
const server = HOSTED ? harness.server : localServer;
// Mexe por dentro na partida (créditos, tempos), onde quer que ela esteja guardada.
const poke = async (fn) => (HOSTED ? harness.poke(fn) : fn(_state()));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let base = '';
let pin = '';

async function call(method, url, headers, body) {
  const res = await fetch(base + url, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers), body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json() };
}
const join = async (name, lang, code) => call('POST', '/api/join', {}, { name, lang, code });
const view = async (t) => (await call('GET', '/api/state', { 'x-token': t })).data;
const tv = async () => (await call('GET', '/api/state?role=tv', {})).data;
const adminView = async () => (await call('GET', '/api/state?role=admin', { 'x-pin': pin })).data;
async function act(t, action, args, expectFail) {
  const r = await call('POST', '/api/act', { 'x-token': t }, Object.assign({ action }, args));
  if (expectFail) assert.equal(r.status, 400, `${action} deveria falhar`);
  else assert.equal(r.status, 200, `${action}: ${JSON.stringify(r.data)}`);
  return r.data;
}
async function admin(action, args, expectFail) {
  const r = await call('POST', '/api/admin', { 'x-pin': pin }, Object.assign({ action }, args));
  if (expectFail) assert.equal(r.status, 400, `${action} deveria falhar`);
  else assert.equal(r.status, 200, `${action}: ${JSON.stringify(r.data)}`);
  return r.data;
}

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  if (HOSTED) { pin = harness.pin; await call('GET', '/api/state?role=tv', {}); } else pin = _state().settings.pin;
  await poke((st) => { st.settings.dedoSeconds = 1; });

  assert.equal(crc16('123456789'), '29B1', 'CRC16 do Pix');
  assert.equal((await call('GET', '/api/state?role=admin', { 'x-pin': '0000x' })).status, 401);

  // --- entrada
  const T = {};
  const ID = {};
  for (const [name, lang] of [['Ana', 'pt'], ['Bia', 'pt'], ['Caio', 'pt'], ['Duda', 'pt'], ['Mike', 'en']]) {
    const r = await join(name, lang);
    assert.equal(r.status, 200);
    T[name] = r.data.token;
    ID[name] = (await view(T[name])).me.id;
  }
  const dup = await join('ana', 'pt');
  assert.equal(dup.status, 400);
  assert.equal(dup.data.needCode, true);
  const code = (await adminView()).players.find((p) => p.name === 'Ana').code;
  const back = await join('Ana', 'pt', code);
  assert.equal(back.status, 200);
  T.Ana = back.data.token;
  assert.equal((await view(T.Mike)).me.lang, 'en');
  assert.equal((await view(T.Ana)).me.credits, 10);

  // --- bolão
  const cat = (await adminView()).categories[0];
  await act(T.Ana, 'bolaoPick', { catId: cat.id, target: ID.Bia });
  await act(T.Mike, 'bolaoPick', { catId: cat.id, target: ID.Caio });

  // --- categoria com propina
  await admin('catOpen', { catId: cat.id });
  assert.equal((await adminView()).bolao.status, 'locked');
  await act(T.Mike, 'bolaoPick', { catId: cat.id, target: ID.Bia }, true);
  await act(T.Ana, 'vote', { catId: cat.id, target: ID.Ana }, true); // voto em si mesmo
  await act(T.Ana, 'vote', { catId: cat.id, target: ID.Bia });
  await act(T.Caio, 'vote', { catId: cat.id, target: ID.Bia });
  await act(T.Bia, 'vote', { catId: cat.id, target: ID.Caio });
  await act(T.Duda, 'vote', { catId: cat.id, target: ID.Caio });
  await act(T.Mike, 'vote', { catId: cat.id, target: ID.Caio });
  await act(T.Ana, 'propina', { catId: cat.id, target: ID.Bia });
  await act(T.Ana, 'propina', { catId: cat.id, target: ID.Bia });
  await act(T.Ana, 'propina', { catId: cat.id, target: ID.Bia }, true); // limite de 2
  assert.equal((await view(T.Ana)).me.credits, 6);
  let screen = await tv();
  assert.equal(screen.mode, 'category');
  assert.equal(screen.voted, 5);
  assert.equal((await view(T.Mike)).now.type, 'vote');
  await admin('catReveal', { catId: cat.id }, true); // precisa fechar antes
  await admin('catClose', { catId: cat.id });
  await admin('catTop3', { catId: cat.id });
  assert.equal((await tv()).top3.length, 2);
  await admin('catReveal', { catId: cat.id });
  screen = await tv();
  assert.deepEqual(screen.winners.map((w) => w.pt), ['Bia']); // 4 votos (2 comprados) contra 3
  assert.equal(screen.winners[0].n, 4);
  // suspense do drop: o telão recebe quanto falta pro vencedor aparecer, e o aviso de "você ganhou" só chega depois
  assert.ok(screen.dropIn > 2000 && screen.dropIn <= 4500, `dropIn ${screen.dropIn}`);
  assert.ok(!(await view(T.Bia)).inbox.some((m) => m.pt.includes('Você ganhou')), 'vencedor avisado antes da hora');
  await new Promise((r) => setTimeout(r, screen.dropIn + 150));
  assert.equal((await tv()).dropIn, undefined);
  assert.ok((await view(T.Bia)).inbox.some((m) => m.pt.includes('Você ganhou')));
  assert.equal((await view(T.Ana)).bolao.score, 1);
  assert.equal((await view(T.Mike)).bolao.score, 0);

  // --- dedo-duro e habeas corpus
  await act(T.Ana, 'dedoduro', { catId: cat.id }, true); // ninguém votou na Ana
  await act(T.Bia, 'dedoduro', { catId: cat.id });
  assert.equal((await view(T.Bia)).me.credits, 7);
  const alert = (await view(T.Caio)).dedoAlerts[0];
  assert.ok(alert && alert.who === 'Bia');
  await act(T.Caio, 'habeas', { dedoId: alert.id });
  await sleep(2300);
  const result = (await view(T.Bia)).inbox[0].pt;
  assert.ok(result.includes('Ana') && !result.includes('Caio') && result.includes('Habeas'), result);
  assert.ok((await view(T.Mike)).inbox.every((m) => typeof m.en === 'string'));

  // --- tribunal: veto, depois julgamento de verdade
  await act(T.Duda, 'tribunal', { target: ID.Mike, text: 'Me deve um açaí' });
  let q = (await adminView()).queue[0];
  assert.equal(q.author, 'Duda');
  await admin('queueShow', { id: q.id }, true); // precisa aprovar
  await admin('queueApprove', { id: q.id, textEn: 'Owes me an açaí' });
  await admin('queueShow', { id: q.id });
  assert.equal((await view(T.Mike)).canVeto, true);
  assert.equal((await view(T.Duda)).now.excluded, true);
  await act(T.Mike, 'veto');
  assert.equal((await tv()).mode, 'text');
  await act(T.Mike, 'veto', {}, true);

  await act(T.Duda, 'tribunal', { target: ID.Caio, text: 'Furou o rolê' });
  q = (await adminView()).queue[0];
  await admin('queueApprove', { id: q.id });
  await admin('queueShow', { id: q.id });
  const poll = (await view(T.Ana)).now;
  for (const n of ['Ana', 'Bia', 'Mike']) await act(T[n], 'pollAnswer', { pollId: poll.pollId, option: 'guilty' });
  await act(T.Caio, 'pollAnswer', { pollId: poll.pollId, option: 'innocent' }, true);
  const caioBefore = (await view(T.Caio)).me.credits;
  await admin('pollClose');
  screen = await tv();
  assert.equal(screen.poll.result.guilty, true);
  assert.equal((await view(T.Caio)).me.credits, caioBefore - 2);

  // --- sabotagem e correio (autor escondido do apresentador)
  await act(T.Bia, 'sabotagem', { target: ID.Duda, text: 'Pior Motorista' });
  q = (await adminView()).queue[0];
  assert.equal(q.author, null);
  await admin('queueApprove', { id: q.id, textEn: 'Worst Driver' });
  await admin('queueShow', { id: q.id });
  assert.equal((await tv()).surprise.target, null);
  await admin('surpriseReveal');
  assert.equal((await tv()).surprise.target, 'Duda');

  await act(T.Mike, 'correio', { text: 'Someone here snores' });
  q = (await adminView()).queue[0];
  assert.equal(q.author, null);
  await admin('queueReject', { id: q.id });
  assert.equal((await view(T.Mike)).me.credits, 10); // devolvido
  await act(T.Mike, 'correio', { text: 'Someone here snores' });
  q = (await adminView()).queue[0];
  await admin('queueApprove', { id: q.id });
  await admin('queueShow', { id: q.id });
  await act(T.Ana, 'pollAnswer', { pollId: (await view(T.Ana)).now.pollId, option: ID.Duda });
  assert.equal((await tv()).poll.author, null);
  await act(T.Ana, 'revelar');
  assert.equal((await tv()).poll.author, 'Mike');

  // --- paredão, eu nunca, quem disse isso
  await admin('paredao', { ids: [ID.Ana, ID.Bia] }, true);
  await admin('paredao', { ids: [ID.Ana, ID.Bia, ID.Caio] });
  let now = (await view(T.Duda)).now;
  await act(T.Duda, 'pollAnswer', { pollId: now.pollId, option: ID.Caio });
  await act(T.Mike, 'pollAnswer', { pollId: now.pollId, option: ID.Caio });
  await admin('pollClose');
  assert.equal((await tv()).poll.result.out, 'Caio');
  const cat2 = (await adminView()).categories[1];
  await admin('catOpen', { catId: cat2.id });
  await act(T.Caio, 'vote', { catId: cat2.id, target: ID.Ana }, true); // eliminado
  await act(T.Ana, 'vote', { catId: cat2.id, target: ID.Mike });
  await admin('catClose', { catId: cat2.id });
  await admin('catReveal', { catId: cat2.id });

  await admin('eununca', { i: 0 });
  now = (await view(T.Mike)).now;
  assert.ok(now.title.en.startsWith('Never have I ever'));
  await act(T.Mike, 'pollAnswer', { pollId: now.pollId, option: 'yes' });
  await act(T.Ana, 'pollAnswer', { pollId: now.pollId, option: 'no' });
  await admin('pollClose');
  screen = await tv();
  assert.equal(screen.poll.result.yes, 1);
  assert.equal(screen.poll.result.rows, undefined); // não mostra quem

  await admin('quoteAdd', { text: 'Confia', author: 'bia' });
  await admin('quoteStart', { id: (await adminView()).content.quotes[0].id });
  now = (await view(T.Ana)).now;
  await act(T.Ana, 'pollAnswer', { pollId: now.pollId, option: ID.Bia });
  await act(T.Mike, 'pollAnswer', { pollId: now.pollId, option: ID.Duda });
  await admin('pollClose');
  assert.equal((await tv()).poll.result.hits, 1);

  // --- mata-mata
  await admin('mataStart');
  for (const n of Object.keys(T)) {
    for (let i = 0; i < 10; i++) {
      const m = (await view(T[n])).now;
      assert.equal(m.type, 'mata');
      assert.ok(m.a.id !== ID[n] && m.b.id !== ID[n]);
      await act(T[n], 'mataPick', { choice: m.a.id });
    }
    assert.equal((await view(T[n])).now.mode, 'mataDone');
  }
  await admin('mataEnd');
  assert.equal((await tv()).ranking.rows.length, 5);

  // --- bingo
  await admin('bingoStart');
  await act(T.Mike, 'bingoClaim', {}, true);
  for (const i of [0, 1, 2]) await act(T.Mike, 'bingoMark', { i });
  await act(T.Mike, 'bingoClaim');
  const mikeBefore = (await view(T.Mike)).me.credits;
  await admin('bingoConfirm', { id: (await adminView()).bingo.claims[0].id, ok: true });
  assert.equal((await view(T.Mike)).me.credits, mikeBefore + 3);

  // --- compra por Pix
  await admin('settings', { pix: { key: '+5511999998888', name: 'José Ação', city: 'São Paulo' } });
  await act(T.Duda, 'buy');
  const code2 = (await view(T.Duda)).purchase.pix;
  assert.ok(code2.startsWith('000201') && code2.includes('54045.00') && code2.includes('Jose Acao') && code2.includes('SAO PAULO'), code2);
  assert.equal(code2.slice(-4), crc16(code2.slice(0, -4)));
  assert.equal((await fetch(base + '/api/qr/pix.svg')).status, 200);
  const dudaBefore = (await view(T.Duda)).me.credits;
  await admin('purchase', { id: (await adminView()).purchases[0].id, ok: true });
  assert.equal((await view(T.Duda)).me.credits, dudaBefore + 5);
  assert.equal((await tv()).pot, 5);
  await act(T.Duda, 'buy');
  await admin('purchase', { id: (await adminView()).purchases[0].id, ok: true });
  await act(T.Duda, 'buy', {}, true); // limite de 2 compras

  // --- auxílio emergencial ao zerar
  await poke((st) => { st.players[ID.Ana].credits = 1; });
  await act(T.Ana, 'correio', { text: 'último crédito' });
  assert.equal((await view(T.Ana)).me.credits, 3);
  await poke((st) => { st.players[ID.Ana].credits = 1; });
  await act(T.Ana, 'correio', { text: 'agora sem auxílio' });
  assert.equal((await view(T.Ana)).me.credits, 0);
  await act(T.Ana, 'correio', { text: 'sem saldo' }, true);

  // --- impeachment, bolão, cápsula, rankings
  await act(T.Bia, 'impeach');
  assert.equal((await tv()).poll.kind, 'impeachment');
  await act(T.Bia, 'impeach', {}, true);
  await admin('pollClose');
  await admin('bolaoPay');
  await admin('bolaoPay', {}, true);
  await act(T.Mike, 'capsule', { text: 'In 2027 Ana opens a bar' });
  for (const kind of ['credits', 'corrupto', 'bolao', 'quiz', 'mata']) await admin('stage', { mode: 'ranking', kind });
  assert.equal((await tv()).mode, 'ranking');

  // --- páginas e reinício
  for (const p of ['/', '/tv', '/admin', '/style.css', '/shared.js', '/api/qr/join.svg']) assert.equal((await fetch(base + p)).status, 200, p);
  assert.equal((await fetch(base + '/server.js')).status, 404);
  await admin('resetGame', { confirm: 'não' }, true);
  await admin('resetGame', { confirm: 'ZERAR' });
  const fresh = await adminView();
  assert.equal(fresh.players.length, 0);
  assert.equal(fresh.settings.pix.key, '+5511999998888');
  assert.ok(fresh.categories.every((c) => c.status === 'pending' && !c.surprise));

  // --- várias categorias de uma vez
  const before = fresh.categories.length;
  await admin('catAddMany', { text: 'Mais Calvo do Ano | Baldest of the Year\n\nmais burro do ano\nSem Tradução\nMAIS CALVO DO ANO' });
  const many = (await adminView()).categories;
  assert.equal(many.length, before + 2, 'pula linha vazia, repetida e a que já existia');
  assert.equal(many[many.length - 2].en, 'Baldest of the Year');
  assert.equal(many[many.length - 1].en, 'Sem Tradução');
  await admin('catAddMany', { text: 'mais calvo do ano' }, true);
  await admin('resetGame', { confirm: 'ZERAR' });
  assert.equal((await adminView()).categories.length, before + 2, 'zerar partida mantém as categorias');

  server.close();
  fs.rmSync(process.env.JACK_DATA, { recursive: true, force: true });
  console.log('OK: festa simulada passou em todos os testes.');
  process.exit(0);
})().catch((e) => { console.error('FALHOU:', e); process.exit(1); });
