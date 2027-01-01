'use strict';
process.env.JACK_TRANSLATE = 'off';
// Cadastro de pessoas e fotos: entrar tocando no nome, quem não entrou não trava votação,
// várias fotos por pessoa, apagar, soltar cadastro e zerar partida. Roda nos dois modos.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOSTED = process.env.JACK_TARGET === 'hosted';
process.env.JACK_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'jack-people-'));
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
const roster = async () => (await call('GET', '/api/roster', {})).data.people;

// Um JPEG de mentira: começa como JPEG de verdade e tem tamanho aceitável.
const jpeg = (seed, size) => { const b = Buffer.alloc(size || 600, seed); b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; return `data:image/jpeg;base64,${b.toString('base64')}`; };

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  if (HOSTED) { pin = harness.pin; await call('GET', '/api/state?role=tv', {}); } else pin = _state().settings.pin;

  // --- cadastro
  await admin('playerAddMany', { text: 'Wata\nLucas, Gordin\n\nBirão\nwata' });
  await admin('playerAddMany', { text: 'WATA' }, 400);
  await admin('playerAdd', { name: 'Gringo' });
  await admin('playerAdd', { name: 'birao' }, 400); // mesmo nome sem acento
  let people = await roster();
  assert.deepEqual(people.map((p) => p.name), ['Wata', 'Lucas', 'Gordin', 'Birão', 'Gringo']);
  assert.ok(people.every((p) => p.away && p.photos.length === 0));
  let a = await adminView();
  assert.equal(a.present, 0);
  assert.equal((await tv()).playerCount, 0);
  const id = Object.fromEntries(people.map((p) => [p.name, p.id]));

  // --- entrar tocando no nome; quem já entrou só volta com código
  const wata = await call('POST', '/api/join', {}, { playerId: id.Wata, lang: 'pt' });
  assert.equal(wata.status, 200);
  const again = await call('POST', '/api/join', {}, { playerId: id.Wata, lang: 'pt' });
  assert.equal(again.status, 400);
  assert.equal(again.data.needCode, true);
  const lucas = await call('POST', '/api/join', {}, { name: 'lucas', lang: 'pt' }); // digitando o nome de um cadastrado também entra
  assert.equal(lucas.status, 200);
  const gringo = await call('POST', '/api/join', {}, { playerId: id.Gringo, lang: 'en' });
  const ze = await call('POST', '/api/join', {}, { name: 'Zé', lang: 'pt' }); // quem não estava na lista
  assert.equal(ze.status, 200);
  a = await adminView();
  const code = a.players.find((p) => p.name === 'Wata').code;
  const back = await call('POST', '/api/join', {}, { playerId: id.Wata, lang: 'pt', code });
  assert.equal(back.status, 200);
  const tWata = back.data.token;
  assert.equal((await call('GET', '/api/state', { 'x-token': wata.data.token })).status, 401, 'o acesso antigo deixa de valer');
  assert.equal(a.present, 4);
  assert.equal((await call('POST', '/api/join', {}, { playerId: 'p999', lang: 'pt' })).status, 400);

  // --- quem só está cadastrado pode ser votado, mas não conta como "falta votar"
  const cat = a.categories[0];
  await admin('catOpen', { catId: cat.id });
  let t = await tv();
  assert.equal(t.total, 4);
  assert.deepEqual(t.missing.sort(), ['Gringo', 'Lucas', 'Wata', 'Zé']);
  const mine = (await call('GET', '/api/state', { 'x-token': tWata })).data;
  assert.ok(mine.now.options.some((o) => o.id === id.Gordin), 'Gordin, que não entrou, aparece como opção');
  for (const tok of [tWata, lucas.data.token, gringo.data.token, ze.data.token]) {
    assert.equal((await call('POST', '/api/act', { 'x-token': tok }, { action: 'vote', catId: cat.id, target: id.Gordin })).status, 200);
  }
  t = await tv();
  assert.equal(t.voted, 4);
  assert.deepEqual(t.missing, []);
  await admin('catClose', { catId: cat.id });
  await admin('catReveal', { catId: cat.id });
  t = await tv();
  assert.equal(t.winners[0].pt, 'Gordin');

  // --- fotos: apresentador sobe várias, jogador sobe a própria
  const up = (headers, body) => call('POST', '/api/photo', headers, body);
  assert.equal((await up({ 'x-pin': pin }, { playerId: id.Gordin, data: jpeg(1) })).status, 200);
  assert.equal((await up({ 'x-pin': pin }, { playerId: id.Gordin, data: jpeg(2) })).status, 200);
  const own = await up({ 'x-token': tWata }, { data: jpeg(3), playerId: id.Gordin }); // playerId é ignorado: jogador só mexe na própria
  assert.equal(own.status, 200);
  assert.equal(own.data.key, `${id.Wata}-1`);
  assert.equal((await up({ 'x-pin': '0000' }, { playerId: id.Gordin, data: jpeg(4) })).status, 401);
  assert.equal((await up({}, { data: jpeg(4) })).status, 401);
  assert.equal((await up({ 'x-pin': pin }, { playerId: id.Gordin, data: 'data:image/png;base64,AAAA' })).status, 400);
  assert.equal((await up({ 'x-pin': pin }, { playerId: id.Gordin, data: jpeg(5, 95000) })).status, 400, 'grande demais');
  assert.equal((await up({ 'x-pin': pin }, { playerId: 'p999', data: jpeg(5) })).status, 400);
  people = await roster();
  assert.deepEqual(people.find((p) => p.name === 'Gordin').photos, [`${id.Gordin}-1`, `${id.Gordin}-2`]);
  assert.deepEqual(people.find((p) => p.name === 'Wata').photos, [`${id.Wata}-1`]);
  t = await tv();
  assert.deepEqual(t.faces.Gordin, [`${id.Gordin}-1`, `${id.Gordin}-2`]);
  assert.equal(t.faces.Lucas, undefined);

  // a imagem volta igual, e o navegador pode guardar
  const img = await fetch(`${base}/api/photo/${id.Gordin}-2`);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/jpeg');
  assert.match(img.headers.get('cache-control'), /immutable/);
  const bytes = Buffer.from(await img.arrayBuffer());
  assert.equal(bytes.length, 600);
  assert.equal(bytes[5], 2);
  assert.equal((await fetch(`${base}/api/photo/${id.Gordin}-99`)).status, 404);
  assert.equal((await fetch(`${base}/api/photo/..%2Fstate`)).status, 404);

  // limite de 20 por pessoa
  for (let i = 3; i <= 20; i += 1) assert.equal((await up({ 'x-pin': pin }, { playerId: id.Gordin, data: jpeg(i) })).status, 200);
  assert.equal((await up({ 'x-pin': pin }, { playerId: id.Gordin, data: jpeg(21) })).status, 400);

  // apagar uma: some da lista e do armazenamento; o número não é reaproveitado
  await admin('photoRemove', { playerId: id.Gordin, n: 2 });
  await admin('photoRemove', { playerId: id.Gordin, n: 2 }, 400);
  assert.equal((await fetch(`${base}/api/photo/${id.Gordin}-2`)).status, 404);
  const next = await up({ 'x-pin': pin }, { playerId: id.Gordin, data: jpeg(21) });
  assert.equal(next.data.key, `${id.Gordin}-21`);

  // --- foto de destaque: vem na frente da lista; apagar tira o destaque; dá pra marcar já no envio
  const gordinFirst = async () => (await roster()).find((x) => x.name === 'Gordin').photos[0];
  await admin('photoCover', { playerId: id.Gordin, n: 7 });
  assert.equal(await gordinFirst(), `${id.Gordin}-7`);
  assert.equal((await adminView()).players.find((x) => x.name === 'Gordin').cover, 7);
  await admin('photoCover', { playerId: id.Gordin, n: 99 }, 400);
  await admin('photoRemove', { playerId: id.Gordin, n: 7 });
  assert.equal(await gordinFirst(), `${id.Gordin}-1`);
  const cov = await up({ 'x-pin': pin }, { playerId: id.Gordin, data: jpeg(22), cover: true });
  assert.equal(cov.data.key, `${id.Gordin}-22`);
  assert.equal(await gordinFirst(), `${id.Gordin}-22`);
  assert.equal((await tv()).faces.Gordin[0], `${id.Gordin}-22`);

  // --- quem entrou digitando o nome pode ser cadastrado depois: continua no jogo e passa a ficar no cadastro
  await admin('playerAddMany', { text: 'ze' });
  await admin('playerAdd', { name: 'Zé' }, 400);
  a = await adminView();
  const zeRow = a.players.find((p) => p.name === 'Zé');
  assert.ok(zeRow.registered && !zeRow.away);
  assert.equal(a.players.length, 6);
  assert.equal((await call('GET', '/api/state', { 'x-token': ze.data.token })).status, 200);

  // --- soltar cadastro: a pessoa sai e o nome volta a ficar livre
  await admin('playerRelease', { playerId: id.Lucas });
  assert.equal((await call('GET', '/api/state', { 'x-token': lucas.data.token })).status, 401);
  assert.equal((await roster()).find((p) => p.name === 'Lucas').away, true);
  assert.equal((await call('POST', '/api/join', {}, { playerId: id.Lucas, lang: 'pt' })).status, 200);

  // --- tirar alguém apaga as fotos dele
  await admin('playerRemove', { playerId: id.Wata });
  assert.equal((await fetch(`${base}/api/photo/${id.Wata}-1`)).status, 404);

  // --- zerar partida: cadastro e fotos ficam, quem entrou digitando sai, ninguém está "no jogo"
  await admin('resetGame', { confirm: 'ZERAR' });
  a = await adminView();
  assert.deepEqual(a.players.map((p) => p.name), ['Lucas', 'Gordin', 'Birão', 'Gringo', 'Zé']);
  assert.ok(a.players.every((p) => p.away && p.credits === a.settings.startCredits));
  assert.equal(a.players.find((p) => p.name === 'Gordin').photos.length, 20);
  assert.equal(a.players.find((p) => p.name === 'Gordin').cover, 22);
  assert.equal((await fetch(`${base}/api/photo/${id.Gordin}-1`)).status, 200);
  assert.equal((await call('GET', '/api/state', { 'x-token': gringo.data.token })).status, 401);
  // pessoa nova depois de zerar não reaproveita o número de ninguém
  const novo = await call('POST', '/api/join', {}, { name: 'Novato', lang: 'pt' });
  assert.equal(novo.status, 200);
  const ids = (await roster()).map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(!ids.slice(0, 5).includes(ids[5]) && ids[5] !== id.Wata);

  // --- a foto troca a cada pergunta: o contador anda quando entra uma pergunta nova, e não a cada tela da mesma
  a = await adminView();
  const [c1, c2] = a.categories.filter((c) => !c.surprise && c.status === 'pending');
  const t0 = (await tv()).turn;
  await admin('catOpen', { catId: c1.id });
  assert.equal((await tv()).turn, t0 + 1);
  assert.equal((await call('GET', '/api/state', { 'x-token': novo.data.token })).data.turn, t0 + 1);
  await admin('catClose', { catId: c1.id });
  await admin('catReveal', { catId: c1.id });
  await admin('stage', { mode: 'lobby' });
  assert.equal((await tv()).turn, t0 + 1);
  await admin('catOpen', { catId: c2.id });
  assert.equal((await tv()).turn, t0 + 2);
  // só quem tem destaque marcado fica com a mesma foto quando ganha
  assert.deepEqual((await tv()).covers, ['Gordin']);

  // --- música do jogo: o painel envia em pedaços e o telão baixa igualzinho
  const song = Buffer.alloc(600000);
  for (let i = 0; i < song.length; i += 1) song[i] = (i * 31 + (i >> 8)) & 255;
  const PIECE = 261000;
  const sendSong = async (v, bytes, name) => {
    const n = Math.ceil(bytes.length / PIECE);
    for (let i = 0; i < n; i += 1) {
      const r = await call('POST', '/api/music', { 'x-pin': pin }, { v, i, n, data: bytes.subarray(i * PIECE, (i + 1) * PIECE).toString('base64'), name, size: bytes.length });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      if (i < n - 1) assert.notEqual(((await tv()).music || {}).v, v, 'a música só vale depois do último pedaço');
    }
    return n;
  };
  const getSong = async (m) => Buffer.concat(await Promise.all(Array.from({ length: m.n }, async (_, i) => { const r = await fetch(`${base}/api/music/${m.v}/${i}`); assert.equal(r.status, 200); return Buffer.from(await r.arrayBuffer()); })));
  assert.equal((await tv()).music, null);
  assert.equal((await call('POST', '/api/music', { 'x-pin': '0000' }, { v: '1700000000001', i: 0, n: 1, data: 'AAAA' })).status, 401, 'sem a senha do painel não envia');
  assert.equal((await call('POST', '/api/music', { 'x-pin': pin }, { v: '1700000000001', i: 3, n: 2, data: 'AAAA' })).status, 400);
  assert.equal((await call('POST', '/api/music', { 'x-pin': pin }, { v: '1700000000001', i: 0, n: 1, data: 'não é base64!' })).status, 400);
  assert.equal(await sendSong('1700000000001', song, 'batida'), 3);
  let m = (await tv()).music;
  assert.deepEqual(m, { v: '1700000000001', n: 3 });
  assert.ok((await getSong(m)).equals(song), 'a música baixada é igual à enviada');
  assert.equal((await adminView()).settings.music.name, 'batida');
  // trocar: a nova vale e os pedaços da antiga somem
  const song2 = Buffer.from(song).reverse().subarray(0, 300000);
  await sendSong('1700000000002', song2, 'outra');
  m = (await tv()).music;
  assert.deepEqual(m, { v: '1700000000002', n: 2 });
  assert.ok((await getSong(m)).equals(song2));
  assert.equal((await fetch(`${base}/api/music/1700000000001/0`)).status, 404);
  // zerar a partida não apaga a música; tirar apaga
  await admin('resetGame', { confirm: 'ZERAR' });
  assert.deepEqual((await tv()).music, m);
  assert.ok((await getSong(m)).equals(song2));
  await admin('musicRemove');
  assert.equal((await tv()).music, null);
  assert.equal((await fetch(`${base}/api/music/${m.v}/0`)).status, 404);

  // --- música de vitória de cada pessoa
  people = await roster();
  const who = Object.fromEntries(people.map((p) => [p.name, p.id]));
  const sendFor = async (v, bytes, playerId, start) => {
    const n = Math.ceil(bytes.length / PIECE);
    for (let i = 0; i < n; i += 1) {
      const r = await call('POST', '/api/music', { 'x-pin': pin }, { v, i, n, data: bytes.subarray(i * PIECE, (i + 1) * PIECE).toString('base64'), name: 'tema', size: bytes.length, playerId, start });
      if (r.status !== 200) return r.status;
    }
    return 200;
  };
  assert.deepEqual((await tv()).songs, {});
  assert.equal(await sendFor('1700000000010', song2, 'p999', 0), 400, 'pessoa que não existe');
  assert.equal((await call('POST', '/api/music', { 'x-pin': pin }, { v: '1700000000010', i: 0, n: 1, data: 'AAAA', scope: 'person' })).status, 400, 'música de pessoa sem dizer de quem não vira a música do jogo');
  assert.equal(await sendFor('1700000000011', song2, who.Gordin, 20), 200);
  assert.equal(await sendFor('1700000000012', song, who.Lucas, '126.44'), 200);
  let songs = (await tv()).songs;
  assert.deepEqual(songs, { Gordin: { v: '1700000000011', n: 2, start: 20 }, Lucas: { v: '1700000000012', n: 3, start: 126.4 } });
  assert.ok((await getSong(songs.Gordin)).equals(song2));
  assert.ok((await getSong(songs.Lucas)).equals(song));
  assert.equal((await tv()).music, null, 'música de pessoa não vira a música do jogo');
  a = await adminView();
  assert.equal(a.players.find((p) => p.name === 'Gordin').song.start, 20);
  assert.equal(a.players.find((p) => p.name === 'Birão').song, null);
  // mudar o segundo, trocar o arquivo, zerar a partida e tirar
  await admin('songSet', { playerId: who.Gordin, start: 7.5 });
  await admin('songSet', { playerId: who['Birão'], start: 3 }, 400);
  assert.equal((await tv()).songs.Gordin.start, 7.5);
  assert.equal(await sendFor('1700000000013', song, who.Gordin, 1), 200);
  assert.equal((await fetch(`${base}/api/music/1700000000011/0`)).status, 404, 'a música antiga da pessoa some');
  await admin('resetGame', { confirm: 'ZERAR' });
  songs = (await tv()).songs;
  assert.deepEqual(Object.keys(songs).sort(), ['Gordin', 'Lucas']);
  assert.ok((await getSong(songs.Gordin)).equals(song));
  await admin('songRemove', { playerId: who.Gordin });
  assert.equal((await fetch(`${base}/api/music/1700000000013/0`)).status, 404);
  await admin('playerRemove', { playerId: who.Lucas });
  assert.deepEqual((await tv()).songs, {});
  assert.equal((await fetch(`${base}/api/music/1700000000012/0`)).status, 404, 'tirar a pessoa apaga a música dela');

  server.close();
  fs.rmSync(process.env.JACK_DATA, { recursive: true, force: true });
  console.log(`OK: cadastro e fotos passaram (${HOSTED ? 'versão hospedada' : 'servidor do Mac'}).`);
})().catch((e) => { console.error(e); process.exit(1); });
