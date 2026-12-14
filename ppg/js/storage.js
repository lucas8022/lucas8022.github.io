/*
 * storage.js — Persistência LOCAL no navegador + geração de arquivos.
 *
 *  1) IndexedDB (banco interno do navegador): cadastros, sessões e amostras.
 *     Durante a coleta as amostras são gravadas em blocos a cada 2 s (e ao sair da aba) -> se a aba fechar / o PC desligar,
 *     a coleta pode ser recuperada ao reabrir o site.
 *  2) Arquivos CSV + Excel (.xlsx) gerados ao finalizar:
 *       - PC (Chrome/Edge): se você escolher uma "pasta de salvamento", são gravados automaticamente em
 *         <pasta>/<ID do indivíduo>/<data_hora>_<sessão>/...   (File System Access API)
 *       - Caso contrário (ou no celular): baixados automaticamente para a pasta Downloads.
 */
(function (root) {
  'use strict';

  /** Colunas da série temporal (mesma ordem em CSV, XLSX e banco). Linhas são guardadas como arrays. */
  const COLS = ['timestamp_utc', 'timestamp_local', 't_ms', 'sample_idx', 'esp_millis', 'ir_raw', 'red_raw',
    'spo2_esp', 'bpm_esp', 'spo2_web', 'bpm_web', 'finger', 'quality', 'marker'];
  const C = Object.fromEntries(COLS.map((c, i) => [c, i]));

  const SUBJECT_LABELS = {
    subject_id: 'ID do indivíduo', display_name: 'Nome / identificador', anonymous: 'Identificação anônima',
    age: 'Idade (anos)', sex: 'Sexo biológico', fitzpatrick: 'Fototipo (Fitzpatrick)',
    skin_color: 'Cor/raça autodeclarada (IBGE)', activity_level: 'Atividade física',
    activity_freq_week: 'Frequência semanal (dias)', nail_polish: 'Esmalte / unha artificial',
    peripheral_temp: 'Temperatura periférica', smoking: 'Tabagismo',
    respiratory_conditions: 'Condições respiratórias', other_conditions: 'Outras condições / medicamentos',
    clinical_notes: 'Observações clínicas', created_at_utc: 'Cadastrado em (UTC)', created_at_local: 'Cadastrado em (local)'
  };
  const SESSION_LABELS = {
    session_id: 'ID da sessão', subject_id: 'ID do indivíduo', source: 'Fonte dos dados',
    port_info: 'Porta', baud_rate: 'Baud rate', line_format: 'Formato das linhas', time_source: 'Origem do tempo',
    finger_site: 'Local de medida', operator: 'Operador', session_notes: 'Observações da sessão',
    fs_measured: 'Taxa medida (Hz)', started_at_utc: 'Início (UTC)', started_at_local: 'Início (local)',
    ended_at_utc: 'Fim (UTC)', ended_at_local: 'Fim (local)', timezone: 'Fuso horário',
    duration_s: 'Duração total (s, inclui pausas)', n_samples: 'Nº de amostras', invalid_lines: 'Linhas descartadas (corrompidas)',
    mean_bpm_esp: 'BPM médio (ESP32)', mean_spo2_esp: 'SpO2 média (ESP32, %)',
    mean_bpm_web: 'BPM médio (navegador)', mean_spo2_web: 'SpO2 média (navegador, %)',
    good_quality_pct: '% do tempo com qualidade "bom"', filter_description: 'Filtro (sinal filtrado / estimativas web)',
    spo2_web_formula: 'Curva SpO2 do navegador', user_agent: 'Navegador', app_version: 'Versão do app', sync_status: 'Sincronização (nuvem)'
  };

  // ---------------------------------------------------------------- utilidades
  function toLocalIso(d) {
    const date = d instanceof Date ? d : new Date(d);
    const off = -date.getTimezoneOffset();
    const sign = off >= 0 ? '+' : '-';
    const pad = (n) => String(Math.abs(n)).padStart(2, '0');
    const local = new Date(date.getTime() + off * 60000);
    return local.toISOString().replace('Z', '') + sign + pad(Math.trunc(off / 60)) + ':' + pad(off % 60);
  }
  function safeName(s) {
    return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'sem_id';
  }
  function csvCell(v) {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  // ---------------------------------------------------------------- IndexedDB
  const DB_NAME = 'ppg-max30102', DB_VER = 1;
  let dbp = null;
  function db() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('subjects')) d.createObjectStore('subjects', { keyPath: 'subject_id' });
        if (!d.objectStoreNames.contains('sessions')) d.createObjectStore('sessions', { keyPath: 'session.session_id' });
        if (!d.objectStoreNames.contains('chunks')) d.createObjectStore('chunks', { keyPath: ['session_id', 'n'] });
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }
  async function tx(store, mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction(store, mode);
      const s = t.objectStore(store);
      let result;
      const r = fn(s);
      if (r && 'onsuccess' in r) r.onsuccess = () => { result = r.result; };
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('transação abortada'));
    });
  }

  const LocalDB = {
    putSubject: (s) => tx('subjects', 'readwrite', (st) => st.put(s)),
    getSubject: (id) => tx('subjects', 'readonly', (st) => st.get(id)),
    listSubjects: async () => ((await tx('subjects', 'readonly', (st) => st.getAll())) || [])
      .sort((a, b) => String(b.created_at_utc).localeCompare(String(a.created_at_utc))),
    putSession: (m) => tx('sessions', 'readwrite', (st) => st.put(m)),
    getSession: (id) => tx('sessions', 'readonly', (st) => st.get(id)),
    listSessions: async () => ((await tx('sessions', 'readonly', (st) => st.getAll())) || [])
      .sort((a, b) => String(b.session.started_at_utc || '').localeCompare(String(a.session.started_at_utc || ''))),
    putChunk: (sessionId, n, rows) => tx('chunks', 'readwrite', (st) => st.put({ session_id: sessionId, n, rows })),
    async getRows(sessionId) {
      const chunks = await tx('chunks', 'readonly', (st) =>
        st.getAll(IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])));
      return (chunks || []).sort((a, b) => a.n - b.n).flatMap((c) => c.rows);
    },
    chunkCount: (sessionId) => tx('chunks', 'readonly', (st) => st.count(IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER]))),
    async deleteSession(sessionId) {
      await tx('chunks', 'readwrite', (st) => st.delete(IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])));
      await tx('sessions', 'readwrite', (st) => st.delete(sessionId));
    },
    getKV: async (key) => { const r = await tx('kv', 'readonly', (st) => st.get(key)); return r ? r.value : undefined; },
    setKV: (key, value) => tx('kv', 'readwrite', (st) => st.put({ key, value })),
    delKV: (key) => tx('kv', 'readwrite', (st) => st.delete(key)),
    /** Pede ao navegador para não apagar os dados quando faltar espaço. */
    async persist() { try { return navigator.storage && navigator.storage.persist ? await navigator.storage.persist() : false; } catch (_) { return false; } }
  };

  // ---------------------------------------------------------------- Arquivos
  function fileBase(meta) {
    const stamp = String(meta.session.started_at_local || '').slice(0, 19).replace(/[:T]/g, '-');
    return `${safeName(meta.subject.subject_id)}_${stamp}`;
  }
  function folderName(meta) {
    const stamp = String(meta.session.started_at_local || '').slice(0, 19).replace(/[:T]/g, '-');
    return `${stamp}_${meta.session.session_id.slice(0, 8)}`;
  }

  function buildCsv(rows) {
    const out = [COLS.join(',')];
    for (const r of rows) out.push(r.map(csvCell).join(','));
    return out.join('\n') + '\n';
  }

  function kvSheet(obj, labels) {
    const aoa = [['Campo', 'Valor']];
    for (const [k, label] of Object.entries(labels)) {
      let v = obj[k];
      if (typeof v === 'boolean') v = v ? 'Sim' : 'Não';
      aoa.push([label, v === undefined || v === null ? '' : v]);
    }
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [{ wch: 42 }, { wch: 70 }];
    return ws;
  }

  /** Gera o .xlsx (abas: Indivíduo, Sessão, Eventos, Amostras) como ArrayBuffer. */
  function buildXlsx(meta, rows) {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, kvSheet(meta.subject, SUBJECT_LABELS), 'Indivíduo');
    XLSX.utils.book_append_sheet(wb, kvSheet(Object.assign({}, meta.session, { sync_status: meta.sync && meta.sync.status }), SESSION_LABELS), 'Sessão');
    const ev = [['timestamp_utc', 'timestamp_local', 't_ms', 'sample_idx', 'tipo', 'rótulo']]
      .concat((meta.events || []).map((e) => [e.timestamp_utc, e.timestamp_local, e.t_ms, e.sample_idx, e.type, e.label]));
    const wsE = XLSX.utils.aoa_to_sheet(ev);
    wsE['!cols'] = [{ wch: 26 }, { wch: 30 }, { wch: 10 }, { wch: 10 }, { wch: 20 }, { wch: 50 }];
    XLSX.utils.book_append_sheet(wb, wsE, 'Eventos');
    const wsA = XLSX.utils.aoa_to_sheet([COLS].concat(rows));
    wsA['!cols'] = COLS.map((c) => ({ wch: c.startsWith('timestamp') ? 28 : 11 }));
    XLSX.utils.book_append_sheet(wb, wsA, 'Amostras');
    return XLSX.write(wb, { bookType: 'xlsx', type: 'array', compression: true });
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  /** Gera os 3 arquivos da sessão. */
  function buildFiles(meta, rows) {
    const base = fileBase(meta);
    const clean = Object.assign({}, meta); delete clean.files;
    return [
      { name: base + '_sessao.xlsx', blob: new Blob([buildXlsx(meta, rows)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }) },
      { name: base + '_amostras.csv', blob: new Blob([buildCsv(rows)], { type: 'text/csv;charset=utf-8' }) },
      { name: base + '_metadados.json', blob: new Blob([JSON.stringify(clean, null, 2)], { type: 'application/json' }) }
    ];
  }

  // ------------- Pasta de salvamento automático (File System Access API — Chrome/Edge no PC)
  const FolderSaver = {
    supported: () => typeof window !== 'undefined' && 'showDirectoryPicker' in window,
    async choose() {
      const h = await window.showDirectoryPicker({ id: 'ppg-dados', mode: 'readwrite' });
      await LocalDB.setKV('dirHandle', h);
      return h;
    },
    get: () => LocalDB.getKV('dirHandle'),
    forget: () => LocalDB.delKV('dirHandle'),
    /** Verifica/pede permissão. Precisa ser chamado durante um clique do usuário para poder pedir. */
    async ensurePermission(h, ask) {
      if (!h) return false;
      if (!h.queryPermission) return true;
      const opts = { mode: 'readwrite' };
      if ((await h.queryPermission(opts)) === 'granted') return true;
      if (ask && (await h.requestPermission(opts)) === 'granted') return true;
      return false;
    },
    /** Grava os arquivos em <pasta>/<subject>/<sessão>/ e devolve o caminho relativo. */
    async save(h, meta, files) {
      const d1 = await h.getDirectoryHandle(safeName(meta.subject.subject_id), { create: true });
      const d2 = await d1.getDirectoryHandle(folderName(meta), { create: true });
      for (const f of files) {
        const fh = await d2.getFileHandle(f.name, { create: true });
        const w = await fh.createWritable();
        await w.write(f.blob);
        await w.close();
      }
      return `${h.name}/${safeName(meta.subject.subject_id)}/${folderName(meta)}/`;
    }
  };

  root.PPGStore = { COLS, C, SUBJECT_LABELS, SESSION_LABELS, toLocalIso, safeName, LocalDB, buildCsv, buildXlsx, buildFiles, downloadBlob, FolderSaver, fileBase };
})(typeof self !== 'undefined' ? self : this);
