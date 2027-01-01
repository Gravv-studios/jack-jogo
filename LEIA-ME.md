# Jack Awards

Jogo de festa que roda no MacBook. A galera entra pelo celular, no mesmo Wi-Fi.

## No dia da festa

1. Conecte o Mac no Wi-Fi da casa.
2. Dê dois cliques em `Iniciar Jack Awards.command`. Abre uma janela do Terminal com a **senha do painel** e o telão abre sozinho no navegador.
3. Se o Mac perguntar se o "node" pode aceitar conexões, clique em **Permitir**.
4. Espelhe o Mac na TV e deixe o navegador do telão em tela cheia.
5. No seu celular, abra o endereço do painel que aparece no Terminal (termina em `/admin`) e digite a senha.
6. A galera aponta a câmera pro QR Code do telão e entra com o nome. O gringo escolhe "English".

Para encerrar, feche a janela do Terminal. O jogo salva tudo sozinho em `data/` e continua de onde parou se você abrir de novo.

## Antes da festa

- No painel, em Configuração, cadastre sua chave Pix e teste escaneando o QR com o app do banco.
- Ajuste categorias, frases e preços no mesmo lugar.
- Depois de testar, use "Zerar partida" pra começar limpo.

## Se os celulares não conectarem

Algumas redes (principalmente "rede de visitantes") bloqueiam um aparelho de falar com o outro. Use a rede principal da casa, ou ligue o roteador pessoal de um celular e conecte o Mac e todo mundo nele.

## Testes

`node test/smoke.js` roda uma festa simulada completa.

## Jogar com quem está fora do Wi-Fi (link público)

Dê dois cliques em **Iniciar Jack Awards (internet).command** em vez do atalho normal.

- O jogo abre um túnel pelo serviço localhost.run e, em alguns segundos, o telão e o QR passam a mostrar um link `https://....lhr.life` que funciona no 4G e em outra casa.
- O link muda cada vez que o jogo é ligado, e pode mudar sozinho depois de algumas horas. Se mudar, o telão mostra o novo; quem estava no link antigo entra de novo com o nome e o código de retorno.
- Se o túnel cair, o jogo continua no Wi-Fi e tenta abrir outro link sozinho.
- Mande o link só no grupo dos amigos: quem tiver o endereço consegue abrir a tela de entrada.
- O Mac precisa ficar ligado e com internet.

## Versão hospedada no Vercel

O mesmo jogo roda no Vercel, sem depender do Mac. A partida fica guardada num banco (Supabase ou Upstash Redis), porque no Vercel não existe um programa ligado o tempo todo. A partida do Vercel é separada da partida do Mac: os jogadores entram de novo.

### Publicar (uma vez)

1. No Vercel: **Add New → Project** e importe o repositório do GitHub. Em *Framework Preset* deixe **Other**. Não precisa de comando de build. Clique em **Deploy**.
2. Banco, pelo Supabase: no projeto do Vercel, aba **Storage → Create Database → Supabase** (plano gratuito), região **São Paulo** se aparecer, e conecte ao projeto. O Vercel recebe sozinho as variáveis `SUPABASE_URL` e `SUPABASE_SECRET_KEY`. Depois abra o Supabase, vá em **SQL Editor**, cole o conteúdo do arquivo `supabase.sql` e clique em **Run**: isso cria a tabela onde a partida fica guardada.
   - Se o projeto do Supabase foi criado direto no site do Supabase, crie no Vercel, em Settings → Environment Variables, a `SUPABASE_URL` (Project URL) e a `SUPABASE_SECRET_KEY` (chave secreta, em Settings → API Keys).
   - Também funciona com **Upstash → Redis** no lugar do Supabase; aí não precisa de SQL.
3. Em **Settings → Environment Variables**, crie **JACK_PIN** com a senha do painel: só números, de 4 a 8 dígitos (use 6 ou mais, o endereço é público).
4. Em **Deployments**, abra o menu do último e clique em **Redeploy**, para o jogo enxergar o banco e a senha.
5. Abra `https://SEU-PROJETO.vercel.app/api/health`. Tem que aparecer `"ok": true`. O campo `bancoResponde` diz o que falta no banco (variável, tabela ou chave); `falta JACK_PIN` é o passo 3. Depois de mudar variáveis, publique de novo.

### Usar

- Celulares: `https://SEU-PROJETO.vercel.app`
- Telão: `https://SEU-PROJETO.vercel.app/tv`
- Painel: `https://SEU-PROJETO.vercel.app/admin` (senha = JACK_PIN)
- A chave Pix é preenchida no painel, em Configuração. Ela fica só no banco, nunca no repositório.
- Use o endereço principal do projeto. Os endereços de *preview* do Vercel pedem login.

### O que muda em relação ao Mac

- A senha do painel não é trocada pelo painel: vale a variável JACK_PIN.
- Tempos (Dedo-Duro, Impeachment) fecham quando alguém consulta o jogo; com o telão aberto isso é imediato.
- "Zerar partida" guarda uma cópia de segurança no banco por 30 dias.
- No plano gratuito do Vercel cabem cerca de 1 milhão de consultas por mês; uma noite com 20 pessoas usa menos da metade.

### Testes

`npm test` roda a festa simulada no servidor do Mac, depois na versão do Vercel (com um banco de mentira) e os testes extras da versão hospedada.

## Pessoas e fotos

No painel, em "Pessoas", cadastre os nomes (um por linha). Quem está cadastrado aparece na tela de entrada do celular e entra tocando no próprio nome; quem não está na lista ainda pode digitar o nome.

- Cadastrado que ainda não entrou pode receber voto, mas não conta como "falta votar".
- Cada pessoa pode ter até 20 fotos. O apresentador coloca pelo painel ("Colocar fotos"), e cada jogador pode colocar a própria no celular, na aba Jogos. As fotos vão se alternando a cada tela do jogo.
- Quem já entrou só volta com o código de retorno. Se alguém entrou no nome errado, use "Soltar".
- "Zerar partida" mantém as pessoas cadastradas e as fotos.
- As fotos ficam fora da partida: no Mac, em `data/fotos`; no site, em linhas próprias da tabela do banco.

## Tradução automática

Quando um texto entra sem a versão em inglês (categoria, enquete, texto do telão, frase, listas dos jogos, recados dos jogadores), o jogo traduz sozinho antes de guardar. Quem joga em inglês tem o recado traduzido pro português, e o original vira a legenda.

- Usa o serviço gratuito MyMemory, sem cadastro. Os textos são enviados pra ele pela internet.
- Tem limite diário (por volta de 5 mil caracteres). Se acabar ou o serviço cair, o texto entra só em português e o jogo segue.
- Gíria costuma sair errada. Dá pra corrigir a legenda à mão no painel, inclusive na hora de aprovar um recado.
- Pra desligar: painel, Configuração, "Tradução automática". Ou a variável `JACK_TRANSLATE=off`.

## Piloto automático, sons e lista de ganhadores

- No painel, em "Agora no telão", o botão "Ligar piloto automático" faz a cerimônia andar sozinha: abre a próxima categoria, fecha quando todo mundo votou (ou quando acaba o tempo máximo, 60 s por padrão), mostra os finalistas, o vencedor e segue pra próxima. Dá pra pausar a qualquer momento e continuar apertando os botões na mão.
- Enquanto um jogo estiver aberto (Correio, Tribunal, Paredão, Mata-Mata...), o piloto espera ele terminar.
- Quando as categorias acabam, o telão mostra os "Mais Premiados da Noite".
- Sons: no telão, clique em "ligar o som" uma vez (o navegador só deixa tocar depois de um clique). Toca na abertura da votação, a cada voto, no rufar de tambores, nos finalistas e no vencedor. Os sons são feitos na hora, não tem arquivo de áudio.
- Lista de ganhadores: no painel, "Ganhadores" tem a lista pronta, com "Copiar lista" e "Mandar no WhatsApp" (abre o zap com o texto e você escolhe o grupo).

## Música do jogo, abertura e drop

- No painel, em "Agora no telão", clique em "🎵 Enviar a música" e escolha o arquivo (a cópia fica em `musica/`, que não vai pro GitHub). A música fica guardada junto com a partida (no banco, ou em `data/musica` no Mac) e todo telão baixa sozinho, uma vez por navegador. "Zerar partida" não apaga a música; "Tirar" apaga.
- No telão, clique uma vez em qualquer lugar da tela pra ligar o som: sem um clique o navegador não toca nada. Enquanto o som está desligado aparece um aviso grande no alto.
- Também dá pra escolher um arquivo direto no telão ("🎵 escolher a música"): aí ele vale só naquele navegador.
- Com a música carregada e o som ligado: a batida do começo toca de fundo na entrada e nas votações; quando a votação fecha ela some (ficam os tambores); e o vencedor aparece cravado no drop.
- No painel, "🎬 Abertura com música" roda a apresentação de 1 minuto: textos de abertura, cada pessoa cadastrada aparecendo no ritmo da batida, contagem 3-2-1 na pausa e o logo no drop. Depois volta pra tela de entrada, ou segue pra primeira pergunta se o piloto automático estiver ligado.
- Sem música carregada tudo funciona igual, com os sons de sempre.
- Os tempos estão acertados pra esta música (150 batidas por minuto, drop aos 48 s). Com outro arquivo a música toca, mas a sincronia não bate; os números ficam em `MUSIC`, no `public/tv.html`.

## Quem É Mais Provável, voto travado e fotos grandes

- Toda pergunta que começa com "Quem é mais provável" pertence ao jogo Quem É Mais Provável: aparece numa seção própria do painel, tem piloto automático próprio, não conta prêmio e não entra no Bolão. Na lista de ganhadores ela sai num bloco separado.
- Pra adicionar perguntas, use a caixa da seção: uma por linha, e pode escrever só o final ("de dormir no rolê").
- Voto: a pessoa toca em quem escolhe, confirma e pronto. Depois de confirmado não dá pra trocar.
- No celular as pessoas aparecem em quadrados grandes com a foto inteira; no telão, finalistas e vencedor também aparecem com a foto quadrada, sem corte redondo.

## Música de vitória de cada pessoa

- Cada pessoa pode ter a própria música: quando ela ganha sozinha (premiação ou Quem É Mais Provável), a música do jogo faz a subida e, no drop, entra a música dela a partir do segundo marcado. Toca por até 20 segundos. Em empate fica a música do jogo.
- No painel, em Pessoas: "🎵 Colocar música de vitória" em cada pessoa, e o campo "Começa no segundo" (o drop daquela música).
- Várias de uma vez: "🎵 Enviar músicas de vitória pelo nome do arquivo". O nome diz de quem é (calil.mp3) e, se tiver o segundo no nome, já entra marcado (calil 20s.mp3, birão 126s.mp3).
- Os arquivos ficam guardados junto com a partida, como a música do jogo, e o telão baixa sozinho. Até 12 MB cada; prefira trechos curtos.
