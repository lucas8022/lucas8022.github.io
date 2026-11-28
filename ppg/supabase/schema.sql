-- =====================================================================
--  PPG MAX30102 — Esquema do banco (Supabase / PostgreSQL)
--  Como usar: Supabase > SQL Editor > New query > cole TUDO > Run.
--  Pode rodar de novo sem problemas (idempotente).
-- =====================================================================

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

-- Série temporal completa (uma linha por amostra)
create table if not exists public.ppg_samples (
    id          bigserial primary key,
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
create index if not exists idx_ppg_samples_session on public.ppg_samples(session_id, sample_idx);

-- Eventos (início, pausa, retomada, marcações, desconexões, fim)
create table if not exists public.session_events (
    id          bigserial primary key,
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
    id          bigserial primary key,
    session_id  uuid not null,
    status      text not null,
    attempts    integer not null default 1,
    n_samples   integer,
    message     text,
    client      text,
    created_at  timestamptz not null default now(),
    created_by  uuid default auth.uid()
);

-- ---------------------------------------------------------------------
--  SEGURANÇA (RLS): somente usuários LOGADOS leem/gravam.
--  Visitantes do site (sem login) não veem nada, mesmo tendo a chave anon.
--  Crie os usuários da equipe em: Authentication > Users > Add user.
-- ---------------------------------------------------------------------
alter table public.subjects       enable row level security;
alter table public.sessions       enable row level security;
alter table public.ppg_samples    enable row level security;
alter table public.session_events enable row level security;
alter table public.sync_log       enable row level security;

drop policy if exists equipe_subjects on public.subjects;
create policy equipe_subjects on public.subjects for all to authenticated using (true) with check (true);
drop policy if exists equipe_sessions on public.sessions;
create policy equipe_sessions on public.sessions for all to authenticated using (true) with check (true);
drop policy if exists equipe_samples on public.ppg_samples;
create policy equipe_samples on public.ppg_samples for all to authenticated using (true) with check (true);
drop policy if exists equipe_events on public.session_events;
create policy equipe_events on public.session_events for all to authenticated using (true) with check (true);
drop policy if exists equipe_sync_log on public.sync_log;
create policy equipe_sync_log on public.sync_log for all to authenticated using (true) with check (true);

-- Permissões de tabela (o Supabase já concede por padrão; repetido aqui por garantia)
grant select, insert, update, delete on public.subjects, public.sessions, public.ppg_samples,
      public.session_events, public.sync_log to authenticated;
grant usage, select on all sequences in schema public to authenticated;
revoke all on public.subjects, public.sessions, public.ppg_samples, public.session_events, public.sync_log from anon;
