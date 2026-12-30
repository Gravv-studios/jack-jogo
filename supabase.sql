-- Jack Awards: tabela onde a partida fica guardada no Supabase.
-- Como usar: no Supabase, abra SQL Editor, cole tudo isto e clique em Run. Pode rodar mais de uma vez.

create table if not exists public.jack_state (
  id text primary key,
  version bigint not null default 0,
  data text,
  updated_at timestamptz not null default now()
);

-- Fechada para as chaves públicas: só o servidor do jogo (chave secreta) lê e grava.
alter table public.jack_state enable row level security;
revoke all on table public.jack_state from anon, authenticated;
grant select, insert, update, delete on table public.jack_state to service_role;

insert into public.jack_state (id) values ('main') on conflict (id) do nothing;
