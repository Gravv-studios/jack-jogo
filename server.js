'use strict';
// Jack Awards — arquivo de entrada.
// No Mac:    node server.js            (jogo no Wi-Fi)
//            node server.js --internet (jogo com link público)
// No Vercel: este arquivo é reconhecido como o servidor do site e entrega o atendimento hospedado.
// As regras do jogo ficam em lib/game.js.

if (process.env.VERCEL) {
  let listener;
  try {
    listener = require('./lib/hosted.js').listener;
  } catch (e) {
    // Se algo falhar ao carregar, responde dizendo o quê, em vez de um erro mudo.
    console.error(e);
    listener = (req, res) => {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: { pt: 'O jogo não carregou no servidor.', en: 'The game failed to load.' }, detalhe: String(e && e.message) }));
    };
  }
  module.exports = listener;
} else {
  const game = require('./lib/game.js');
  module.exports = game;
  if (require.main === module) game.startLocal();
}
