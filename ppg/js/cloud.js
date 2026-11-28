/*
 * cloud.js — Banco de dados na nuvem (Supabase = PostgreSQL + API REST), sem bibliotecas externas.
 *
 * Segurança: o site é público (GitHub Pages), então o acesso aos dados exige LOGIN (e-mail/senha
 * de usuários criados no painel do Supabase) e as tabelas têm RLS liberando apenas usuários autenticados.
 * A chave "anon/publishable" vai só no cabeçalho `apikey`; as requisições usam o token do usuário logado.
 *
 * Envio de uma sessão (idempotente — pode ser repetido sem duplicar):
 *   1) upsert do indivíduo  2) upsert da sessão (sync_status = 'uploading')
 *   3) apaga amostras/eventos antigos dessa sessão  4) insere amostras em lotes de 1000 + eventos
 *   5) marca a sessão como 'synced' e registra no sync_log
 * Se cair no meio, a sessão continua 'pending' no navegador e é reenviada automaticamente.
 */
(function (root) {
  'use strict';
  const LS_AUTH = 'ppg-supabase-auth';
  const CHUNK = 1000;      // linhas por requisição (o Supabase limita leituras a 1000 por padrão)

  const SUBJECT_FIELDS = ['subject_id', 'display_name', 'anonymous', 'age', 'sex', 'fitzpatrick', 'skin_color',
    'activity_level', 'activity_freq_week', 'nail_polish', 'peripheral_temp', 'smoking', 'respiratory_conditions',
    'other_conditions', 'clinical_notes', 'created_at_utc', 'created_at_local'];
  const SESSION_FIELDS = ['session_id', 'subject_id', 'source', 'port_info', 'baud_rate', 'line_format', 'time_source',
    'finger_site', 'operator', 'session_notes', 'fs_measured', 'started_at_utc', 'started_at_local', 'ended_at_utc',
    'ended_at_local', 'timezone', 'duration_s', 'n_samples', 'invalid_lines', 'mean_bpm_esp', 'mean_spo2_esp',
    'mean_bpm_web', 'mean_spo2_web', 'good_quality_pct', 'filter_description', 'spo2_web_formula', 'user_agent', 'app_version'];

  const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k] === undefined || o[k] === '' ? null : o[k]]));

  class SupabaseCloud {
    constructor() {
      this.url = ''; this.key = '';
      try { this.auth = JSON.parse(localStorage.getItem(LS_AUTH) || 'null'); } catch (_) { this.auth = null; }
      this.online = null; this.lastError = null;
    }
    configure(url, key) { this.url = String(url || '').trim().replace(/\/+$/, ''); this.key = String(key || '').trim(); }
    configured() { return !!(this.url && this.key); }
    loggedIn() { return !!(this.auth && this.auth.refresh_token); }
    user() { return this.auth && this.auth.user ? this.auth.user.email : null; }
    ready() { return this.configured() && this.loggedIn(); }

    _saveAuth(j) {
      this.auth = { access_token: j.access_token, refresh_token: j.refresh_token,
        expires_at: Date.now() + (j.expires_in || 3600) * 1000, user: { email: j.user && j.user.email } };
      localStorage.setItem(LS_AUTH, JSON.stringify(this.auth));
    }
    async _authCall(grant, body) {
      const r = await fetch(`${this.url}/auth/v1/token?grant_type=${grant}`, {
        method: 'POST', headers: { apikey: this.key, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error_description || j.msg || j.message || j.error || `Falha no login (HTTP ${r.status})`);
      this._saveAuth(j);
      return j;
    }
    async login(email, password) {
      if (!this.configured()) throw new Error('Preencha a URL e a chave do Supabase.');
      await this._authCall('password', { email, password });
      this.online = true; this.lastError = null;
    }
    logout() { this.auth = null; localStorage.removeItem(LS_AUTH); }
    async _token() {
      if (!this.loggedIn()) throw new Error('Faça login na nuvem (aba Configurações).');
      if (!this.auth.access_token || Date.now() > this.auth.expires_at - 60000) {
        try { await this._authCall('refresh_token', { refresh_token: this.auth.refresh_token }); }
        catch (e) {
          if (/invalid|expired|not found|revoked/i.test(e.message)) this.logout();
          throw e;
        }
      }
      return this.auth.access_token;
    }

    /** Requisição à API REST (PostgREST). */
    async rest(method, path, body, prefer, retried) {
      const token = await this._token();
      const headers = { apikey: this.key, Authorization: `Bearer ${token}` };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (prefer) headers.Prefer = prefer;
      let r;
      try {
        r = await fetch(`${this.url}/rest/v1/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      } catch (e) {
        this.online = false; this.lastError = 'Sem conexão com a nuvem';
        throw new Error('Sem conexão com a nuvem (' + e.message + ')');
      }
      if (r.status === 401 && !retried) { this.auth.expires_at = 0; return this.rest(method, path, body, prefer, true); }
      const text = await r.text();
      let j = null; try { j = text ? JSON.parse(text) : null; } catch (_) { j = text; }
      if (!r.ok) {
        const msg = (j && (j.message || j.hint || j.details)) || `HTTP ${r.status}`;
        this.lastError = msg;
        if (r.status >= 500) this.online = false;
        throw new Error(msg + (j && j.code ? ` [${j.code}]` : ''));
      }
      this.online = true; this.lastError = null;
      return j;
    }

    async ping() {
      await this.rest('GET', 'sessions?select=session_id&limit=1');
      return true;
    }

    /** Envia uma sessão completa. `rows` = arrays na ordem PPGStore.COLS. */
    async pushSession(meta, rows, onProgress = () => {}) {
      const S = root.PPGStore, C = S.C;
      const sid = meta.session.session_id;
      await this.rest('POST', 'subjects?on_conflict=subject_id', [pick(meta.subject, SUBJECT_FIELDS)], 'resolution=merge-duplicates,return=minimal');
      const sess = pick(Object.assign({}, meta.session, { subject_id: meta.subject.subject_id }), SESSION_FIELDS);
      sess.sync_status = 'uploading';
      await this.rest('POST', 'sessions?on_conflict=session_id', [sess], 'resolution=merge-duplicates,return=minimal');
      await this.rest('DELETE', `ppg_samples?session_id=eq.${sid}`, undefined, 'return=minimal');
      await this.rest('DELETE', `session_events?session_id=eq.${sid}`, undefined, 'return=minimal');
      for (let i = 0; i < rows.length; i += CHUNK) {
        const part = rows.slice(i, i + CHUNK).map((r) => ({
          session_id: sid, sample_idx: r[C.sample_idx], t_ms: r[C.t_ms], ts_utc: r[C.timestamp_utc],
          esp_millis: r[C.esp_millis], ir_raw: r[C.ir_raw], red_raw: r[C.red_raw],
          spo2_esp: r[C.spo2_esp], bpm_esp: r[C.bpm_esp], spo2_web: r[C.spo2_web], bpm_web: r[C.bpm_web],
          finger: r[C.finger] === null || r[C.finger] === undefined ? null : !!r[C.finger],
          quality: r[C.quality], marker: r[C.marker] || null
        }));
        await this.rest('POST', 'ppg_samples', part, 'return=minimal');
        onProgress(Math.min(rows.length, i + CHUNK), rows.length);
      }
      const evs = (meta.events || []).map((e) => ({ session_id: sid, sample_idx: e.sample_idx, t_ms: e.t_ms, ts_utc: e.timestamp_utc, event_type: e.type, label: e.label || null }));
      if (evs.length) await this.rest('POST', 'session_events', evs, 'return=minimal');
      await this.rest('PATCH', `sessions?session_id=eq.${sid}`, { sync_status: 'synced', synced_at: new Date().toISOString() }, 'return=minimal');
      await this.rest('POST', 'sync_log', [{ session_id: sid, status: 'synced', attempts: ((meta.sync && meta.sync.attempts) || 0) + 1,
        n_samples: rows.length, message: 'ok', client: navigator.userAgent.slice(0, 200) }], 'return=minimal');
      return rows.length;
    }

    /** Lista as sessões que estão na nuvem (mais recentes primeiro). */
    async listSessions() {
      return this.rest('GET', 'sessions?select=session_id,subject_id,started_at_local,started_at_utc,duration_s,n_samples,mean_bpm_esp,mean_spo2_esp,source,sync_status&order=started_at_utc.desc&limit=300');
    }

    /** Baixa uma sessão completa da nuvem e devolve {meta, rows} no mesmo formato local. */
    async fetchSession(sid, onProgress = () => {}) {
      const S = root.PPGStore;
      const [sess] = await this.rest('GET', `sessions?session_id=eq.${sid}&select=*`);
      if (!sess) throw new Error('Sessão não encontrada na nuvem.');
      const [subject] = await this.rest('GET', `subjects?subject_id=eq.${encodeURIComponent(sess.subject_id)}&select=*`);
      const evs = await this.rest('GET', `session_events?session_id=eq.${sid}&select=*&order=id.asc`);
      const rows = [];
      for (let off = 0; ; off += CHUNK) {
        const part = await this.rest('GET', `ppg_samples?session_id=eq.${sid}&select=*&order=sample_idx.asc&limit=${CHUNK}&offset=${off}`);
        for (const p of part) {
          const ts = p.ts_utc ? new Date(p.ts_utc) : null;
          rows.push([ts ? ts.toISOString() : null, ts ? S.toLocalIso(ts) : null, p.t_ms, p.sample_idx, p.esp_millis, p.ir_raw, p.red_raw,
            p.spo2_esp, p.bpm_esp, p.spo2_web, p.bpm_web, p.finger === null ? null : (p.finger ? 1 : 0), p.quality, p.marker || '']);
        }
        onProgress(rows.length, sess.n_samples || rows.length);
        if (part.length < CHUNK) break;
      }
      const meta = {
        subject: subject || { subject_id: sess.subject_id },
        session: sess,
        events: (evs || []).map((e) => ({ timestamp_utc: e.ts_utc, timestamp_local: e.ts_utc ? S.toLocalIso(new Date(e.ts_utc)) : '', t_ms: e.t_ms, sample_idx: e.sample_idx, type: e.event_type, label: e.label })),
        sync: { status: 'synced' }
      };
      return { meta, rows };
    }
  }

  root.PPGCloud = new SupabaseCloud();
})(typeof self !== 'undefined' ? self : this);
