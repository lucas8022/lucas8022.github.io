-- =====================================================================
--  PPG MAX30102 — Esquema do banco (Supabase / PostgreSQL)
--  Como usar: Supabase > SQL Editor > New query > cole TUDO > Run.
--  Pode rodar de novo sem problemas (idempotente).
--
--  Acesso: somente usuários que estão na tabela public.lab_members.
--  Ter uma conta no Auth NÃO basta (alguém poderia se cadastrar sozinho).
--  Para liberar uma pessoa da equipe, depois de criá-la em Authentication > Users:
--     insert into public.lab_members (user_id, email)
--     select id, email from auth.users where email = 'pessoa@exemplo.com';
-- =====================================================================

-- Membros da equipe autorizados (só o dono do projeto altera, pelo painel/SQL)
create table if not exists public.lab_members (
    user_id     uuid primary key references auth.users(id) on delete cascade,
    email       text,
    added_at    timestamptz not null default now()
);

-- Indivíduos / voluntários
create table if not exists public.subjects (
    subject_id              text primary key,                 -- código (pode ser anônimo, ex.: VOL-001)
    display_name            text,
    anonymous               boolean not null default false,
    age                     integer check (age between 0 and 130),
    sex                     text,                             -- feminino | masculino | intersexo | nao_informado
    fitzpatrick             text,                             -- I..VI
    skin_color              text,                             -- autodeclaração IBGE
    activity_level          text,                             -- sedentario | leve | moderada | intensa
    activity_freq_week      integer check (activity_freq_week between 0 and 7),
    nail_polish             boolean,
    peripheral_temp         text,                             -- fria | normal | quente | nao_avaliada
    smoking                 text,                             -- nunca | ex | atual | nao_informado
    respiratory_conditions  text,
    other_conditions        text,
    clinical_notes          text,
    created_at_utc          timestamptz not null default now(),
    created_at_local        text,
    updated_at              timestamptz not null default now()
);

-- Sessões de coleta
create table if not exists public.sessions (
    session_id          uuid primary key,
    subject_id          text not null references public.subjects(subject_id) on update cascade,
    source              text,            -- serial | simulador
    port_info           text,
    baud_rate           integer,
    line_format         text,            -- ir,red,spo2,bpm | millis,ir,red,spo2,bpm | ir,red
    time_source         text,            -- esp_millis | pc_estimado
    finger_site         text,
    operator            text,
    session_notes       text,
    fs_measured         real,
    started_at_utc      timestamptz not null,
    started_at_local    text,
    ended_at_utc        timestamptz,
    ended_at_local      text,
    timezone            text,
    duration_s          real,
    n_samples           integer,
    invalid_lines       integer,
    mean_bpm_esp        real,
    mean_spo2_esp       real,
    mean_bpm_web        real,
    mean_spo2_web       real,
    good_quality_pct    real,
    filter_description  text,
    spo2_web_formula    text,
    user_agent          text,
    app_version         text,
    sync_status         text not null default 'uploading',   -- uploading | synced
    synced_at           timestamptz,
    uploaded_by         uuid default auth.uid()
);
create index if not exists idx_sessions_subject on public.sessions(subject_id);
create index if not exists idx_sessions_started on public.sessions(started_at_utc desc);

-- Série temporal completa (uma linha por amostra).
-- A restrição UNIQUE (session_id, sample_idx) já cria o índice usado nas buscas por sessão.
create table if not exists public.ppg_samples (
    id          bigint generated always as identity primary key,
    session_id  uuid not null references public.sessions(session_id) on delete cascade,
    sample_idx  integer not null,
    t_ms        double precision,        -- ms desde o início da coleta
    ts_utc      timestamptz,
    esp_millis  bigint,                  -- millis() do ESP32 (se o firmware enviar)
    ir_raw      integer,
    red_raw     integer,
    spo2_esp    real,                    -- calculado no firmware
    bpm_esp     real,
    spo2_web    real,                    -- estimado no navegador (comparação)
    bpm_web     real,
    finger      boolean,
    quality     text,
    marker      text,
    unique (session_id, sample_idx)
);
drop index if exists public.idx_ppg_samples_session;   -- redundante com a UNIQUE acima

-- Eventos (início, pausa, retomada, marcações, desconexões, fim)
create table if not exists public.session_events (
    id          bigint generated always as identity primary key,
    session_id  uuid not null references public.sessions(session_id) on delete cascade,
    sample_idx  integer,
    t_ms        double precision,
    ts_utc      timestamptz,
    event_type  text not null,
    label       text
);
create index if not exists idx_session_events_session on public.session_events(session_id);

-- Histórico de sincronizações
create table if not exists public.sync_log (
    id          bigint generated always as identity primary key,
    session_id  uuid not null,
    status      text not null,
    attempts    integer not null default 1,
    n_samples   integer,
    message     text,
    client      text,
    created_at  timestamptz not null default now(),
    created_by  uuid default auth.uid()
);
create index if not exists idx_sync_log_session on public.sync_log(session_id);

-- ---------------------------------------------------------------------
--  SEGURANÇA (RLS)
-- ---------------------------------------------------------------------
alter table public.lab_members    enable row level security;
alter table public.subjects       enable row level security;
alter table public.sessions       enable row level security;
alter table public.ppg_samples    enable row level security;
alter table public.session_events enable row level security;
alter table public.sync_log       enable row level security;

-- Cada membro só enxerga a própria linha em lab_members; ninguém altera pelo site.
drop policy if exists membro_ve_a_si on public.lab_members;
create policy membro_ve_a_si on public.lab_members for select to authenticated
  using (user_id = (select auth.uid()));

-- Dados da pesquisa: compartilhados entre os membros da equipe.
do $$
declare
  t text;
  membro constant text := 'exists (select 1 from public.lab_members m where m.user_id = (select auth.uid()))';
begin
  foreach t in array array['subjects','sessions','ppg_samples','session_events','sync_log'] loop
    execute format('drop policy if exists equipe_le on public.%I', t);
    execute format('drop policy if exists equipe_insere on public.%I', t);
    execute format('drop policy if exists equipe_altera on public.%I', t);
    execute format('drop policy if exists equipe_apaga on public.%I', t);
    execute format('drop policy if exists %I on public.%I', 'equipe_' || t, t);  -- nome antigo
    execute format('create policy equipe_le on public.%I for select to authenticated using (%s)', t, membro);
    execute format('create policy equipe_insere on public.%I for insert to authenticated with check (%s)', t, membro);
    execute format('create policy equipe_altera on public.%I for update to authenticated using (%s) with check (%s)', t, membro, membro);
    execute format('create policy equipe_apaga on public.%I for delete to authenticated using (%s)', t, membro);
  end loop;
end $$;
-- nomes antigos de políticas de versões anteriores deste arquivo
drop policy if exists equipe_samples on public.ppg_samples;
drop policy if exists equipe_events on public.session_events;

-- Exposição na API de dados (tabelas novas não são expostas automaticamente)
grant select on public.lab_members to authenticated;
grant select, insert, update, delete on public.subjects, public.sessions, public.ppg_samples,
      public.session_events, public.sync_log to authenticated;
revoke all on public.lab_members, public.subjects, public.sessions, public.ppg_samples,
      public.session_events, public.sync_log from anon;
