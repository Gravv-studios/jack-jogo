'use strict';
// Tradutor automático, contra um serviço de tradução de mentira (não chama a internet).
const assert = require('node:assert/strict');
const http = require('node:http');

let mode = 'ok'; // ok | quota | fora
let hits = 0;
const fake = http.createServer((req, res) => {
  hits += 1;
  const u = new URL(req.url, 'http://x');
  const q = u.searchParams.get('q');
  const toEn = u.searchParams.get('langpair').startsWith('pt');
  if (mode === 'fora') { res.statusCode = 500; return res.end('caiu'); }
  const text = mode === 'quota' ? 'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY' : `${toEn ? 'EN' : 'PT'}: ${q} &#39;ok&#39;`;
  res.setHeader('Content-Type', 'application/json');
  return res.end(JSON.stringify({ responseData: { translatedText: text }, responseStatus: mode === 'quota' ? 429 : 200 }));
});

(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  process.env.JACK_TRANSLATE = 'on';
  process.env.JACK_TRANSLATE_URL = `http://127.0.0.1:${fake.address().port}/get`;
  const harness = require('./hosted-harness');
  const translate = require('../lib/translate.js');
  await new Promise((r) => harness.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${harness.server.address().port}`;
  const call = async (method, url, headers, body) => {
    const res = await fetch(base + url, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers), body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: await res.json() };
  };
  const pin = { 'x-pin': harness.pin };
  const admin = async (action, args) => { const r = await call('POST', '/api/admin', pin, Object.assign({ action }, args)); assert.equal(r.status, 200, JSON.stringify(r.data)); };
  const view = async () => (await call('GET', '/api/state?role=admin', pin)).data;
  const lastCat = async () => { const c = (await view()).categories; return c[c.length - 1]; };

  // categoria sem inglês: traduz; com inglês: respeita
  await admin('catAdd', { pt: 'Mais Calvo do Ano' });
  assert.equal((await lastCat()).en, "EN: Mais Calvo do Ano 'ok'");
  await admin('catAdd', { pt: 'Mais Chato do Ano', en: 'Most Annoying' });
  assert.equal((await lastCat()).en, 'Most Annoying');

  // várias de uma vez: só as linhas sem inglês são traduzidas
  hits = 0;
  await admin('catAddMany', { text: 'Mais Nerd do Ano\nMais Feio do Ano | Ugliest\n\nMais Calvo do Ano' });
  let cats = (await view()).categories;
  assert.equal(cats[cats.length - 2].en, "EN: Mais Nerd do Ano 'ok'");
  assert.equal(cats[cats.length - 1].en, 'Ugliest');
  assert.equal(hits, 1, 'a repetida vem da memória e a que já tem inglês não é enviada');

  // recado de quem joga em português e de quem joga em inglês
  const ana = (await call('POST', '/api/join', {}, { name: 'Ana', lang: 'pt' })).data.token;
  const mike = (await call('POST', '/api/join', {}, { name: 'Mike', lang: 'en' })).data.token;
  assert.equal((await call('POST', '/api/act', { 'x-token': ana }, { action: 'correio', text: 'Alguém aqui me deve dinheiro' })).status, 200);
  assert.equal((await call('POST', '/api/act', { 'x-token': mike }, { action: 'correio', text: 'Somebody here owes me money' })).status, 200);
  let queue = (await view()).queue;
  assert.equal(queue[0].text, 'Alguém aqui me deve dinheiro');
  assert.equal(queue[0].textEn, "EN: Alguém aqui me deve dinheiro 'ok'");
  assert.equal(queue[1].text, "PT: Somebody here owes me money 'ok'");
  assert.equal(queue[1].textEn, 'Somebody here owes me money');
  // apresentador aprova sem mexer: fica a automática; corrigindo: vale a dele
  await admin('queueApprove', { id: queue[0].id, textEn: '' });
  await admin('queueApprove', { id: queue[1].id, textEn: 'Someone owes me cash' });
  queue = (await view()).queue;
  assert.equal(queue[0].textEn, "EN: Alguém aqui me deve dinheiro 'ok'");
  assert.equal(queue[1].textEn, 'Someone owes me cash');

  // enquete, texto no telão e listas
  await admin('pollCustom', { pt: 'Quem paga a conta?', options: 'Eu\nNinguém | Nobody' });
  const tv = (await call('GET', '/api/state?role=tv', {})).data;
  assert.match(JSON.stringify(tv), /EN: Quem paga a conta\?/);
  await admin('pollClose', {});
  await admin('content', { kind: 'eununca', text: 'Eu nunca fugi da conta\nEu nunca menti | Never lied' });
  const nunca = (await view()).content.eununca;
  assert.equal(nunca[0].en, "EN: Eu nunca fugi da conta 'ok'");
  assert.equal(nunca[1].en, 'Never lied');

  // limite diário estourado: o texto entra sem tradução e o jogo segue
  translate._reset();
  mode = 'quota';
  await admin('catAdd', { pt: 'Mais Fedido do Ano' });
  let c = await lastCat();
  assert.equal(c.en, c.pt);
  hits = 0;
  await admin('catAdd', { pt: 'Mais Gordo do Ano' });
  assert.equal(hits, 0, 'depois do aviso de limite, para de chamar por um tempo');

  // serviço fora do ar
  translate._reset();
  mode = 'fora';
  await admin('catAdd', { pt: 'Mais Pobre do Ano' });
  c = await lastCat();
  assert.equal(c.en, c.pt);

  // desligado no painel: não chama
  translate._reset();
  mode = 'ok';
  await admin('settings', { autoTranslate: false });
  hits = 0;
  await admin('catAdd', { pt: 'Mais Bonito do Ano' });
  assert.equal(hits, 0);
  assert.equal((await lastCat()).en, 'Mais Bonito do Ano');
  await admin('settings', { autoTranslate: true });
  await admin('catAdd', { pt: 'Mais Cringe do Ano' });
  assert.equal((await lastCat()).en, "EN: Mais Cringe do Ano 'ok'");

  harness.server.close();
  fake.close();
  console.log('OK: tradutor automático passou nos testes.');
})().catch((e) => { console.error(e); process.exit(1); });
