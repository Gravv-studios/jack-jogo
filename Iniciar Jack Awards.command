#!/bin/zsh
# Dê dois cliques neste arquivo para ligar o Jack Awards.
cd "$(dirname "$0")"
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
[ -d node_modules ] || npm install --no-audit --no-fund
(sleep 1.5; open "http://localhost:2027/tv") &
# caffeinate impede o Mac de dormir enquanto o jogo estiver aberto.
caffeinate -dis node server.js
