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

O mesmo jogo roda no Vercel, sem depender do Mac. A partida fica guardada num banco (Upstash Redis), porque no Vercel não existe um programa ligado o tempo todo. A partida do Vercel é separada da partida do Mac: os jogadores entram de novo.

### Publicar (uma vez)

1. No Vercel: **Add New → Project** e importe o repositório do GitHub. Em *Framework Preset* deixe **Other**. Não precisa de comando de build. Clique em **Deploy**.
2. No projeto: aba **Storage → Create Database → Upstash → Redis** (plano gratuito). Na região escolha **São Paulo (sa-east-1)** se aparecer. Conecte o banco ao projeto, em todos os ambientes.
3. Em **Settings → Environment Variables**, crie **JACK_PIN** com a senha do painel: só números, de 4 a 8 dígitos (use 6 ou mais, o endereço é público).
4. Em **Deployments**, abra o menu do último e clique em **Redeploy**, para o jogo enxergar o banco e a senha.
5. Abra `https://SEU-PROJETO.vercel.app/api/health`. Tem que aparecer `"ok": true`. Se aparecer `"banco": "none"`, falta o passo 2; se aparecer `falta JACK_PIN`, falta o passo 3 (e publicar de novo).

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
