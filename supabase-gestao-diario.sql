-- ════════════════════════════════════════════════════════════════
--  SUPORTE MEGA – Gestão & Diário (área EXCLUSIVA)
--
--  O que este script cria:
--  • gestao_acesso: lista das contas que podem usar a área "Gestão & Diário"
--    e o Relatório Executivo. NÃO é ligada aos papéis (admin/superadmin):
--    mesmo um super administrador fica de fora se não estiver nesta lista.
--    A lista só é alterada aqui, no SQL Editor do Supabase (nenhuma tela
--    nem chamada da API consegue ler ou mudar esta tabela).
--  • is_gestao_owner(): diz se a conta logada está na lista. Confere o
--    e-mail CONFIRMADO da conta direto em auth.users, pelo ID da sessão
--    (auth.uid()), e não um valor enviado pelo navegador.
--  • gestao_feitos: Diário de Feitos (atividades do dia a dia).
--  • gestao_plano: Plano de Ação (tarefas diárias e mensais).
--  • Políticas RLS: só quem passa em is_gestao_owner() lê, cria, altera
--    ou exclui. Para qualquer outra conta as tabelas parecem vazias e
--    qualquer gravação é recusada pelo banco.
--
--  Execute depois de supabase-acesso-setup.sql. Pode ser executado de
--  novo sem problemas (não apaga dados).
--
--  Para tirar uma conta da área no futuro, rode só:
--    delete from public.gestao_acesso where email = 'email@exemplo.com';
--  Os registros criados por ela continuam guardados (dono_id vira vazio
--  se a conta for excluída), visíveis para quem continuar na lista.
-- ════════════════════════════════════════════════════════════════


-- ──────────────────────────────────────────
-- 1. CONTAS COM ACESSO EXCLUSIVO
-- ──────────────────────────────────────────
create table if not exists public.gestao_acesso (
  email       text        primary key check (email = lower(email)),
  criado_em   timestamptz not null default now()
);

-- RLS ligado e SEM políticas: ninguém lê nem altera pela API.
-- Só o SQL Editor (e a função abaixo, que roda como dona da tabela).
alter table public.gestao_acesso enable row level security;
revoke all on table public.gestao_acesso from anon, authenticated;

insert into public.gestao_acesso (email) values
  ('tecnologiasuporte@megafeiraodoscalcados.com.br'),
  ('borgesroberto41@gmail.com')
on conflict (email) do nothing;


-- ──────────────────────────────────────────
-- 2. FUNÇÃO DE PERMISSÃO
-- ──────────────────────────────────────────
-- security definer: roda com permissão de dona para ler auth.users e
-- gestao_acesso, mas só devolve verdadeiro/falso sobre a PRÓPRIA sessão.
create or replace function public.is_gestao_owner()
returns boolean
language sql
stable
security definer set search_path = public, auth
as $$
  select exists (
    select 1
    from auth.users u
    join public.gestao_acesso a on a.email = lower(u.email)
    where u.id = auth.uid()
      and u.email_confirmed_at is not null
  );
$$;

revoke execute on function public.is_gestao_owner() from public, anon;
grant  execute on function public.is_gestao_owner() to authenticated;


-- ──────────────────────────────────────────
-- 3. DIÁRIO DE FEITOS
-- ──────────────────────────────────────────
create table if not exists public.gestao_feitos (
  id                   uuid primary key default gen_random_uuid(),
  dono_id              uuid references auth.users (id) on delete set null default auth.uid(),
  data                 date not null default current_date,
  titulo               text not null check (char_length(titulo) between 1 and 200),
  categoria            text not null
                       check (categoria in ('Loja', 'Administrativo', 'Diretoria',
                                            'Terceiro/Fornecedor', 'Infra/Desenvolvimento')),
  dependencia_externa  text check (dependencia_externa is null or char_length(dependencia_externa) <= 120),
  tempo_min            integer not null default 0 check (tempo_min between 0 and 1440),
  status               text not null default 'Concluído'
                       check (status in ('Concluído', 'Em Andamento', 'Aguardando Terceiro')),
  impacto              text check (impacto is null or char_length(impacto) <= 4000),
  criado_em            timestamptz not null default now(),
  atualizado_em        timestamptz not null default now()
);

create index if not exists idx_gestao_feitos_data      on public.gestao_feitos (data desc);
create index if not exists idx_gestao_feitos_status    on public.gestao_feitos (status);
create index if not exists idx_gestao_feitos_categoria on public.gestao_feitos (categoria);
create index if not exists idx_gestao_feitos_dep       on public.gestao_feitos (dependencia_externa)
  where dependencia_externa is not null;
create index if not exists idx_gestao_feitos_dono      on public.gestao_feitos (dono_id);


-- ──────────────────────────────────────────
-- 4. PLANO DE AÇÃO (DIÁRIO E MENSAL)
-- ──────────────────────────────────────────
-- data_ref: no escopo "Diário" é o dia da tarefa; no "Mensal", qualquer
-- dia do mês (a tela grava o dia 1).
create table if not exists public.gestao_plano (
  id                   uuid primary key default gen_random_uuid(),
  dono_id              uuid references auth.users (id) on delete set null default auth.uid(),
  escopo               text not null default 'Diário' check (escopo in ('Diário', 'Mensal')),
  data_ref             date not null default current_date,
  titulo               text not null check (char_length(titulo) between 1 and 200),
  prioridade           text not null default 'Média'
                       check (prioridade in ('Urgente', 'Alta', 'Média', 'Baixa')),
  status               text not null default 'A Fazer'
                       check (status in ('A Fazer', 'Em Andamento', 'Concluído', 'Bloqueado/Terceiro')),
  dependencia_externa  text check (dependencia_externa is null or char_length(dependencia_externa) <= 120),
  observacao           text check (observacao is null or char_length(observacao) <= 4000),
  concluido_em         timestamptz,
  criado_em            timestamptz not null default now(),
  atualizado_em        timestamptz not null default now()
);

create index if not exists idx_gestao_plano_escopo_data on public.gestao_plano (escopo, data_ref desc);
create index if not exists idx_gestao_plano_status      on public.gestao_plano (status);
create index if not exists idx_gestao_plano_dep         on public.gestao_plano (dependencia_externa)
  where dependencia_externa is not null;
create index if not exists idx_gestao_plano_dono        on public.gestao_plano (dono_id);


-- ──────────────────────────────────────────
-- 5. GATILHOS: dono, datas e conclusão
-- ──────────────────────────────────────────
-- O dono é sempre a conta da sessão (não dá para gravar em nome de outra)
-- e não muda depois. criado_em não pode ser alterado; atualizado_em é
-- renovado a cada gravação.
create or replace function public.gestao_set_dono_datas()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    new.dono_id   := auth.uid();
    new.criado_em := now();
  else
    new.dono_id   := old.dono_id;
    new.criado_em := old.criado_em;
  end if;
  new.atualizado_em := now();
  return new;
end;
$$;

-- Plano: guarda quando a tarefa foi concluída (e limpa se reabrir).
create or replace function public.gestao_plano_conclusao()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.status = 'Concluído' then
    if tg_op = 'INSERT' or old.status is distinct from 'Concluído' then
      new.concluido_em := now();
    else
      new.concluido_em := old.concluido_em;
    end if;
  else
    new.concluido_em := null;
  end if;
  return new;
end;
$$;

drop trigger if exists gestao_feitos_dono_datas on public.gestao_feitos;
create trigger gestao_feitos_dono_datas
  before insert or update on public.gestao_feitos
  for each row execute function public.gestao_set_dono_datas();

drop trigger if exists gestao_plano_dono_datas on public.gestao_plano;
create trigger gestao_plano_dono_datas
  before insert or update on public.gestao_plano
  for each row execute function public.gestao_set_dono_datas();

drop trigger if exists gestao_plano_conclusao on public.gestao_plano;
create trigger gestao_plano_conclusao
  before insert or update on public.gestao_plano
  for each row execute function public.gestao_plano_conclusao();


-- ──────────────────────────────────────────
-- 6. SEGURANÇA (RLS): só as contas de gestao_acesso
-- ──────────────────────────────────────────
alter table public.gestao_feitos enable row level security;
alter table public.gestao_plano  enable row level security;

revoke all on table public.gestao_feitos from anon;
revoke all on table public.gestao_plano  from anon;
grant select, insert, update, delete on table public.gestao_feitos to authenticated;
grant select, insert, update, delete on table public.gestao_plano  to authenticated;

drop policy if exists "gestao_feitos_select" on public.gestao_feitos;
drop policy if exists "gestao_feitos_insert" on public.gestao_feitos;
drop policy if exists "gestao_feitos_update" on public.gestao_feitos;
drop policy if exists "gestao_feitos_delete" on public.gestao_feitos;

create policy "gestao_feitos_select" on public.gestao_feitos
  for select to authenticated using (public.is_gestao_owner());
create policy "gestao_feitos_insert" on public.gestao_feitos
  for insert to authenticated with check (public.is_gestao_owner());
create policy "gestao_feitos_update" on public.gestao_feitos
  for update to authenticated using (public.is_gestao_owner()) with check (public.is_gestao_owner());
create policy "gestao_feitos_delete" on public.gestao_feitos
  for delete to authenticated using (public.is_gestao_owner());

drop policy if exists "gestao_plano_select" on public.gestao_plano;
drop policy if exists "gestao_plano_insert" on public.gestao_plano;
drop policy if exists "gestao_plano_update" on public.gestao_plano;
drop policy if exists "gestao_plano_delete" on public.gestao_plano;

create policy "gestao_plano_select" on public.gestao_plano
  for select to authenticated using (public.is_gestao_owner());
create policy "gestao_plano_insert" on public.gestao_plano
  for insert to authenticated with check (public.is_gestao_owner());
create policy "gestao_plano_update" on public.gestao_plano
  for update to authenticated using (public.is_gestao_owner()) with check (public.is_gestao_owner());
create policy "gestao_plano_delete" on public.gestao_plano
  for delete to authenticated using (public.is_gestao_owner());


-- ──────────────────────────────────────────
-- 7. CONFERÊNCIA
-- ──────────────────────────────────────────
-- Contas liberadas (deve listar só as duas acima):
select email, criado_em from public.gestao_acesso order by email;
