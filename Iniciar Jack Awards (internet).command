#!/bin/zsh
# Dê dois cliques neste arquivo para ligar o Jack Awards com link público,
# para quem está no 4G ou em outra casa. O link aparece no telão e no QR.
# O link muda cada vez que o jogo é ligado.
cd "$(dirname "$0")"
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
[ -d node_modules ] || npm install --no-audit --no-fund
(sleep 6; open "http://localhost:2027/tv") &
# caffeinate impede o Mac de dormir enquanto o jogo estiver aberto.
caffeinate -dis node server.js --internet
