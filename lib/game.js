'use strict';
// Jack Awards — regras do jogo + servidor local (Mac; celulares e telão pelo Wi-Fi).
// Na versão hospedada (Vercel), api/index.mjs usa as mesmas regras e guarda a partida num banco.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const DEFAULTS = require('../defaults');
const translate = require('./translate.js');

let QRCode = null;
try { QRCode = require('qrcode'); } catch (e) { console.warn('Aviso: rode "npm install" para ter QR Code.'); }

const PORT = Number(process.env.PORT) || 2027;
const DATA_DIR = process.env.JACK_DATA || path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'state.json');
const PHOTO_DIR = path.join(DATA_DIR, 'fotos');
// Onde cada arquivo guardado fora da partida mora no Mac: fotos em data/fotos, pedaços da música em data/musica.
const blobFile = (key) => (key.startsWith('musica-') ? path.join(DATA_DIR, 'musica', key + '.bin') : path.join(PHOTO_DIR, key + '.jpg'));
const PUBLIC = path.join(__dirname, '..', 'public');
// Hospedado: a partida fica num banco externo; nada de arquivo, relógio próprio ou túnel.
const EXTERNAL = process.env.JACK_EXTERNAL_STORE === '1';
// JACK_PIN (4 a 8 números): senha fixa do painel. Obrigatória na versão hospedada.
const ENV_PIN = /^\d{4,8}$/.test(process.env.JACK_PIN || '') ? process.env.JACK_PIN : '';

class GameError extends Error {
  constructor(pt, en) { super(pt); this.pt = pt; this.en = en || pt; }
}
const fail = (pt, en) => { throw new GameError(pt, en); };
const L = (pt, en) => ({ pt, en: en || pt });
const clone = (x) => JSON.parse(JSON.stringify(x));
const clean = (s, max) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);
const int = (v, min, max) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < min || n > max) fail('Número inválido.', 'Invalid number.');
  return n;
};
function shuffle(list) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---------------------------------------------------------------- estado

function freshState(keep) {
  const k = keep || {};
  return {
    seq: k.seq || 1,
    settings: k.settings || {
      startCredits: 10,
      auxilio: 3,
      prices: { correio: 1, propina: 2, tribunal: 2, habeas: 2, dedoduro: 3, revelar: 3, sabotagem: 4 },
      buy: { reais: 5, credits: 5, max: 2 },
      rewards: { minigame: 3, bolao: [5, 3, 2], tribunal: 2, mico: 2 },
      pix: { key: '', name: '', city: '' },
      pin: String(crypto.randomInt(1000, 10000)),
      dedoSeconds: 30,
      maxExtras: 2,
    },
    content: k.content || {
      eununca: clone(DEFAULTS.eununca),
      matamata: clone(DEFAULTS.matamata),
      bingo: clone(DEFAULTS.bingo),
      quotes: [],
    },
    categories: (k.categories || DEFAULTS.categories).map((c, i) => ({
      id: 'k' + i, pt: c.pt, en: c.en || c.pt, options: c.options || null,
      status: 'pending', votes: {}, extras: [], winners: [],
    })),
    players: k.players || {}, order: k.order || [],
    bolao: { status: 'open', picks: {}, paid: false },
    stage: { mode: 'lobby' },
    poll: null,
    queue: [], purchases: [], dedos: [], inbox: {},
    bingo: { active: false, cards: {}, claims: [] },
    mata: { active: false, q: [], progress: {}, pairs: {}, score: {} },
    quiz: {}, capsule: [], pot: 0, flash: null,
  };
}

function load() {
  if (EXTERNAL) return freshState();
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (e) {
    return freshState();
  }
}

let S = load();
let saveTimer = null;
let dirty = false;
let pendingBackup = null;
function writeNow() {
  if (EXTERNAL) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(S));
  fs.renameSync(tmp, FILE);
}
// Cada pergunta nova que vai pro telão anda uma casa em S.turn, e é ele que escolhe qual foto de cada pessoa aparece.
// Conta por pergunta (e não por tela) pra passar por todas as fotos, uma de cada vez, igual em todos os aparelhos.
function bumpTurn() {
  const st = S.stage || {};
  const voting = (S.categories || []).find((c) => c.status === 'voting');
  const key = (voting && voting.id) || st.catId || st.itemId || (st.mode === 'poll' && S.poll ? S.poll.id : '') || (st.mode === 'mata' ? 'mata' : '') || (st.mode === 'ranking' ? `r-${st.kind}` : '');
  if (key && key !== S.turnKey) { S.turnKey = key; S.turn = (S.turn || 0) + 1; }
}
// Quando a tela do telão muda, anota a hora: o piloto automático conta o tempo de cada tela a partir daqui.
function stampStage() {
  const st = S.stage || {};
  const sig = [st.mode, st.catId || st.itemId || st.kind || '', st.step || ''].join('|');
  if (sig !== S.stageSig) { S.stageSig = sig; S.stageAt = Date.now(); }
}
function save() {
  bumpTurn();
  stampStage();
  dirty = true;
  if (EXTERNAL || saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; try { writeNow(); } catch (e) { console.error('Erro ao salvar:', e.message); } }, 150);
}

const nid = (prefix) => prefix + (S.seq++).toString(36);
const players = () => S.order.map((id) => S.players[id]).filter(Boolean);
// Cadastrado pelo apresentador e ainda não entrou pelo celular: pode ser votado, mas não vota nem conta como "faltando".
const present = () => players().filter((p) => !p.away);
const pname = (id) => (S.players[id] ? S.players[id].name : '???');
const price = (k) => S.settings.prices[k];

// "at" no futuro: o recado só aparece no celular quando chegar a hora (o vencedor não descobre antes do telão).
function notify(pid, pt, en, at) {
  if (!S.players[pid]) return;
  const box = S.inbox[pid] || (S.inbox[pid] = []);
  box.unshift({ id: nid('n'), pt, en: en || pt, t: at || Date.now() });
  if (box.length > 15) box.length = 15;
}
function flash(pt, en) { S.flash = { id: nid('f'), pt, en: en || pt, t: Date.now() }; }

function charge(p, n) {
  if (p.credits < n) fail(`Créditos insuficientes: precisa de ${n}.`, `Not enough credits: you need ${n}.`);
  p.credits -= n;
  p.spent += n;
  if (p.credits === 0 && !p.auxUsed) {
    p.auxUsed = true;
    p.credits += S.settings.auxilio;
    notify(p.id,
      `Auxílio Emergencial: você zerou e ganhou +${S.settings.auxilio} créditos. Só acontece uma vez!`,
      `Emergency Aid: you hit zero and got +${S.settings.auxilio} credits. One time only!`);
  }
}
function refund(pid, n) {
  const p = S.players[pid];
  if (!p) return;
  p.credits += n;
  p.spent = Math.max(0, p.spent - n);
}

// ---------------------------------------------------------------- categorias

// As perguntas que começam com "Quem é mais provável" são do jogo Quem É Mais Provável, não da premiação:
// têm lista própria no painel, não contam prêmio nem entram no Bolão.
const LIKELY = 'quem e mais provavel';
const likely = (c) => String(c.pt).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim().startsWith(LIKELY);
const inDeck = (c, deck) => !c.surprise && likely(c) === (deck === 'likely');

function findCat(id) {
  const c = S.categories.find((x) => x.id === id);
  if (!c) fail('Categoria não encontrada.', 'Category not found.');
  return c;
}
function catOptions(cat) {
  if (cat.options) return cat.options;
  return players().map((p) => ({ id: p.id, pt: p.name, en: p.name }));
}
function optLabel(cat, id) {
  const o = catOptions(cat).find((x) => x.id === id);
  return o ? L(o.pt, o.en) : L('???');
}
function tally(cat) {
  const t = {};
  Object.values(cat.votes).forEach((o) => { t[o] = (t[o] || 0) + 1; });
  cat.extras.forEach((e) => { t[e.target] = (t[e.target] || 0) + 1; });
  return t;
}
function ranked(cat) {
  const t = tally(cat);
  return catOptions(cat).map((o) => ({ id: o.id, pt: o.pt, en: o.en, n: t[o.id] || 0 }))
    .filter((o) => o.n > 0).sort((a, b) => b.n - a.n);
}
function catVoters(cat) { return present().filter((p) => !p.silenced); }
function checkVote(p, cat, target) {
  if (cat.status !== 'voting') fail('A votação está fechada.', 'Voting is closed.');
  if (p.silenced) fail('Você foi eliminado no Paredão e não vota nesta categoria.', "You were eliminated in the Hot Seat and can't vote in this category.");
  if (!catOptions(cat).some((o) => o.id === target)) fail('Opção inválida.', 'Invalid option.');
  if (!cat.options && target === p.id) fail('Não vale votar em você mesmo.', "You can't vote for yourself.");
}

function bolaoScores() {
  const done = S.categories.filter((c) => c.status === 'revealed' && inDeck(c, 'awards'));
  return present().map((p) => {
    const pk = S.bolao.picks[p.id] || {};
    return { id: p.id, name: p.name, value: done.filter((c) => c.winners.includes(pk[c.id])).length };
  }).sort((a, b) => b.value - a.value);
}

// ---------------------------------------------------------------- enquetes genéricas

const YES_NO = [{ id: 'yes', pt: 'Sim', en: 'Yes' }, { id: 'no', pt: 'Não', en: 'No' }];

function playerOptions(exclude) {
  return players().filter((p) => !(exclude || []).includes(p.id)).map((p) => ({ id: p.id, pt: p.name, en: p.name }));
}
function openPoll(poll) {
  if (S.categories.some((c) => c.status === 'voting')) fail('Feche a votação da categoria antes.', 'Close the category vote first.');
  if (S.poll && S.poll.status === 'open') fail('Já existe uma votação aberta. Feche antes.', 'There is already an open vote.');
  S.poll = Object.assign({ id: nid('q'), sub: null, answers: {}, status: 'open', excluded: [], meta: {} }, poll);
  S.stage = { mode: 'poll' };
}
function pollEligible(q) { return present().filter((p) => !q.excluded.includes(p.id)); }

function closePoll() {
  const q = S.poll;
  if (!q || q.status !== 'open') return;
  q.status = 'result';
  const counts = {};
  Object.values(q.answers).forEach((o) => { counts[o] = (counts[o] || 0) + 1; });
  q.counts = counts;
  q.outcome = {};
  if (q.kind === 'paredao') {
    const max = Math.max(0, ...q.options.map((o) => counts[o.id] || 0));
    const top = q.options.filter((o) => (counts[o.id] || 0) === max);
    const out = max > 0 ? top[crypto.randomInt(top.length)] : null;
    if (out && S.players[out.id]) {
      S.players[out.id].silenced = true;
      q.outcome.out = out.id;
      notify(out.id, 'Você foi eliminado no Paredão: fica sem votar na próxima categoria.', "You were eliminated in the Hot Seat: you can't vote in the next category.");
    }
  } else if (q.kind === 'tribunal') {
    const guilty = (counts.guilty || 0) > (counts.innocent || 0);
    const a = S.players[q.meta.author];
    const t = S.players[q.meta.target];
    q.outcome.guilty = guilty;
    if (a && t) {
      const loser = guilty ? t : a;
      const winner = guilty ? a : t;
      const amt = Math.min(S.settings.rewards.tribunal, loser.credits);
      loser.credits -= amt;
      winner.credits += amt;
      q.outcome.amount = amt;
      notify(winner.id, `Tribunal: você ganhou a causa e levou +${amt} créditos de ${loser.name}.`, `Court: you won the case and took +${amt} credits from ${loser.name}.`);
      notify(loser.id, `Tribunal: você perdeu a causa e pagou ${amt} créditos pra ${winner.name}.`, `Court: you lost the case and paid ${amt} credits to ${winner.name}.`);
    }
  } else if (q.kind === 'quote') {
    let hits = 0;
    for (const [pid, opt] of Object.entries(q.answers)) {
      if (opt === q.meta.author) { hits++; S.quiz[pid] = (S.quiz[pid] || 0) + 1; }
    }
    q.outcome.hits = hits;
  } else if (q.kind === 'impeachment') {
    const yes = counts.yes || 0;
    q.outcome.passed = yes > (counts.no || 0) && yes >= 2;
  }
}

// ---------------------------------------------------------------- bingo e mata-mata

const BINGO_LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];
function bingoCard(p) {
  if (!S.bingo.active) return null;
  let card = S.bingo.cards[p.id];
  if (!card) {
    card = { cells: shuffle(S.bingo.items).slice(0, 9), marks: Array(9).fill(false) };
    S.bingo.cards[p.id] = card;
    save();
  }
  return card;
}
const bingoHasLine = (card) => BINGO_LINES.some((l) => l.every((i) => card.marks[i]));

function mataFor(p) {
  const m = S.mata;
  if (!m.active) return null;
  const i = m.progress[p.id] || 0;
  if (i >= m.q.length) return { done: true, total: m.q.length };
  let pair = m.pairs[p.id];
  if (!pair || pair.i !== i) {
    const others = shuffle(players().filter((x) => x.id !== p.id));
    if (others.length < 2) return { done: true, total: m.q.length };
    pair = { i, a: others[0].id, b: others[1].id };
    m.pairs[p.id] = pair;
    save(); // o par sorteado precisa ficar guardado: é ele que a resposta vai conferir
  }
  return {
    done: false, i, total: m.q.length, q: m.q[i],
    a: { id: pair.a, name: pname(pair.a) }, b: { id: pair.b, name: pname(pair.b) },
  };
}

// ---------------------------------------------------------------- rankings do telão

function ranking(kind) {
  const all = players();
  const ps = present();
  if (kind === 'credits') {
    return { title: L('Ranking de Créditos', 'Credit Ranking'), unit: L('créditos', 'credits'),
      rows: ps.map((p) => ({ name: p.name, value: p.credits })).sort((a, b) => b.value - a.value) };
  }
  if (kind === 'corrupto') {
    return { title: L('Corrupto do Ano', 'Most Corrupt of the Year'), unit: L('créditos gastos', 'credits spent'),
      rows: ps.map((p) => ({ name: p.name, value: p.spent })).filter((r) => r.value > 0).sort((a, b) => b.value - a.value) };
  }
  if (kind === 'bolao') {
    return { title: L('Ranking do Bolão', 'Betting Pool Ranking'), unit: L('acertos', 'correct picks'), rows: bolaoScores() };
  }
  if (kind === 'quiz') {
    return { title: L('Quem Disse Isso? — Placar', 'Who Said It? — Scoreboard'), unit: L('acertos', 'correct'),
      rows: ps.map((p) => ({ name: p.name, value: S.quiz[p.id] || 0 })).sort((a, b) => b.value - a.value) };
  }
  if (kind === 'mata') {
    return { title: L('Mata-Mata — Ranking Final', 'Face-Off — Final Ranking'), unit: L('% de vezes escolhido', '% of times picked'),
      rows: all.map((p) => {
        const sc = S.mata.score[p.id] || { w: 0, s: 0 };
        return { name: p.name, value: sc.s ? Math.round((sc.w / sc.s) * 100) : 0, suffix: '%' };
      }).sort((a, b) => b.value - a.value) };
  }
  if (kind === 'awards') {
    return { title: L('Mais Premiados da Noite', 'Most Awarded of the Night'), unit: L('prêmios', 'awards'), rows: awardRows() };
  }
  if (kind === 'likely') {
    return { title: L('Os Mais Prováveis da Noite', 'Most Likely of the Night'), unit: L('vezes escolhido', 'times picked'), rows: awardRows('likely') };
  }
  fail('Ranking desconhecido.');
}
// Quantos prêmios cada pessoa levou (só categorias em que se vota em gente).
function awardRows(deck) {
  const n = {};
  S.categories.forEach((c) => {
    if (c.status === 'revealed' && !c.options && likely(c) === (deck === 'likely')) (c.winners || []).forEach((id) => { if (S.players[id]) n[id] = (n[id] || 0) + 1; });
  });
  return players().filter((p) => n[p.id]).map((p) => ({ name: p.name, value: n[p.id] })).sort((a, b) => b.value - a.value);
}
// Lista pronta pra colar no grupo.
function winnersText() {
  const done = S.categories.filter((c) => c.status === 'revealed' && (c.winners || []).length);
  if (!done.length) return '';
  const line = (icon) => (c) => `${icon} ${c.pt}${/[?!.]$/.test(c.pt) ? '' : ':'} ${c.winners.map((id) => optLabel(c, id).pt).join(' e ')}${c.winners.length > 1 ? ' (empate)' : ''}`;
  const awards = done.filter((c) => !likely(c));
  const guesses = done.filter(likely);
  const top = awardRows().slice(0, 5).map((r) => `${r.name} (${r.value})`).join(', ');
  const out = [];
  if (awards.length) out.push('*JACK AWARDS — GANHADORES*', '', ...awards.map(line('🏆')));
  if (top) out.push('', `👑 Mais premiados: ${top}`);
  if (guesses.length) out.push(...(out.length ? [''] : []), '*QUEM É MAIS PROVÁVEL*', '', ...guesses.map(line('🎯')));
  return out.join('\n');
}

// ---------------------------------------------------------------- Pix (copia e cola)

function tlv(id, v) { return id + String(v.length).padStart(2, '0') + v; }
function crc16(str) {
  let c = 0xffff;
  for (const b of Buffer.from(str, 'utf8')) {
    c ^= b << 8;
    for (let i = 0; i < 8; i++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff;
  }
  return c.toString(16).toUpperCase().padStart(4, '0');
}
function pixCode() {
  const { key, name, city } = S.settings.pix;
  if (!key) return '';
  const ascii = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]/g, '').trim();
  const body = tlv('00', '01')
    + tlv('26', tlv('00', 'br.gov.bcb.pix') + tlv('01', key.trim()))
    + tlv('52', '0000') + tlv('53', '986')
    + tlv('54', Number(S.settings.buy.reais).toFixed(2))
    + tlv('58', 'BR')
    + tlv('59', (ascii(name) || 'JACK AWARDS').slice(0, 25))
    + tlv('60', (ascii(city) || 'BRASIL').slice(0, 15).toUpperCase())
    + tlv('62', tlv('05', '***'))
    + '6304';
  return body + crc16(body);
}

// ---------------------------------------------------------------- ações dos jogadores

const PLAYER = {
  setLang(p, a) { p.lang = a.lang === 'en' ? 'en' : 'pt'; },

  vote(p, a) {
    const cat = findCat(a.catId);
    checkVote(p, cat, a.target);
    if (cat.votes[p.id]) fail('Seu voto já foi confirmado: não dá pra trocar.', "Your vote is already confirmed: it can't be changed.");
    cat.votes[p.id] = a.target;
    cat.lastAt = Date.now();
  },

  propina(p, a) {
    const cat = findCat(a.catId);
    checkVote(p, cat, a.target);
    if (!cat.votes[p.id]) fail('Vote primeiro, depois suborne.', 'Vote first, bribe later.');
    if (cat.extras.filter((e) => e.voter === p.id).length >= S.settings.maxExtras) {
      fail(`Limite de ${S.settings.maxExtras} votos comprados por categoria.`, `Limit of ${S.settings.maxExtras} bought votes per category.`);
    }
    charge(p, price('propina'));
    cat.extras.push({ voter: p.id, target: a.target });
    cat.lastAt = Date.now();
    flash('💸 Alguém acabou de pagar propina por um voto extra…', '💸 Someone just paid a bribe for an extra vote…');
  },

  bolaoPick(p, a) {
    if (S.bolao.status !== 'open') fail('As apostas do Bolão estão fechadas.', 'Betting Pool picks are closed.');
    const cat = findCat(a.catId);
    if (cat.surprise) fail('Categoria inválida.', 'Invalid category.');
    if (!catOptions(cat).some((o) => o.id === a.target)) fail('Opção inválida.', 'Invalid option.');
    (S.bolao.picks[p.id] || (S.bolao.picks[p.id] = {}))[cat.id] = a.target;
  },

  pollAnswer(p, a) {
    const q = S.poll;
    if (!q || q.id !== a.pollId || q.status !== 'open') fail('Essa votação já fechou.', 'That vote is closed.');
    if (q.excluded.includes(p.id)) fail('Você não vota nessa.', "You can't vote on this one.");
    if (!q.options.some((o) => o.id === a.option)) fail('Opção inválida.', 'Invalid option.');
    q.answers[p.id] = a.option;
  },

  correio(p, a) {
    const text = clean(a.text, 220);
    if (text.length < 3) fail('Escreva o recado.', 'Write your message.');
    charge(p, price('correio'));
    S.queue.push({ id: nid('m'), type: 'correio', author: p.id, text, textEn: clean(a.textEn, 220), status: 'pending', cost: price('correio') });
  },

  tribunal(p, a) {
    const text = clean(a.text, 220);
    if (!S.players[a.target] || a.target === p.id) fail('Escolha quem você vai processar.', 'Pick who you are suing.');
    if (text.length < 3) fail('Escreva a acusação.', 'Write the accusation.');
    charge(p, price('tribunal'));
    S.queue.push({ id: nid('m'), type: 'tribunal', author: p.id, target: a.target, text, textEn: clean(a.textEn, 220), status: 'pending', cost: price('tribunal') });
  },

  sabotagem(p, a) {
    const text = clean(a.text, 90);
    if (!S.players[a.target]) fail('Escolha o alvo.', 'Pick your target.');
    if (text.length < 3) fail('Escreva o nome da categoria.', 'Write the category name.');
    charge(p, price('sabotagem'));
    S.queue.push({ id: nid('m'), type: 'sabotagem', author: p.id, target: a.target, text, textEn: clean(a.textEn, 120), status: 'pending', cost: price('sabotagem') });
  },

  dedoduro(p, a) {
    const cat = findCat(a.catId);
    if (cat.status !== 'revealed' || cat.options || cat.surprise) fail('O Dedo-Duro só vale em categoria já revelada.', 'Snitch only works on a revealed category.');
    if (S.dedos.some((d) => d.cat === cat.id && d.requester === p.id)) fail('Você já usou o Dedo-Duro nesta categoria.', 'You already used Snitch on this category.');
    const voters = {};
    for (const [v, t] of Object.entries(cat.votes)) if (t === p.id && S.players[v]) voters[v] = false;
    cat.extras.forEach((e) => { if (e.target === p.id && S.players[e.voter]) voters[e.voter] = false; });
    if (!Object.keys(voters).length) fail('Ninguém votou em você nesta categoria.', 'Nobody voted for you in this category.');
    charge(p, price('dedoduro'));
    const secs = S.settings.dedoSeconds;
    S.dedos.push({ id: nid('d'), cat: cat.id, requester: p.id, voters, endsAt: Date.now() + secs * 1000, status: 'open' });
    Object.keys(voters).forEach((v) => notify(v,
      `🚨 ${p.name} acionou o Dedo-Duro em "${cat.pt}". Você tem ${secs}s pra pagar Habeas Corpus e esconder seu nome.`,
      `🚨 ${p.name} used Snitch on "${cat.en}". You have ${secs}s to pay Habeas Corpus and hide your name.`));
    flash(`🕵️ Alguém acionou o Dedo-Duro em "${cat.pt}"…`, `🕵️ Someone used Snitch on "${cat.en}"…`);
  },

  habeas(p, a) {
    const d = S.dedos.find((x) => x.id === a.dedoId);
    if (!d || d.status !== 'open' || !(p.id in d.voters)) fail('Tarde demais.', 'Too late.');
    if (d.voters[p.id]) fail('Você já está protegido.', 'You are already protected.');
    charge(p, price('habeas'));
    d.voters[p.id] = true;
    flash('🔒 Alguém pagou Habeas Corpus pra se esconder…', '🔒 Someone paid Habeas Corpus to stay hidden…');
  },

  revelar(p) {
    const q = S.poll;
    if (!q || q.kind !== 'correio' || q.authorShown) fail('Não tem recado pra revelar agora.', 'There is no message to reveal right now.');
    charge(p, price('revelar'));
    q.authorShown = true;
    q.revealedBy = p.id;
    if (q.status === 'open') closePoll();
  },

  buy(p) {
    const b = S.settings.buy;
    const pending = S.purchases.filter((x) => x.player === p.id && x.status === 'pending').length;
    if (pending) fail('Você já tem uma compra aguardando confirmação.', 'You already have a purchase waiting for confirmation.');
    if (p.bought >= b.max) fail(`Limite de ${b.max} compras por pessoa.`, `Limit of ${b.max} purchases per person.`);
    S.purchases.push({ id: nid('b'), player: p.id, status: 'pending', t: Date.now() });
  },

  cancelBuy(p) {
    const x = S.purchases.find((y) => y.player === p.id && y.status === 'pending');
    if (x) x.status = 'cancelled';
  },

  veto(p) {
    if (p.vetoUsed) fail('Você já usou seu veto.', 'You already used your veto.');
    const q = S.poll;
    const st = S.stage;
    let what = null;
    if (q && q.kind === 'tribunal' && q.status === 'open' && q.meta.target === p.id) {
      S.poll = null;
      what = L('o julgamento', 'the trial');
    } else if (st.mode === 'surprise' && st.step === 'tease') {
      const item = S.queue.find((x) => x.id === st.itemId);
      if (item && item.target === p.id) { item.status = 'done'; what = L('a categoria surpresa', 'the surprise category'); }
    }
    if (!what) fail('Não tem nada pra vetar agora.', 'There is nothing to veto right now.');
    p.vetoUsed = true;
    S.stage = { mode: 'text', pt: '🚫 VETADO!', en: '🚫 VETOED!', subPt: `${p.name} usou o veto e cancelou ${what.pt}.`, subEn: `${p.name} used their veto and cancelled ${what.en}.` };
  },

  mataPick(p, a) {
    const m = S.mata;
    const pair = m.pairs[p.id];
    const i = m.progress[p.id] || 0;
    if (!m.active || !pair || pair.i !== i || ![pair.a, pair.b].includes(a.choice)) fail('Rodada inválida.', 'Invalid round.');
    for (const id of [pair.a, pair.b]) {
      const sc = m.score[id] || (m.score[id] = { w: 0, s: 0 });
      sc.s++;
      if (id === a.choice) sc.w++;
    }
    m.progress[p.id] = i + 1;
    delete m.pairs[p.id];
  },

  bingoMark(p, a) {
    const card = bingoCard(p);
    const i = Number(a.i);
    if (!card || !(i >= 0 && i < 9)) fail('Bingo não está valendo.', 'Bingo is not running.');
    card.marks[i] = !card.marks[i];
  },

  bingoClaim(p) {
    const card = bingoCard(p);
    if (!card || !bingoHasLine(card)) fail('Você ainda não fechou uma linha.', "You haven't completed a line yet.");
    if (S.bingo.claims.some((c) => c.player === p.id && c.status !== 'rejected')) fail('Você já gritou bingo.', 'You already called bingo.');
    S.bingo.claims.push({ id: nid('g'), player: p.id, status: 'pending' });
    flash(`🎉 BINGO! ${p.name} diz que fechou uma linha. O apresentador confere!`, `🎉 BINGO! ${p.name} claims a full line. The host will check!`);
  },

  capsule(p, a) {
    const text = clean(a.text, 300);
    if (text.length < 3) fail('Escreva sua previsão.', 'Write your prediction.');
    S.capsule = S.capsule.filter((c) => c.player !== p.id);
    S.capsule.push({ player: p.id, name: p.name, text, t: new Date().toISOString() });
    if (!EXTERNAL) {
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(path.join(DATA_DIR, 'capsula-2027.json'), JSON.stringify(S.capsule, null, 2));
      } catch (e) { /* o estado principal também guarda */ }
    }
  },

  impeach(p) {
    if (p.impeachUsed) fail('Você já pediu impeachment hoje.', 'You already called for impeachment tonight.');
    openPoll({
      kind: 'impeachment',
      title: L('Impeachment do apresentador?', 'Impeach the host?'),
      sub: L(`${p.name} abriu o pedido. Se passar, o apresentador paga um mico.`, `${p.name} filed the request. If it passes, the host does a dare.`),
      options: YES_NO, endsAt: Date.now() + 45000,
    });
    p.impeachUsed = true;
  },
};

// ---------------------------------------------------------------- ações do apresentador

function queueItem(id, type) {
  const item = S.queue.find((x) => x.id === id);
  if (!item || (type && item.type !== type)) fail('Item não encontrado.');
  return item;
}
function needPlayer(id) {
  const p = S.players[id];
  if (!p) fail('Jogador não encontrado.');
  return p;
}
function parseLines(text, max) {
  return String(text || '').split('\n').map((line) => {
    const [pt, en] = line.split('|').map((s) => clean(s, 160));
    return pt ? { pt, en: en || pt } : null;
  }).filter(Boolean).slice(0, max);
}

const ADMIN = {
  // --- cerimônia
  catOpen(a) {
    const cat = findCat(a.catId);
    if (cat.status === 'revealed') fail('Essa categoria já foi revelada.');
    if (S.categories.some((c) => c.status === 'voting' && c.id !== cat.id)) fail('Feche a categoria que está em votação antes.');
    if (S.poll && S.poll.status === 'open') closePoll();
    if (!cat.options && players().length < 2) fail('Precisa de pelo menos 2 jogadores.');
    cat.status = 'voting';
    cat.openedAt = Date.now();
    if (S.bolao.status === 'open' && !likely(cat)) S.bolao.status = 'locked';
    S.stage = { mode: 'category', catId: cat.id, step: 'voting' };
  },
  catClose(a) {
    const cat = findCat(a.catId);
    if (cat.status !== 'voting') fail('Essa categoria não está em votação.');
    cat.status = 'closed';
    players().forEach((p) => { p.silenced = false; });
    S.stage = { mode: 'category', catId: cat.id, step: 'closed' };
  },
  catTop3(a) {
    const cat = findCat(a.catId);
    if (cat.status !== 'closed') fail('Feche a votação antes.');
    S.stage = { mode: 'category', catId: cat.id, step: 'top3' };
  },
  catReveal(a) {
    const cat = findCat(a.catId);
    if (cat.status !== 'closed') fail('Feche a votação antes.');
    const r = ranked(cat);
    cat.winners = r.length ? r.filter((o) => o.n === r[0].n).map((o) => o.id) : [];
    cat.status = 'revealed';
    S.stage = { mode: 'category', catId: cat.id, step: 'winner' };
    // Suspense: o vencedor só aparece daqui a pouco, cravado no drop da música do telão.
    if (cat.winners.length) S.stage.dropAt = Date.now() + DROP_MS;
    if (!cat.options) {
      cat.winners.forEach((id) => (likely(cat)
        ? notify(id, `🎯 A galera escolheu você: "${cat.pt}"`, `🎯 The crowd picked you: "${cat.en}"`, S.stage.dropAt)
        : notify(id, `🏆 Você ganhou "${cat.pt}". Prepare o discurso!`, `🏆 You won "${cat.en}". Get your speech ready!`, S.stage.dropAt)));
    }
  },
  catShow(a) {
    const cat = findCat(a.catId);
    if (cat.status !== 'revealed') fail('Categoria ainda não revelada.');
    S.stage = { mode: 'category', catId: cat.id, step: 'winner' };
  },
  catRedo(a) {
    const cat = findCat(a.catId);
    Object.assign(cat, { status: 'pending', votes: {}, extras: [], winners: [] });
    if (S.stage.catId === cat.id) S.stage = { mode: 'lobby' };
  },
  // Recomeça a cerimônia inteira: todas as perguntas voltam a "aguardando", sem votos. Pessoas, fotos e créditos ficam.
  // a.deck: 'likely' recomeça só o Quem É Mais Provável; sem ele, só a premiação.
  catRedoAll(a) {
    const deck = a && a.deck === 'likely' ? 'likely' : 'awards';
    const mine = (c) => (deck === 'likely' ? likely(c) : !likely(c));
    S.categories.filter(mine).forEach((c) => { Object.assign(c, { status: 'pending', votes: {}, extras: [], winners: [] }); delete c.openedAt; delete c.lastAt; });
    if (deck === 'awards') {
      S.dedos = S.dedos.filter((d) => { const c = S.categories.find((x) => x.id === d.cat); return c && likely(c); });
      players().forEach((p) => { p.silenced = false; });
      if (S.bolao.status !== 'open' && !S.bolao.paid) S.bolao.status = 'open';
    } else S.dedos = S.dedos.filter((d) => { const c = S.categories.find((x) => x.id === d.cat); return c && !likely(c); });
    S.auto = { on: false };
    const cur = S.categories.find((c) => c.id === S.stage.catId);
    if ((S.stage.mode === 'category' && (!cur || mine(cur))) || (deck === 'awards' && S.stage.mode === 'surprise') || (S.stage.mode === 'ranking' && S.stage.kind === deck)) S.stage = { mode: 'lobby' };
  },
  // Perguntas do Quem É Mais Provável: uma por linha. Pode escrever só o final ("de ser pai"): o começo entra sozinho.
  likelyAdd(a) {
    const text = String(a.text || '').split('\n').map((l) => {
      const [pt, en] = l.split('|').map((x) => x.trim());
      if (!pt) return '';
      const full = likely({ pt }) ? pt : `Quem é mais provável ${pt.replace(/^['"\s]+/, '')}`;
      return (/[?]$/.test(full) ? full : full + '?') + (en ? ` | ${en}` : '');
    }).filter(Boolean).join('\n');
    ADMIN.catAddMany({ text });
  },
  catAdd(a) {
    const pt = clean(a.pt, 80);
    if (!pt) fail('Escreva o nome da categoria.');
    const opts = parseLines(a.options, 12).map((o, i) => ({ id: 'o' + i, pt: o.pt, en: o.en }));
    if (opts.length === 1) fail('Coloque pelo menos 2 opções, ou deixe vazio pra votar nos jogadores.');
    S.categories.push({ id: nid('k'), pt, en: clean(a.en, 120) || pt, options: opts.length ? opts : null, status: 'pending', votes: {}, extras: [], winners: [] });
  },
  // Várias categorias de uma vez: uma por linha, "português | inglês". Todas votam nos jogadores.
  // Pula as que já existem (compara sem acento e sem maiúsculas).
  catAddMany(a) {
    const fold = (t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const have = new Set(S.categories.map((c) => fold(c.pt)));
    let added = 0;
    for (const line of parseLines(a.text, 200)) {
      const pt = clean(line.pt, 80);
      if (!pt || have.has(fold(pt))) continue;
      if (S.categories.length >= 150) fail('O jogo já tem 150 categorias. Exclua algumas antes de adicionar mais.');
      have.add(fold(pt));
      S.categories.push({ id: nid('k'), pt, en: clean(line.en, 120) || pt, options: null, status: 'pending', votes: {}, extras: [], winners: [] });
      added += 1;
    }
    if (!added) fail('Nenhuma categoria nova: cole uma por linha, e as que já existem são puladas.');
  },
  catEdit(a) {
    const cat = findCat(a.catId);
    const pt = clean(a.pt, 80);
    if (!pt) fail('Escreva o nome da categoria.');
    cat.pt = pt;
    cat.en = clean(a.en, 120) || pt;
  },
  catDelete(a) {
    const cat = findCat(a.catId);
    S.categories = S.categories.filter((c) => c.id !== cat.id);
    if (S.stage.catId === cat.id) S.stage = { mode: 'lobby' };
  },

  // --- bolão
  bolaoStatus(a) {
    if (!['open', 'locked'].includes(a.status)) fail('Status inválido.');
    S.bolao.status = a.status;
  },
  bolaoPay() {
    if (S.bolao.paid) fail('Os prêmios do Bolão já foram pagos.');
    const top = bolaoScores().filter((r) => r.value > 0).slice(0, 3);
    if (!top.length) fail('Ninguém pontuou no Bolão ainda.');
    top.forEach((r, i) => {
      const n = S.settings.rewards.bolao[i] || 0;
      S.players[r.id].credits += n;
      notify(r.id, `Bolão: você ficou em ${i + 1}º e ganhou +${n} créditos.`, `Betting Pool: you placed #${i + 1} and won +${n} credits.`);
    });
    S.bolao.paid = true;
    S.stage = { mode: 'ranking', kind: 'bolao' };
  },

  // --- moderação
  queueApprove(a) {
    const item = queueItem(a.id);
    if (item.status !== 'pending') fail('Esse item já foi tratado.');
    item.status = 'approved';
    item.textEn = clean(a.textEn, 220) || item.textEn || '';
  },
  queueReject(a) {
    const item = queueItem(a.id);
    if (!['pending', 'approved'].includes(item.status)) fail('Esse item já foi tratado.');
    item.status = 'rejected';
    refund(item.author, item.cost);
    notify(item.author, 'O apresentador barrou um envio seu. Os créditos voltaram.', 'The host blocked one of your submissions. Credits refunded.');
  },
  queueShow(a) {
    const item = queueItem(a.id);
    if (item.status !== 'approved') fail('Aprove o item antes.');
    if (item.type === 'correio') {
      openPoll({ kind: 'correio', title: L(item.text, item.textEn || item.text), sub: L('Quem escreveu isso?', 'Who wrote this?'), options: playerOptions(), meta: { itemId: item.id, author: item.author }, authorShown: false });
    } else if (item.type === 'tribunal') {
      if (!S.players[item.author] || !S.players[item.target]) fail('Uma das partes saiu do jogo.');
      openPoll({
        kind: 'tribunal',
        title: L(`${pname(item.author)} processa ${pname(item.target)}`, `${pname(item.author)} sues ${pname(item.target)}`),
        sub: L(item.text, item.textEn || item.text),
        options: [{ id: 'guilty', pt: 'Culpado', en: 'Guilty' }, { id: 'innocent', pt: 'Inocente', en: 'Not guilty' }],
        excluded: [item.author, item.target], meta: { itemId: item.id, author: item.author, target: item.target },
      });
    } else {
      if (!S.players[item.target]) fail('O alvo saiu do jogo.');
      if (S.categories.some((c) => c.status === 'voting')) fail('Feche a votação da categoria antes.');
      if (S.poll && S.poll.status === 'open') fail('Feche a votação aberta antes.');
      S.stage = { mode: 'surprise', itemId: item.id, step: 'tease' };
      return;
    }
    item.status = 'done';
  },
  surpriseReveal() {
    const st = S.stage;
    if (st.mode !== 'surprise' || st.step !== 'tease') fail('Não tem categoria surpresa no telão.');
    const item = queueItem(st.itemId);
    item.status = 'done';
    st.step = 'reveal';
    S.categories.push({ id: nid('k'), pt: item.text, en: item.textEn || item.text, options: null, status: 'revealed', votes: {}, extras: [], winners: [item.target], surprise: true });
    notify(item.target, `🎯 Sabotagem: te deram o prêmio surpresa "${item.text}".`, `🎯 Sabotage: you were handed the surprise award "${item.textEn || item.text}".`);
  },

  // --- enquetes e jogos
  pollClose() {
    if (!S.poll || S.poll.status !== 'open') fail('Não tem votação aberta.');
    closePoll();
  },
  pollCustom(a) {
    const title = clean(a.pt, 160);
    if (!title) fail('Escreva a pergunta.');
    const opts = parseLines(a.options, 10).map((o, i) => ({ id: 'o' + i, pt: o.pt, en: o.en }));
    if (opts.length === 1) fail('Coloque pelo menos 2 opções, ou deixe vazio pra votar nos jogadores.');
    openPoll({ kind: 'custom', title: L(title, clean(a.en, 200) || title), options: opts.length ? opts : playerOptions() });
  },
  paredao(a) {
    let ids = Array.isArray(a.ids) ? a.ids.filter((id) => S.players[id]) : [];
    if (!ids.length) ids = shuffle(present().map((p) => p.id)).slice(0, 3);
    if (ids.length !== 3) fail('Escolha exatamente 3 jogadores (ou nenhum, pra sortear).');
    if (present().length < 4) fail('Precisa de pelo menos 4 jogadores no jogo.');
    openPoll({
      kind: 'paredao', title: L('Paredão: quem sai?', 'Hot Seat: who gets eliminated?'),
      sub: L('O eliminado fica sem votar na próxima categoria.', "Whoever is eliminated can't vote in the next category."),
      options: ids.map((id) => ({ id, pt: pname(id), en: pname(id) })), excluded: ids,
    });
  },
  eununca(a) {
    const item = S.content.eununca[Number(a.i)];
    if (!item) fail('Frase não encontrada.');
    openPoll({
      kind: 'eununca', title: L(item.pt, item.en), sub: L('Responda escondido. O telão mostra só o número.', 'Answer in secret. The screen only shows the count.'),
      options: [{ id: 'yes', pt: 'Eu já 😈', en: 'I have 😈' }, { id: 'no', pt: 'Eu nunca 😇', en: 'Never 😇' }],
    });
  },
  quoteAdd(a) {
    const text = clean(a.text, 220);
    const author = clean(a.author, 30);
    if (!text || !author) fail('Preencha a frase e quem disse.');
    S.content.quotes.push({ id: nid('f'), text, textEn: clean(a.textEn, 220), author, used: false });
  },
  quoteDelete(a) { S.content.quotes = S.content.quotes.filter((q) => q.id !== a.id); },
  quoteStart(a) {
    const quote = S.content.quotes.find((q) => q.id === a.id);
    if (!quote) fail('Frase não encontrada.');
    const author = players().find((p) => p.name.toLowerCase() === quote.author.toLowerCase());
    if (!author) fail(`"${quote.author}" precisa estar no jogo com esse mesmo nome.`);
    openPoll({
      kind: 'quote', title: L(`“${quote.text}”`, `“${quote.textEn || quote.text}”`), sub: L('Quem disse isso?', 'Who said it?'),
      options: playerOptions(), excluded: [author.id], meta: { author: author.id },
    });
    quote.used = true;
  },
  quizPay() {
    const top = players().map((p) => ({ p, n: S.quiz[p.id] || 0 })).sort((x, y) => y.n - x.n)[0];
    if (!top || !top.n) fail('Ninguém pontuou no quiz ainda.');
    const n = S.settings.rewards.minigame;
    top.p.credits += n;
    notify(top.p.id, `Quem Disse Isso?: você foi o campeão e ganhou +${n} créditos.`, `Who Said It?: you are the champion and won +${n} credits.`);
    S.stage = { mode: 'ranking', kind: 'quiz' };
    S.quizPaid = true;
  },
  mataStart() {
    if (players().length < 3) fail('Precisa de pelo menos 3 jogadores.');
    if (!S.content.matamata.length) fail('Cadastre perguntas do Mata-Mata.');
    if (S.categories.some((c) => c.status === 'voting')) fail('Feche a votação da categoria antes.');
    if (S.poll && S.poll.status === 'open') closePoll();
    S.mata = { active: true, q: clone(S.content.matamata), progress: {}, pairs: {}, score: {} };
    S.stage = { mode: 'mata' };
  },
  mataEnd() {
    if (!S.mata.active) fail('O Mata-Mata não está rodando.');
    S.mata.active = false;
    S.stage = { mode: 'ranking', kind: 'mata' };
  },
  bingoStart() {
    if (S.content.bingo.length < 9) fail('O Bingo precisa de pelo menos 9 itens.');
    S.bingo = { active: true, items: clone(S.content.bingo), cards: {}, claims: [] };
    flash('🎱 Bingo do Rolê valendo! Abra a aba Jogos no celular.', '🎱 Party Bingo is on! Open the Games tab on your phone.');
  },
  bingoStop() { S.bingo.active = false; },
  bingoConfirm(a) {
    const c = S.bingo.claims.find((x) => x.id === a.id);
    if (!c || c.status !== 'pending') fail('Pedido não encontrado.');
    const p = needPlayer(c.player);
    if (a.ok) {
      c.status = 'confirmed';
      const n = S.settings.rewards.minigame;
      p.credits += n;
      notify(p.id, `Bingo confirmado: +${n} créditos.`, `Bingo confirmed: +${n} credits.`);
      flash(`✅ Bingo de ${p.name} confirmado: +${n} créditos!`, `✅ ${p.name}'s bingo confirmed: +${n} credits!`);
    } else {
      c.status = 'rejected';
      notify(p.id, 'O apresentador não confirmou seu bingo.', 'The host did not confirm your bingo.');
    }
  },

  // --- telão
  // Abertura do jogo: o telão apresenta o elenco no ritmo da música e solta o logo no drop.
  introStart() {
    if (S.categories.some((c) => c.status === 'voting')) fail('Feche a votação aberta antes da abertura.');
    S.stage = { mode: 'intro', at: Date.now() + INTRO_LEAD };
  },
  stage(a) {
    if (a.mode === 'lobby') S.stage = { mode: 'lobby' };
    else if (a.mode === 'ranking') { ranking(a.kind); S.stage = { mode: 'ranking', kind: a.kind }; }
    else if (a.mode === 'text') {
      const pt = clean(a.pt, 140);
      if (!pt) fail('Escreva o texto.');
      S.stage = { mode: 'text', pt, en: clean(a.en, 180) || '', subPt: '', subEn: '' };
    } else fail('Tela desconhecida.');
  },

  // --- jogadores, créditos e Pix
  credit(a) {
    const p = needPlayer(a.playerId);
    const n = int(a.amount, -50, 50);
    p.credits = Math.max(0, p.credits + n);
    const why = clean(a.reason, 60);
    notify(p.id,
      `O apresentador ${n >= 0 ? 'te deu +' + n : 'tirou ' + -n} crédito(s)${why ? ': ' + why : ''}.`,
      `The host ${n >= 0 ? 'gave you +' + n : 'took ' + -n} credit(s)${why ? ': ' + why : ''}.`);
  },
  playerRemove(a) {
    const p = needPlayer(a.playerId);
    photoTrash.push(...photoKeys(p), ...musicKeys(p.song));
    delete S.players[p.id];
    S.order = S.order.filter((id) => id !== p.id);
  },
  // Cadastro: a pessoa já aparece com nome e foto, e entra tocando no próprio rosto.
  playerAdd(a) { addPerson(a.name); },
  playerAddMany(a) {
    const names = String(a.text || '').split(/[\n,;]+/).map((n) => clean(n, 18)).filter((n) => n.length >= 2);
    if (!names.length) fail('Escreva os nomes, um por linha.');
    let added = 0;
    for (const n of names) { const have = findByName(n); if (!have || !have.registered) { addPerson(n); added += 1; } }
    if (!added) fail('Essas pessoas já estão cadastradas.');
  },
  // Alguém entrou no lugar errado: solta o cadastro pra pessoa certa entrar.
  playerRelease(a) {
    const p = needPlayer(a.playerId);
    p.away = true;
    p.token = '';
  },
  photoRemove(a) {
    const p = needPlayer(a.playerId);
    const n = Number(a.n);
    if (!(p.photos || []).includes(n)) fail('Foto não encontrada.');
    p.photos = p.photos.filter((x) => x !== n);
    if (p.cover === n) delete p.cover;
    photoTrash.push(`${p.id}-${n}`);
  },
  photoCover(a) {
    const p = needPlayer(a.playerId);
    const n = Number(a.n);
    if (!(p.photos || []).includes(n)) fail('Foto não encontrada.');
    if (p.cover === n) delete p.cover; else p.cover = n;
  },
  purchase(a) {
    const x = S.purchases.find((y) => y.id === a.id);
    if (!x || x.status !== 'pending') fail('Compra não encontrada.');
    const p = needPlayer(x.player);
    if (a.ok) {
      x.status = 'confirmed';
      p.bought++;
      p.credits += S.settings.buy.credits;
      S.pot += S.settings.buy.reais;
      notify(p.id, `Pix confirmado: +${S.settings.buy.credits} créditos.`, `Payment confirmed: +${S.settings.buy.credits} credits.`);
    } else {
      x.status = 'rejected';
      notify(p.id, 'O apresentador não encontrou seu Pix. Fale com ele.', "The host couldn't find your payment. Talk to them.");
    }
  },

  // --- configuração
  autoStart(a) {
    const deck = a && a.deck === 'likely' ? 'likely' : 'awards';
    if (!S.categories.some((c) => inDeck(c, deck) && c.status !== 'revealed')) fail(deck === 'likely' ? 'Todas as perguntas já foram reveladas. Use "Recomeçar" pra jogar de novo.' : 'Todas as categorias já foram reveladas.');
    if (players().length < 2) fail('Precisa de pelo menos 2 pessoas.');
    S.auto = { on: true, deck };
    stampStage();
    S.stageAt = Date.now() - AUTO.other; // começa já, sem esperar o tempo da tela atual
  },
  autoStop() { S.auto = { on: false }; },
  musicRemove() {
    if (S.settings.music) photoTrash.push(...musicKeys(S.settings.music));
    delete S.settings.music;
  },
  // Música de vitória de cada pessoa: toca no telão, a partir do segundo marcado, quando ela ganha sozinha.
  songSet(a) {
    const p = needPlayer(a.playerId);
    if (!p.song) fail('Essa pessoa ainda não tem música.');
    p.song.start = songStart(a.start);
  },
  songRemove(a) {
    const p = needPlayer(a.playerId);
    if (p.song) photoTrash.push(...musicKeys(p.song));
    delete p.song;
  },
  settings(a) {
    const s = S.settings;
    if (a.autoSeconds != null && a.autoSeconds !== '') s.autoSeconds = int(a.autoSeconds, 15, 600);
    if (a.prices) for (const k of Object.keys(s.prices)) if (a.prices[k] != null && a.prices[k] !== '') s.prices[k] = int(a.prices[k], 0, 50);
    if (a.startCredits != null && a.startCredits !== '') s.startCredits = int(a.startCredits, 0, 100);
    if (a.auxilio != null && a.auxilio !== '') s.auxilio = int(a.auxilio, 0, 50);
    if (a.buyCredits != null && a.buyCredits !== '') s.buy.credits = int(a.buyCredits, 1, 100);
    if (a.buyReais != null && a.buyReais !== '') s.buy.reais = int(a.buyReais, 1, 500);
    if (a.buyMax != null && a.buyMax !== '') s.buy.max = int(a.buyMax, 0, 20);
    if (a.pix) s.pix = { key: clean(a.pix.key, 80), name: clean(a.pix.name, 25), city: clean(a.pix.city, 15) };
    if (a.autoTranslate != null) s.autoTranslate = !!a.autoTranslate;
    if (a.pin) {
      if (ENV_PIN) fail('Nesta versão a senha do painel é a variável JACK_PIN, lá no Vercel.');
      if (!/^\d{4,8}$/.test(a.pin)) fail('A senha do painel precisa ter de 4 a 8 números.');
      s.pin = a.pin;
    }
  },
  content(a) {
    if (!['eununca', 'matamata', 'bingo'].includes(a.kind)) fail('Lista desconhecida.');
    S.content[a.kind] = parseLines(a.text, 60);
  },
  resetGame(a) {
    if (a.confirm !== 'ZERAR') fail('Digite ZERAR para confirmar.');
    if (EXTERNAL) pendingBackup = JSON.stringify(S);
    else {
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(path.join(DATA_DIR, `backup-${Date.now()}.json`), JSON.stringify(S));
      } catch (e) { /* segue sem backup */ }
    }
    // O cadastro (pessoas e fotos) fica; quem entrou digitando o nome sai. Todo mundo volta a "não entrou".
    const kept = players().filter((p) => p.registered || photoKeys(p).length);
    players().filter((p) => !kept.includes(p)).forEach((p) => photoTrash.push(...musicKeys(p.song)));
    const people = {};
    kept.forEach((p) => { people[p.id] = person(p.name, { id: p.id, lang: p.lang, photos: p.photos || [], photoSeq: p.photoSeq || 0, cover: p.cover || 0, registered: true }); if (p.song) people[p.id].song = p.song; });
    S = freshState({ seq: S.seq, settings: S.settings, content: S.content, categories: S.categories.filter((c) => !c.surprise), players: people, order: kept.map((p) => p.id) });
    S.content.quotes.forEach((q) => { q.used = false; });
  },
};

// ---------------------------------------------------------------- entrada de jogadores

// "Vitoria" e "Vitória" são a mesma pessoa: compara sem acento e sem maiúsculas.
const fold = (t) => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const findByName = (name) => players().find((p) => fold(p.name) === fold(name));
function person(name, extra) {
  return Object.assign({
    id: '', name, lang: 'pt', token: '',
    code: String(crypto.randomInt(100, 1000)),
    credits: S.settings.startCredits, spent: 0, bought: 0,
    auxUsed: false, vetoUsed: false, impeachUsed: false, silenced: false,
    away: true, registered: false, photos: [], photoSeq: 0,
  }, extra || {});
}
function addPerson(rawName) {
  const name = clean(rawName, 18);
  if (name.length < 2) fail('Escreva o nome da pessoa.');
  const have = findByName(name);
  // Já entrou digitando o nome: passa a fazer parte do cadastro (e fica quando a partida for zerada).
  if (have && !have.registered) { have.registered = true; return have; }
  if (have) fail(`${name} já está cadastrado(a).`);
  if (S.order.length >= 60) fail('O jogo está cheio.', 'The game is full.');
  const p = person(name, { id: nid('p'), registered: true });
  S.players[p.id] = p;
  S.order.push(p.id);
  return p;
}

function join(a) {
  const lang = a.lang === 'en' ? 'en' : 'pt';
  let existing = null;
  let name = '';
  if (a.playerId) {
    existing = S.players[a.playerId];
    if (!existing) fail('Essa pessoa não está mais no cadastro.', 'That person is no longer on the list.');
    name = existing.name;
  } else {
    name = clean(a.name, 18);
    if (name.length < 2) fail('Escreva seu nome.', 'Type your name.');
    existing = findByName(name);
  }
  if (existing) {
    // Cadastrado que ainda não entrou: entra direto. Quem já entrou só volta com o código.
    if (!existing.away && String(a.code || '') !== existing.code) {
      const err = new GameError(
        'Esse nome já está no jogo. Se é você voltando, peça seu código de retorno ao apresentador.',
        'That name is already in the game. If it is you coming back, ask the host for your return code.');
      err.needCode = true;
      throw err;
    }
    const first = existing.away;
    existing.away = false;
    existing.token = crypto.randomBytes(16).toString('hex');
    existing.lang = lang;
    if (first) flash(`👋 ${existing.name} entrou no jogo!`, `👋 ${existing.name} joined the game!`);
    return existing;
  }
  if (S.order.length >= 60) fail('O jogo está cheio.', 'The game is full.');
  const p = person(name, { id: nid('p'), lang, token: crypto.randomBytes(16).toString('hex'), away: false });
  S.players[p.id] = p;
  S.order.push(p.id);
  flash(`👋 ${name} entrou no jogo!`, `👋 ${name} joined the game!`);
  return p;
}

// ---------------------------------------------------------------- fotos
// Cada pessoa pode ter várias fotos, que as telas vão alternando. A imagem em si fica fora da partida
// (arquivo no Mac, linha própria no banco); aqui só a lista de números. Chave da imagem: "<pessoa>-<número>".
const PHOTO_MAX = 90000; // bytes por imagem (o celular já manda reduzida)
const PHOTOS_PER_PERSON = 20;
let photoTrash = []; // fotos apagadas, para remover do banco depois de gravar
// A foto de destaque (cover) vem sempre na frente: é a que aparece na entrada e quando a pessoa ganha.
const photoKeys = (p) => {
  const list = p.photos || [];
  const first = list.includes(p.cover) ? [p.cover] : [];
  return first.concat(list.filter((n) => n !== p.cover)).map((n) => `${p.id}-${n}`);
};
function decodePhoto(data) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(data || ''));
  const buf = m ? Buffer.from(m[1], 'base64') : null;
  if (!buf || buf.length < 200 || buf.length > PHOTO_MAX || buf[0] !== 0xff || buf[1] !== 0xd8) fail('Não deu pra usar essa foto. Tente outra.', "Couldn't use that photo. Try another one.");
  return buf;
}
// O apresentador mexe nas fotos de qualquer um; o jogador, só nas próprias.
function photoWho(r) {
  const deny = (error) => ({ deny: { code: 401, body: { error } } });
  if (r.headers['x-pin']) {
    if (!adminAllowed(r)) return deny(adminDenied(r));
    return { p: needPlayer((r.body || {}).playerId) };
  }
  const p = byToken(r.headers['x-token']);
  return p ? { p } : deny(L('Entre no jogo de novo.', 'Please join the game again.'));
}
// Confere sem mudar nada: de quem é, se a imagem serve e qual número ela vai receber.
function photoCheck(r) {
  const w = photoWho(r);
  if (w.deny) return w;
  if ((w.p.photos || []).length >= PHOTOS_PER_PERSON) fail(`Cada pessoa pode ter até ${PHOTOS_PER_PERSON} fotos. Apague uma antes.`, `Up to ${PHOTOS_PER_PERSON} photos per person. Delete one first.`);
  const n = (w.p.photoSeq || 0) + 1;
  return { id: w.p.id, n, key: `${w.p.id}-${n}`, buf: decodePhoto((r.body || {}).data) };
}

// Música do jogo: o apresentador envia pelo painel, em pedaços (o Vercel não aceita um arquivo grande de uma vez),
// e o telão baixa sozinho. Cada envio tem um número de versão; só o último pedaço faz a música valer.
const MUSIC_PART = 360000; // letras de um pedaço (uns 256 KB de áudio)
const MUSIC_PARTS = 48; // até uns 12 MB
const MUSIC_KEY = /^musica-\d{6,15}-\d{1,2}$/;
const musicKeys = (m) => Array.from({ length: (m && m.n) || 0 }, (_, i) => `musica-${m.v}-${i}`);
function musicCheck(r) {
  if (!adminAllowed(r)) return { deny: { code: 401, body: { error: adminDenied(r) } } };
  const b = r.body || {};
  const v = String(b.v || '');
  const i = Number(b.i);
  const n = Number(b.n);
  const data = String(b.data || '');
  if (!/^\d{6,15}$/.test(v) || !Number.isInteger(i) || !Number.isInteger(n) || n < 1 || n > MUSIC_PARTS || i < 0 || i >= n) fail('Envio da música inválido.');
  if (!data || data.length > MUSIC_PART || !/^[A-Za-z0-9+/]+=*$/.test(data)) fail('Esse pedaço da música veio quebrado. Tente de novo.');
  if ((b.scope === 'person' || b.playerId != null) && !S.players[b.playerId]) fail('Pessoa não encontrada.');
  return { key: `musica-${v}-${i}`, buf: Buffer.from(data, 'base64'), v, i, n };
}
// Em que segundo da música de uma pessoa o trecho dela começa (o drop).
const songStart = (v) => { const x = Math.round(Number(v) * 10) / 10; return x >= 0 && x <= 3600 ? x : 0; };

// ---------------------------------------------------------------- visões (o que cada tela recebe)

function lanIp() {
  const nets = os.networkInterfaces();
  const all = [];
  for (const [name, list] of Object.entries(nets)) {
    for (const n of list || []) if (n.family === 'IPv4' && !n.internal) all.push({ name, address: n.address });
  }
  const pick = all.find((n) => n.name === 'en0') || all[0];
  return pick ? pick.address : '127.0.0.1';
}
// JACK_URL: endereço público (túnel ou hospedagem). Sem ele, vale o endereço do Wi-Fi.
let PUBLIC_URL = String(process.env.JACK_URL || '').trim().replace(/\/+$/, '');
const joinUrl = () => PUBLIC_URL || `http://${lanIp()}:${PORT}`;

function pollResult(q) {
  const total = Object.keys(q.answers).length;
  const rows = q.options.map((o) => {
    const n = (q.counts && q.counts[o.id]) || 0;
    return { id: o.id, pt: o.pt, en: o.en, n, pct: total ? Math.round((n / total) * 100) : 0 };
  });
  const r = { total, kind: q.kind };
  if (q.kind === 'eununca') { r.yes = (q.counts && q.counts.yes) || 0; return r; }
  r.rows = q.kind === 'paredao' || q.kind === 'tribunal' || q.kind === 'impeachment' ? rows : rows.filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
  if (q.kind === 'paredao') r.out = q.outcome.out ? pname(q.outcome.out) : null;
  if (q.kind === 'tribunal') Object.assign(r, { guilty: q.outcome.guilty, amount: q.outcome.amount || 0, accuser: pname(q.meta.author), defendant: pname(q.meta.target) });
  if (q.kind === 'quote') Object.assign(r, { correct: pname(q.meta.author), hits: q.outcome.hits });
  if (q.kind === 'impeachment') r.passed = q.outcome.passed;
  return r;
}

function tvState() {
  const st = S.stage;
  const ps = players();
  const lobby = () => ps.map((p) => ({ name: p.name, away: !!p.away }));
  const faces = {};
  ps.forEach((p) => { if (photoKeys(p).length) faces[p.name] = photoKeys(p); });
  const out = {
    mode: st.mode, pot: S.pot, joinUrl: joinUrl(), playerCount: present().length, faces, turn: S.turn || 0,
    auto: !!(S.auto && S.auto.on),
    covers: ps.filter((p) => (p.photos || []).includes(p.cover)).map((p) => p.name),
    flash: S.flash && Date.now() - S.flash.t < 9000 ? S.flash : null,
    bingo: S.bingo.active,
    music: S.settings.music ? { v: S.settings.music.v, n: S.settings.music.n } : null,
    songs: Object.fromEntries(ps.filter((p) => p.song).map((p) => [p.name, { v: p.song.v, n: p.song.n, start: p.song.start || 0 }])),
  };
  if (st.mode === 'lobby') {
    out.players = lobby();
    out.bolao = S.bolao.status;
  } else if (st.mode === 'category') {
    const cat = S.categories.find((c) => c.id === st.catId);
    if (!cat) { out.mode = 'lobby'; out.players = lobby(); return out; }
    const voters = catVoters(cat);
    out.cat = L(cat.pt, cat.en);
    out.likely = likely(cat);
    out.step = st.step;
    out.voted = voters.filter((p) => cat.votes[p.id]).length;
    out.total = voters.length;
    out.missing = voters.filter((p) => !cat.votes[p.id]).map((p) => p.name);
    if (out.auto && st.step === 'voting') out.autoLeft = Math.max(0, Math.ceil(((cat.openedAt || S.stageAt || 0) + autoMax() - Date.now()) / 1000));
    if (st.step === 'top3') {
      out.top3 = ranked(cat).slice(0, 3).map((o) => L(o.pt, o.en)).sort((a, b) => a.pt.localeCompare(b.pt));
    }
    if (st.step === 'winner') {
      const t = tally(cat);
      out.winners = cat.winners.map((id) => Object.assign(optLabel(cat, id), { n: t[id] || 0 }));
      out.totalVotes = Object.values(t).reduce((x, y) => x + y, 0);
      const left = (st.dropAt || 0) - Date.now();
      if (left > 0) out.dropIn = left; // o telão segura o vencedor e mostra no instante exato
    }
  } else if (st.mode === 'poll') {
    const q = S.poll;
    if (!q) { out.mode = 'lobby'; out.players = lobby(); return out; }
    const el = pollEligible(q);
    out.poll = {
      kind: q.kind, title: q.title, sub: q.sub, status: q.status,
      options: q.options.map((o) => L(o.pt, o.en)),
      answered: el.filter((p) => q.answers[p.id]).length, total: el.length,
      missing: el.filter((p) => !q.answers[p.id]).map((p) => p.name),
      endsAt: q.endsAt || null,
      author: q.authorShown ? pname(q.meta.author) : null,
      revealedBy: q.authorShown ? pname(q.revealedBy) : null,
      revealPrice: price('revelar'),
    };
    if (q.status === 'result') out.poll.result = pollResult(q);
  } else if (st.mode === 'surprise') {
    const item = S.queue.find((x) => x.id === st.itemId);
    out.surprise = { title: L(item.text, item.textEn || item.text), step: st.step, target: st.step === 'reveal' ? pname(item.target) : null };
  } else if (st.mode === 'ranking') {
    out.ranking = ranking(st.kind);
    out.rankKind = st.kind;
  } else if (st.mode === 'text') {
    Object.assign(out, { pt: st.pt, en: st.en, subPt: st.subPt, subEn: st.subEn });
  } else if (st.mode === 'intro') {
    out.intro = { t: Date.now() - st.at, cast: ps.map((p) => p.name) };
  } else if (st.mode === 'mata') {
    out.mata = { done: present().filter((p) => (S.mata.progress[p.id] || 0) >= S.mata.q.length).length, total: present().length };
  }
  return out;
}

function playerState(p) {
  const st = S.stage;
  const q = S.poll;
  const t = Date.now();
  let now = { type: 'wait', mode: st.mode };
  const votingCat = S.categories.find((c) => c.status === 'voting');
  if (votingCat) {
    now = {
      type: 'vote', catId: votingCat.id, title: L(votingCat.pt, votingCat.en), silenced: p.silenced, people: !votingCat.options,
      options: catOptions(votingCat).filter((o) => votingCat.options || o.id !== p.id),
      myVote: votingCat.votes[p.id] || null,
      myExtras: votingCat.extras.filter((e) => e.voter === p.id).length,
    };
  } else if (q && q.status === 'open') {
    now = {
      type: 'poll', pollId: q.id, kind: q.kind, title: q.title, sub: q.sub,
      excluded: q.excluded.includes(p.id), options: q.options, myAnswer: q.answers[p.id] || null,
    };
  } else if (q && q.status === 'result' && st.mode === 'poll' && q.kind === 'correio' && !q.authorShown) {
    now = { type: 'reveal', title: q.title };
  } else if (S.mata.active) {
    const m = mataFor(p);
    now = m && !m.done ? Object.assign({ type: 'mata' }, m) : { type: 'wait', mode: 'mataDone' };
  }

  let canVeto = false;
  if (!p.vetoUsed) {
    if (q && q.kind === 'tribunal' && q.status === 'open' && q.meta.target === p.id) canVeto = true;
    if (st.mode === 'surprise' && st.step === 'tease') {
      const item = S.queue.find((x) => x.id === st.itemId);
      if (item && item.target === p.id) canVeto = true;
    }
  }

  const tallies = {};
  const cats = S.categories.filter((c) => inDeck(c, 'awards')).map((c) => {
    const v = { id: c.id, pt: c.pt, en: c.en, status: c.status, custom: !!c.options };
    if (S.bolao.status === 'open') v.options = catOptions(c);
    if (c.status === 'revealed') {
      v.winners = c.winners.map((id) => optLabel(c, id));
      if (!c.options) {
        tallies[c.id] = tally(c);
        v.votesForMe = tallies[c.id][p.id] || 0;
        v.dedoUsed = S.dedos.some((d) => d.cat === c.id && d.requester === p.id);
      }
    }
    return v;
  });

  const card = bingoCard(p);
  const purchase = S.purchases.find((x) => x.player === p.id && x.status === 'pending');
  return {
    ok: true, now, canVeto, cats, turn: S.turn || 0,
    me: { id: p.id, name: p.name, lang: p.lang, photos: photoKeys(p), credits: p.credits, bought: p.bought, vetoUsed: p.vetoUsed, impeachUsed: p.impeachUsed },
    players: players().map((x) => ({ id: x.id, name: x.name, photos: photoKeys(x), away: !!x.away })),
    prices: S.settings.prices, buy: S.settings.buy, maxExtras: S.settings.maxExtras,
    rules: { dedoSeconds: S.settings.dedoSeconds, tribunal: S.settings.rewards.tribunal },
    bolao: { status: S.bolao.status, picks: S.bolao.picks[p.id] || {}, score: (bolaoScores().find((r) => r.id === p.id) || {}).value || 0 },
    inbox: (S.inbox[p.id] || []).filter((n) => n.t <= t),
    dedoAlerts: S.dedos.filter((d) => d.status === 'open' && p.id in d.voters).map((d) => {
      const c = S.categories.find((x) => x.id === d.cat) || { pt: '?', en: '?' };
      return { id: d.id, cat: L(c.pt, c.en), who: pname(d.requester), left: Math.max(0, Math.ceil((d.endsAt - t) / 1000)), paid: d.voters[p.id] };
    }),
    dedoWaiting: S.dedos.filter((d) => d.status === 'open' && d.requester === p.id).map((d) => ({ id: d.id, left: Math.max(0, Math.ceil((d.endsAt - t) / 1000)) })),
    purchase: purchase ? { id: purchase.id, pix: pixCode() } : null,
    bingo: card ? { cells: card.cells, marks: card.marks, line: bingoHasLine(card), claimed: S.bingo.claims.some((c) => c.player === p.id && c.status !== 'rejected') } : null,
    capsule: (S.capsule.find((c) => c.player === p.id) || {}).text || '',
    pot: S.pot,
  };
}

function adminState() {
  const ps = players();
  const q = S.poll;
  return {
    ok: true, joinUrl: joinUrl(), stage: S.stage, pot: S.pot, settings: S.settings, content: S.content, present: present().length,
    players: ps.map((p) => ({ id: p.id, name: p.name, away: !!p.away, registered: !!p.registered, photos: p.photos || [], cover: p.cover || 0, lang: p.lang, credits: p.credits, spent: p.spent, bought: p.bought, code: p.code, silenced: p.silenced, vetoUsed: p.vetoUsed, song: p.song || null })),
    categories: S.categories.map((c) => {
      const voters = catVoters(c);
      return { id: c.id, pt: c.pt, en: c.en, status: c.status, custom: !!c.options, surprise: !!c.surprise, likely: likely(c),
        voted: voters.filter((p) => c.votes[p.id]).length, total: voters.length,
        missing: voters.filter((p) => !c.votes[p.id]).map((p) => p.name), extras: c.extras.length };
    }),
    bolao: { status: S.bolao.status, paid: S.bolao.paid, picked: present().filter((p) => Object.keys(S.bolao.picks[p.id] || {}).length).length },
    poll: q ? { kind: q.kind, title: q.title, status: q.status, answered: Object.keys(q.answers).length, total: pollEligible(q).length } : null,
    // O autor de recados e sabotagens fica escondido até do apresentador, que também joga.
    queue: S.queue.filter((x) => ['pending', 'approved'].includes(x.status)).map((x) => ({
      id: x.id, type: x.type, status: x.status, text: x.text, textEn: x.textEn,
      target: x.target ? pname(x.target) : null, author: x.type === 'tribunal' ? pname(x.author) : null,
    })),
    purchases: S.purchases.filter((x) => x.status === 'pending').map((x) => ({ id: x.id, name: pname(x.player) })),
    bingo: { active: S.bingo.active, claims: S.bingo.claims.filter((c) => c.status === 'pending').map((c) => ({ id: c.id, name: pname(c.player) })) },
    auto: { on: !!(S.auto && S.auto.on), deck: (S.auto && S.auto.deck) || 'awards', done: !!(S.auto && S.auto.done), note: (S.auto && S.auto.note) || '', seconds: S.settings.autoSeconds || 60 },
    winnersText: winnersText(),
    mata: { active: S.mata.active, done: present().filter((p) => (S.mata.progress[p.id] || 0) >= S.mata.q.length).length },
    capsule: S.capsule.length,
  };
}

// ---------------------------------------------------------------- piloto automático

// Com ele ligado, a cerimônia anda sozinha: fecha a votação quando todo mundo votou (ou quando o tempo acaba),
// mostra finalistas e vencedor e abre a próxima categoria. Devolve o próximo passo, se já está na hora dele.
const AUTO_SCALE = Number(process.env.JACK_AUTO_SCALE) || 1; // os testes encurtam os tempos
const AUTO = { grace: 4000, closed: 3500, top3: 6000, winner: 11000, lobby: 1500, other: 12000 };
Object.keys(AUTO).forEach((k) => { AUTO[k] *= AUTO_SCALE; });
const autoMax = () => (S.settings.autoSeconds || 60) * 1000 * AUTO_SCALE;
// Tempos que o telão acompanha com a música: suspense antes do vencedor e a abertura.
const DROP_MS = 4500 * AUTO_SCALE; // do "revelar" até o vencedor aparecer
const INTRO_LEAD = 1500 * AUTO_SCALE; // a abertura começa um instante depois do clique, pra música não perder o começo
const INTRO_MS = 61500 * AUTO_SCALE; // duração da abertura
const introOver = (t) => S.stage.mode === 'intro' && t >= (S.stage.at || 0) + INTRO_MS;
function autoNext(t) {
  if (!S.auto || !S.auto.on) return null;
  if (S.poll && S.poll.status === 'open') return null; // um jogo no meio: espera acabar
  if (S.mata && S.mata.active) return null;
  if (S.stage.mode === 'intro' && !introOver(t)) return null; // a abertura toca até o fim
  const voting = S.categories.find((c) => c.status === 'voting');
  if (voting) {
    const voters = catVoters(voting);
    const all = voters.length > 0 && voters.every((p) => voting.votes[p.id]);
    const opened = voting.openedAt || S.stageAt || 0;
    if ((all && t - (voting.lastAt || opened) >= AUTO.grace) || t - opened >= autoMax()) return () => ADMIN.catClose({ catId: voting.id });
    return null;
  }
  const st = S.stage;
  const since = t - (S.stageAt || 0);
  const closed = S.categories.find((c) => c.status === 'closed');
  if (closed) {
    const here = st.mode === 'category' && st.catId === closed.id;
    if (here && st.step === 'closed') {
      if (since < AUTO.closed) return null;
      return () => (ranked(closed).length > 1 ? ADMIN.catTop3 : ADMIN.catReveal)({ catId: closed.id });
    }
    if (here && st.step === 'top3' && since < AUTO.top3) return null;
    return () => ADMIN.catReveal({ catId: closed.id });
  }
  const wait = st.mode === 'category' ? AUTO.winner + (st.dropAt ? DROP_MS : 0) : st.mode === 'lobby' ? AUTO.lobby : st.mode === 'intro' ? 0 : AUTO.other;
  if (since < wait) return null;
  const deck = S.auto.deck === 'likely' ? 'likely' : 'awards';
  const next = S.categories.find((c) => c.status === 'pending' && inDeck(c, deck));
  if (next) return () => ADMIN.catOpen({ catId: next.id });
  return () => { S.auto = { on: false, done: true, deck }; S.stage = { mode: 'ranking', kind: deck }; };
}

// ---------------------------------------------------------------- relógio

// Fecha o que venceu: pedidos de Dedo-Duro e votações com tempo.
function tick() {
  const t = Date.now();
  let changed = false;
  for (const d of S.dedos) {
    if (d.status !== 'open' || d.endsAt > t) continue;
    d.status = 'done';
    changed = true;
    const cat = S.categories.find((c) => c.id === d.cat) || { pt: '?', en: '?' };
    const shown = Object.keys(d.voters).filter((v) => !d.voters[v]).map(pname);
    const hidden = Object.keys(d.voters).length - shown.length;
    notify(d.requester,
      `🕵️ Dedo-Duro em "${cat.pt}": ${shown.length ? 'votaram em você: ' + shown.join(', ') + '.' : 'ninguém foi revelado.'}${hidden ? ` 🔒 ${hidden} pagou(aram) Habeas Corpus.` : ''}`,
      `🕵️ Snitch on "${cat.en}": ${shown.length ? 'voted for you: ' + shown.join(', ') + '.' : 'nobody was revealed.'}${hidden ? ` 🔒 ${hidden} paid Habeas Corpus.` : ''}`);
  }
  if (S.poll && S.poll.status === 'open' && S.poll.endsAt && S.poll.endsAt <= t) { closePoll(); changed = true; }
  if (introOver(t) && !(S.auto && S.auto.on)) { S.stage = { mode: 'lobby' }; changed = true; } // abertura acabou: volta pra entrada
  const step = autoNext(t);
  if (step) {
    try { step(); } catch (e) { S.auto = { on: false, note: (e && e.pt) || (e && e.message) || 'Parou sozinho.' }; } // não deu pra seguir: desliga e avisa no painel
    changed = true;
  }
  if (changed) save();
  return changed;
}
function due() {
  const t = Date.now();
  return S.dedos.some((d) => d.status === 'open' && d.endsAt <= t)
    || !!(S.poll && S.poll.status === 'open' && S.poll.endsAt && S.poll.endsAt <= t)
    || (introOver(t) && !(S.auto && S.auto.on))
    || !!autoNext(t);
}
if (!EXTERNAL) setInterval(tick, 1000).unref();

// ---------------------------------------------------------------- HTTP

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' };
const PAGES = { '/': 'index.html', '/tv': 'tv.html', '/admin': 'admin.html' };

function send(res, code, body, type) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(data);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > (limit || 30000)) { reject(new GameError('Texto grande demais.', 'Too much text.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(new GameError('Pedido inválido.', 'Bad request.')); } });
    req.on('error', reject);
  });
}
const byToken = (token) => (token ? players().find((p) => p.token === token) : null);
const pinNow = () => ENV_PIN || S.settings.pin;
const pinOk = (pin) => typeof pin === 'string' && pin.length === pinNow().length && crypto.timingSafeEqual(Buffer.from(pin), Buffer.from(pinNow()));

// Trava contra chute de senha: depois de N erros do mesmo aparelho/rede, espera 5 minutos.
const guesses = new Map();
const LOCK_MS = 5 * 60 * 1000;
function clientKey(r, kind) {
  const fwd = r.headers['cf-connecting-ip'] || r.headers['x-real-ip'] || String(r.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return `${kind}:${fwd || r.ip || '?'}`;
}
function locked(key) {
  const g = guesses.get(key);
  if (!g) return false;
  if (g.until && g.until > Date.now()) return true;
  if (Date.now() - g.first > LOCK_MS) guesses.delete(key);
  return false;
}
function wrongGuess(key, max) {
  if (guesses.size > 5000) guesses.clear();
  const now = Date.now();
  let g = guesses.get(key);
  if (!g || now - g.first > LOCK_MS) { g = { n: 0, first: now, until: 0 }; guesses.set(key, g); }
  g.n += 1;
  if (g.n >= max) g.until = now + LOCK_MS;
}
const TOO_MANY = L('Muitas tentativas erradas. Espere 5 minutos.', 'Too many wrong tries. Wait 5 minutes.');
function adminAllowed(req) {
  if (EXTERNAL && !ENV_PIN) return false;
  const key = clientKey(req, 'pin');
  if (locked(key)) return false;
  if (pinOk(req.headers['x-pin'])) { guesses.delete(key); return true; }
  wrongGuess(key, 8);
  return false;
}
const NO_PIN = L('Painel desligado: falta criar a variável JACK_PIN (4 a 8 números) no Vercel e publicar de novo.');
const adminDenied = (req) => (EXTERNAL && !ENV_PIN ? NO_PIN : locked(clientKey(req, 'pin')) ? TOO_MANY : L('Senha do painel incorreta.'));

async function qrSvg(text) {
  if (!QRCode) return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>';
  return QRCode.toString(text, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' } });
}

// Rotas da API, sem esperar nada: recebe o pedido já lido e devolve a resposta.
// r = { method, path, query (URLSearchParams), headers (minúsculas), body, ip }
// Devolve { code, body } ou { qr: 'texto' } quando a resposta é um QR Code.
function route(r) {
  const { method, path: where, query, headers, body } = r;
  const out = (code, data) => ({ code, body: data });

  if (method === 'GET' && where === '/api/qr/join.svg') return { qr: joinUrl() };
  if (method === 'GET' && where === '/api/qr/pix.svg') {
    const code = pixCode();
    return code ? { qr: code } : out(404, { error: L('Pix não configurado.') });
  }

  if (method === 'GET' && where === '/api/state') {
    const role = query.get('role');
    if (role === 'tv') return out(200, tvState());
    if (role === 'admin') return adminAllowed(r) ? out(200, adminState()) : out(401, { error: adminDenied(r) });
    const p = byToken(headers['x-token']);
    return p ? out(200, playerState(p)) : out(401, { error: L('Entre no jogo de novo.', 'Please join the game again.') });
  }

  // Lista pública para a tela de entrada: quem está cadastrado e quem já entrou.
  if (method === 'GET' && where === '/api/roster') {
    return out(200, { people: players().map((p) => ({ id: p.id, name: p.name, photos: photoKeys(p), away: !!p.away })) });
  }
  // O pedaço já foi guardado por quem chamou; no último, a música passa a valer e a antiga vai pro lixo.
  if (method === 'POST' && where === '/api/music') {
    const c = musicCheck(r);
    if (c.deny) return c.deny;
    if (c.i === c.n - 1) {
      const b = r.body || {};
      const who = b.scope === 'person' || b.playerId != null ? S.players[b.playerId] : null; // com pessoa: é a música de vitória dela
      const old = who ? who.song : S.settings.music;
      if (old && old.v !== c.v) photoTrash.push(...musicKeys(old));
      const rec = { v: c.v, n: c.n, name: clean(b.name, 60) || 'música', size: int(b.size, 0, 20000000) };
      if (who) who.song = Object.assign(rec, { start: songStart(b.start) }); else S.settings.music = rec;
      save();
    }
    return out(200, { ok: true });
  }
  // A imagem já foi guardada por quem chamou; aqui só sobe a versão para as telas buscarem a nova.
  if (method === 'POST' && where === '/api/photo') {
    const c = photoCheck(r);
    if (c.deny) return c.deny;
    // r.photoN: o número com que a imagem foi guardada. Se outra foto entrou no meio, pede pra repetir.
    if (r.photoN !== c.n) fail('Outra foto entrou ao mesmo tempo. Tente de novo.', 'Another photo came in at the same time. Try again.');
    const p = S.players[c.id];
    p.photoSeq = c.n;
    p.photos = (p.photos || []).concat(c.n);
    if ((r.body || {}).cover) p.cover = c.n;
    save();
    return out(200, { ok: true, key: c.key });
  }

  if (method === 'POST' && where === '/api/join') {
    const key = clientKey(r, 'code');
    if (body.code && locked(key)) return out(429, { error: TOO_MANY, needCode: true });
    let p;
    try { p = join(body); } catch (e) {
      if (e.needCode && body.code) wrongGuess(key, 15);
      throw e;
    }
    save();
    return out(200, { ok: true, token: p.token });
  }
  if (method === 'POST' && where === '/api/act') {
    const p = byToken(headers['x-token']);
    if (!p) return out(401, { error: L('Entre no jogo de novo.', 'Please join the game again.') });
    if (!Object.prototype.hasOwnProperty.call(PLAYER, body.action)) fail('Ação desconhecida.', 'Unknown action.');
    PLAYER[body.action](p, body);
    save();
    return out(200, { ok: true });
  }
  if (method === 'POST' && where === '/api/admin') {
    if (!adminAllowed(r)) return out(401, { error: adminDenied(r) });
    if (!Object.prototype.hasOwnProperty.call(ADMIN, body.action)) fail('Ação desconhecida.');
    ADMIN[body.action](body);
    save();
    return out(200, { ok: true });
  }
  return out(404, { error: L('Não encontrado.', 'Not found.') });
}
// O que o tradutor precisa saber: se está ligado e em que idioma o jogador joga.
const translateHints = (token) => { const p = byToken(token); return { enabled: S.settings.autoTranslate !== false, lang: p ? p.lang : 'pt' }; };
const errorReply = (e) => (e instanceof GameError ? { code: 400, body: { error: L(e.pt, e.en), needCode: !!e.needCode } } : null);

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const where = url.pathname;

  if (req.method === 'GET' && PAGES[where]) return send(res, 200, fs.readFileSync(path.join(PUBLIC, PAGES[where])), TYPES['.html']);
  if (req.method === 'GET' && /^\/[a-z]+\.(css|js)$/.test(where)) {
    const file = path.join(PUBLIC, where.slice(1));
    if (fs.existsSync(file)) return send(res, 200, fs.readFileSync(file), TYPES[path.extname(file)]);
  }
  // Música do jogo: no Mac os pedaços ficam em arquivos, na pasta data/musica.
  const musicGet = req.method === 'GET' && /^\/api\/music\/(\d{6,15})\/(\d{1,2})$/.exec(where);
  if (musicGet) {
    const file = blobFile(`musica-${musicGet[1]}-${musicGet[2]}`);
    if (!fs.existsSync(file)) return send(res, 404, { error: L('Música não encontrada.', 'Music not found.') });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, max-age=31536000, immutable' });
    return res.end(fs.readFileSync(file));
  }
  // Fotos: no Mac ficam em arquivos, na pasta data/fotos.
  const photoGet = req.method === 'GET' && /^\/api\/photo\/(p[a-z0-9]{1,8}-\d{1,5})$/.exec(where);
  if (photoGet) {
    const file = path.join(PHOTO_DIR, photoGet[1] + '.jpg');
    if (!fs.existsSync(file)) return send(res, 404, { error: L('Foto não encontrada.', 'Photo not found.') });
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=31536000, immutable' });
    return res.end(fs.readFileSync(file));
  }
  const body = req.method === 'POST' ? await readBody(req, where === '/api/music' ? MUSIC_PART + 2000 : where === '/api/photo' ? 140000 : 30000) : {};
  const q = { method: req.method, path: where, query: url.searchParams, headers: req.headers, body, ip: req.socket.remoteAddress };
  if (req.method === 'POST' && where === '/api/photo') {
    const c = photoCheck(q);
    if (c.deny) return send(res, c.deny.code, c.deny.body);
    fs.mkdirSync(PHOTO_DIR, { recursive: true });
    fs.writeFileSync(path.join(PHOTO_DIR, c.key + '.jpg'), c.buf);
    q.photoN = c.n;
  }
  if (req.method === 'POST' && where === '/api/music') {
    const c = musicCheck(q);
    if (c.deny) return send(res, c.deny.code, c.deny.body);
    fs.mkdirSync(path.dirname(blobFile(c.key)), { recursive: true });
    fs.writeFileSync(blobFile(c.key), c.buf);
  }
  if (req.method === 'POST' && translate.needs(where, body)) await translate.fill(where, body, translateHints(req.headers['x-token']));
  const r = route(q);
  for (const key of photoTrash.splice(0)) { try { fs.rmSync(blobFile(key), { force: true }); } catch (e) { /* arquivo preso: fica sobrando, sem atrapalhar o jogo */ } }
  if (r.qr) return send(res, 200, await qrSvg(r.qr), TYPES['.svg']);
  return send(res, r.code, r.body);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    const known = errorReply(e);
    if (known) return send(res, known.code, known.body);
    console.error(e);
    return send(res, 500, { error: L('Erro no servidor. Tente de novo.', 'Server error. Try again.') });
  });
});

// Liga o servidor do Mac (chamado pelo server.js da raiz).
function startLocal() {
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.error(`\nO Jack Awards já está aberto em outra janela (porta ${PORT}). Feche a outra antes de abrir de novo.\n`);
    else console.error(e);
    process.exit(1);
  });
  server.listen(PORT, '0.0.0.0', () => {
    const line = '═'.repeat(46);
    console.log(`\n${line}\n  🏆 JACK AWARDS no ar\n${line}`);
    console.log(`  Telão (abra neste Mac):   http://localhost:${PORT}/tv`);
    console.log(`  Celulares ${PUBLIC_URL ? '(internet):   ' : '(mesmo Wi-Fi):'}  ${joinUrl()}`);
    console.log(`  Painel do apresentador:   ${joinUrl()}/admin`);
    console.log(`  Senha do painel:          ${pinNow()}`);
    console.log(`${line}\n  Para encerrar: feche esta janela ou aperte Ctrl+C.\n`);
  });
  // --internet: abre um túnel e passa a divulgar o link público no telão e no QR.
  // Padrão: localhost.run (usa o ssh do Mac). --internet=cloudflare usa o cloudflared.
  let tunnel = null;
  let closing = false;
  const flag = process.argv.find((x) => x === '--internet' || x.startsWith('--internet='));
  if (flag) {
    const cloudflare = flag.endsWith('=cloudflare');
    const provider = cloudflare
      ? {
        bin: ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared'].find((f) => fs.existsSync(f)) || 'cloudflared',
        args: ['tunnel', '--no-autoupdate', '--url', `http://localhost:${PORT}`],
        link: /https:\/\/[a-z0-9-]+\.trycloudflare\.com/,
      }
      : {
        bin: 'ssh',
        args: ['-T', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=20',
          '-o', 'ServerAliveCountMax=3', '-o', 'ExitOnForwardFailure=yes', '-R', `80:localhost:${PORT}`, 'nokey@localhost.run'],
        link: /https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.lhr\.life/,
      };
    const resolver = new (require('dns').promises.Resolver)();
    resolver.setServers(['1.1.1.1', '8.8.8.8']);
    let pending = '';
    // O link só vai para o telão depois que o endereço existir de verdade na internet.
    const probe = async (url) => {
      if (pending !== url || !tunnel) return;
      try {
        await resolver.resolve4(url.replace('https://', ''));
        if (pending !== url) return;
        PUBLIC_URL = url;
        pending = '';
        console.log(`\n  🌍 Link público no ar (4G ou outra casa):  ${PUBLIC_URL}\n     Painel pela internet:                   ${PUBLIC_URL}/admin\n`);
      } catch (e) { setTimeout(() => probe(url), 5000); }
    };
    const watch = (chunk) => {
      const m = String(chunk).match(provider.link);
      if (m && m[0] !== pending && m[0] !== PUBLIC_URL) {
        pending = m[0];
        probe(pending);
      }
    };
    const open = () => {
      tunnel = require('child_process').spawn(provider.bin, provider.args, { stdio: ['ignore', 'pipe', 'pipe'] });
      tunnel.stdout.on('data', watch);
      tunnel.stderr.on('data', watch);
      tunnel.on('error', () => console.error(`\n  Não consegui abrir o túnel (${provider.bin}). O jogo segue só no Wi-Fi.\n`));
      tunnel.on('exit', () => {
        tunnel = null;
        pending = '';
        if (closing) return;
        if (PUBLIC_URL) console.error('\n  O túnel caiu: o link público parou. Tentando abrir outro (o link vai mudar)...\n');
        PUBLIC_URL = '';
        setTimeout(open, 5000);
      });
    };
    console.log('  Abrindo o link público...');
    open();
  }
  const bye = () => { closing = true; try { writeNow(); } catch (e) { /* nada */ } if (tunnel) tunnel.kill(); process.exit(0); };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}

// Para a versão hospedada: as mesmas regras, com a partida entrando e saindo pronta.
const core = {
  route, tick, due, qrSvg, errorReply, freshState,
  setState(next) { S = next; dirty = false; pendingBackup = null; photoTrash = []; },
  getState: () => S,
  isDirty: () => dirty,
  takeBackup() { const b = pendingBackup; pendingBackup = null; return b; },
  setPublicUrl(u) { PUBLIC_URL = String(u || '').replace(/\/+$/, ''); },
  hasPin: () => !!ENV_PIN,
  translateHints, photoCheck, musicCheck, MUSIC_PART,
  takePhotoTrash() { const t = photoTrash; photoTrash = []; return t; },
};

module.exports = { server, crc16, pixCode, core, startLocal, _state: () => S };
