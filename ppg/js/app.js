/*
 * app.js — Lógica do dashboard (site estático, roda 100% no navegador).
 *
 * Fluxo: Cadastro (obrigatório) -> Conectar ESP32 (Web Serial) -> Iniciar / Pausar / Marcar / Finalizar
 *        -> arquivos CSV/XLSX/JSON (pasta escolhida ou Downloads) + IndexedDB -> nuvem (Supabase, opcional).
 */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const DSP = window.PPGDSP, ACQ = window.PPGAcq, S = window.PPGStore, DB = S.LocalDB, Cloud = window.PPGCloud;
  const APP_VERSION = '2.0.0-web';
  const CFG = window.PPG_CONFIG || {};

  // ------------------------------------------------------------ configurações (localStorage)
  const LS_SETTINGS = 'ppg-settings';
  const settings = Object.assign({
    baud: 115200, autoDl: true, csv: true, xlsx: true, json: true,
    finger: 40000, A: 110, B: -25, C: 0,
    url: CFG.supabaseUrl || '', key: CFG.supabaseAnonKey || ''
  }, (() => { try { return JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}'); } catch (_) { return {}; } })());
  const saveSettings = () => { try { localStorage.setItem(LS_SETTINGS, JSON.stringify(settings)); } catch (_) { /* ignora */ } };
  Cloud.configure(settings.url, settings.key);

  // ------------------------------------------------------------ estado
  const st = {
    src: null, srcKind: null, connected: false, portInfo: '', format: null, invalid: 0,
    lastSampleAt: 0, consoleLines: [], rawLines: [],
    subject: null, sessionFields: null,
    sess: null,               // sessão corrente (ver newSession)
    dir: null,                // pasta de salvamento (FileSystemDirectoryHandle)
    mode: 'filt', winSec: 10, invert: true, markers: [],
    wakeLock: null, lastEspMsgEvent: 0
  };
  const analyzer = new DSP.PpgAnalyzer(50, { fingerThreshold: settings.finger, spo2A: settings.A, spo2B: settings.B, spo2C: settings.C });
  const stamper = new ACQ.Timestamper();
  const rate = new ACQ.RateMeter();
  const parser = new ACQ.LineParser(onLine);
  const latest = { spo2Esp: null, bpmEsp: null };
  const buf = { x: [], irRaw: [], redRaw: [], irF: [], redF: [] };

  // ------------------------------------------------------------ utilidades de interface
  function toast(msg, isErr = false) {
    const t = $('toast');
    t.textContent = msg; t.className = 'toast show' + (isErr ? ' err' : '');
    clearTimeout(toast._t); toast._t = setTimeout(() => (t.className = 'toast'), 4500);
  }
  const esc = (s) => String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtTime = (s) => {
    s = Math.max(0, Math.floor(s || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    return (h ? String(h).padStart(2, '0') + ':' : '') + String(m).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
  };
  const r1 = (v, d = 1) => (v === null || v === undefined || Number.isNaN(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
  const nowPair = (d = new Date()) => ({ utc: d.toISOString(), local: S.toLocalIso(d) });
  const QUALITY = { bom: 'Bom', ruidoso: 'Ruidoso', fraco: 'Sinal fraco', saturado: 'Saturado', sem_dedo: 'Sem dedo', estabilizando: 'Estabilizando…', sem_sinal: 'Sem sinal' };
  const STATE = { ready: 'Pronta (aguardando início)', recording: '● Gravando', paused: '❚❚ Pausada', finishing: 'Salvando…' };
  const SYNC = { synced: 'Na nuvem', pending: 'Pendente', local_only: 'Só local', uploading: 'Enviando…', error: 'Erro' };
  const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  // ------------------------------------------------------------ abas
  function showView(id) {
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === id));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === id));
    if (id === 'viewHistorico') renderHistory();
    if (id === 'viewColeta') { chartIr.resize(); chartRed.resize(); }
    if (id === 'viewConfig') renderConfig();
  }
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => !t.disabled && showView(t.dataset.view)));

  // ------------------------------------------------------------ gráficos
  const markerPlugin = {
    id: 'markers',
    afterDatasetsDraw(chart) {
      const { ctx, chartArea: a, scales: { x } } = chart;
      ctx.save();
      for (const m of st.markers) {
        if (m.x < x.min || m.x > x.max) continue;
        const px = x.getPixelForValue(m.x);
        ctx.strokeStyle = m.color || '#d69e2e'; ctx.setLineDash([4, 3]); ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(px, a.top); ctx.lineTo(px, a.bottom); ctx.stroke();
        ctx.setLineDash([]); ctx.fillStyle = m.color || '#975a16'; ctx.font = '11px Segoe UI, sans-serif';
        ctx.fillText(m.label.slice(0, 24), Math.min(px + 4, a.right - 80), a.top + 12);
      }
      ctx.restore();
    }
  };
  function makeChart(canvas, color, title) {
    return new Chart(canvas, {
      type: 'line',
      data: { datasets: [{ label: title, data: [], borderColor: color, borderWidth: 1.6, pointRadius: 0, tension: 0 }] },
      options: {
        animation: false, parsing: false, normalized: true, responsive: true, maintainAspectRatio: false,
        events: [],
        plugins: { legend: { display: true, labels: { boxWidth: 12, color: '#34414d' } }, tooltip: { enabled: false } },
        scales: {
          x: { type: 'linear', title: { display: true, text: 'tempo (s)' }, ticks: { maxTicksLimit: 11 }, grid: { color: '#eef2f5' } },
          y: { title: { display: true, text: 'counts ADC' }, grid: { color: '#eef2f5' }, ticks: { maxTicksLimit: 6 } }
        }
      },
      plugins: [markerPlugin]
    });
  }
  const css = getComputedStyle(document.documentElement);
  const chartIr = makeChart($('chartIr'), css.getPropertyValue('--ir').trim(), 'IR (infravermelho)');
  const chartRed = makeChart($('chartRed'), css.getPropertyValue('--red').trim(), 'RED (vermelho)');

  function updatePlotLabel() {
    $('plotLabel').textContent = st.mode === 'raw'
      ? 'Plotando: sinal BRUTO do ADC de 18 bits, exatamente como veio do ESP32 (inclui a componente DC). Sem filtro.'
      : `Plotando: sinal FILTRADO no navegador — ${DSP.FILTER_DESCRIPTION}${st.invert ? '; eixo invertido (sístole para cima)' : ''}. Os arquivos sempre guardam o sinal bruto.`;
    const y = st.mode === 'raw' ? 'counts ADC (bruto)' : 'counts ADC (AC filtrado)';
    chartIr.options.scales.y.title.text = y; chartRed.options.scales.y.title.text = y;
  }
  function clearChart() { for (const k of Object.keys(buf)) buf[k] = []; st.markers = []; }

  let lastDraw = 0;
  function frame(t) {
    requestAnimationFrame(frame);
    if (t - lastDraw < 40 || !buf.x.length || !$('viewColeta').classList.contains('active') || document.hidden) return;
    lastDraw = t;
    const xmax = buf.x[buf.x.length - 1], xmin = xmax - st.winSec;
    let i0 = buf.x.length - 1;
    while (i0 > 0 && buf.x[i0 - 1] >= xmin) i0--;
    const sgn = st.mode === 'filt' && st.invert ? -1 : 1;
    const irS = st.mode === 'raw' ? buf.irRaw : buf.irF, redS = st.mode === 'raw' ? buf.redRaw : buf.redF;
    const n = buf.x.length - i0, irD = new Array(n), redD = new Array(n);
    for (let i = i0, k = 0; i < buf.x.length; i++, k++) {
      irD[k] = { x: buf.x[i], y: sgn * irS[i] };
      redD[k] = { x: buf.x[i], y: sgn * redS[i] };
    }
    for (const [c, d] of [[chartIr, irD], [chartRed, redD]]) {
      c.data.datasets[0].data = d;
      c.options.scales.x.min = xmin; c.options.scales.x.max = xmax;
      c.update('none');
    }
  }
  requestAnimationFrame(frame);

  // ------------------------------------------------------------ recepção das linhas
  function consoleLog(text) {
    const time = new Date().toLocaleTimeString('pt-BR');
    st.consoleLines.push(`${time}  ${text}`);
    if (st.consoleLines.length > 60) st.consoleLines.shift();
  }

  function onLine(p, arrival) {
    if (p.kind === 'message') {
      consoleLog('◆ ' + p.text);
      const s = st.sess;
      if (s && (s.state === 'recording' || s.state === 'paused') && Date.now() - st.lastEspMsgEvent > 2000) {
        st.lastEspMsgEvent = Date.now();
        addEvent('esp_mensagem', p.text.slice(0, 120));
      }
      return;
    }
    if (p.kind === 'invalid') { st.invalid++; if (st.sess && st.sess.state === 'recording') st.sess.invalid++; return; }
    if (p.kind !== 'sample') return;

    st.format = p.fmt;
    const t = stamper.stamp(arrival, p.espMs);
    rate.push(p.espMs !== null ? t : arrival);
    const f = analyzer.push(p.ir, p.red);
    latest.spo2Esp = p.spo2Esp; latest.bpmEsp = p.bpmEsp;
    st.lastSampleAt = performance.now();
    st.rawLines.push(p.raw); if (st.rawLines.length > 6) st.rawLines.shift();

    const xs = t / 1000;
    if (buf.x.length && xs < buf.x[buf.x.length - 1] - 1) clearChart();
    buf.x.push(xs); buf.irRaw.push(p.ir); buf.redRaw.push(p.red); buf.irF.push(f.ir); buf.redF.push(f.red);
    const cap = 25 * 220;
    if (buf.x.length > cap + 500) for (const k of Object.keys(buf)) buf[k].splice(0, buf[k].length - cap);

    recordSample(p, t);
  }

  function recordSample(p, t) {
    const s = st.sess;
    if (!s || s.state !== 'recording') return;
    if (s.tStart === null) { s.tStart = t; s.startWall = Date.now(); }
    const tRel = t - s.tStart;
    s.lastTrel = tRel;
    const when = new Date(s.startWall + tRel);
    const m = analyzer.metrics;
    s.rows.push([
      when.toISOString(), S.toLocalIso(when), r1(tRel, 2), s.rows.length, p.espMs,
      p.ir, p.red, p.spo2Esp, p.bpmEsp, m.spo2, m.bpm,
      p.ir > settings.finger ? 1 : 0, m.quality, s.pendingMarker || ''
    ]);
    s.pendingMarker = '';
  }

  // ------------------------------------------------------------ conexão (serial / simulador)
  function onSrcStatus(status) {
    if (status === 'connected') {
      st.connected = true;
      consoleLog(`— conectado (${st.src.info})`);
      if (st.sess && (st.sess.state === 'recording' || st.sess.state === 'paused')) addEvent('serial_reconectado', st.src.info);
    } else {
      const wasConnected = st.connected;
      st.connected = false;
      if (wasConnected) {
        consoleLog(status === 'lost' ? '— dispositivo desconectado (cabo removido?)' : '— desconectado');
        if (st.sess && (st.sess.state === 'recording' || st.sess.state === 'paused')) {
          addEvent('serial_desconectado', status);
          toast('ESP32 desconectado! A coleta continua aberta: reconecte o cabo e clique em Conectar.', true);
        } else if (status === 'lost') toast('ESP32 desconectado.', true);
      }
      st.src = null; st.srcKind = null;
    }
    renderAll();
  }

  function prepareForNewSource() {
    parser.reset();
    const recording = st.sess && (st.sess.state === 'recording' || st.sess.state === 'paused');
    if (!recording) { stamper.reset(); rate.reset(); analyzer.reset(); clearChart(); }
    st.invalid = 0;
  }

  async function connectSerial(port) {
    if (!ACQ.SerialSource.supported()) { toast(serialUnsupportedMsg(), true); return; }
    if (st.connected) { await disconnect(); return; }
    prepareForNewSource();
    const src = new ACQ.SerialSource({
      onText: (txt, t) => parser.feed(txt, t),
      onStatus: onSrcStatus,
      onError: (e) => consoleLog('⚠ erro na serial: ' + e.message)
    });
    st.src = src; st.srcKind = 'serial';
    settings.baud = Number($('selBaud').value); saveSettings();
    try {
      await src.open(settings.baud, port);
      st.portInfo = src.info;
      refreshKnownPorts();
    } catch (e) {
      st.src = null; st.srcKind = null;
      if (e.name === 'NotFoundError') return;   // usuário cancelou o seletor
      const busy = /already open|Failed to open|NetworkError/i.test(e.message);
      toast(busy ? 'Não foi possível abrir a porta. Feche o Monitor Serial da Arduino IDE / outra aba que esteja usando o ESP32.' : 'Erro ao conectar: ' + e.message, true);
    }
    renderAll();
  }

  async function disconnect() {
    const s = st.src;
    if (s) await s.close();
  }

  async function refreshKnownPorts() {
    if (!ACQ.SerialSource.supported()) return;
    try {
      const ports = await navigator.serial.getPorts();
      $('btnReconnect').hidden = !(ports.length && !st.connected);
      $('btnReconnect')._port = ports[0];
    } catch (_) { /* ignora */ }
  }

  async function toggleSimulator() {
    if (st.srcKind === 'sim') { await disconnect(); return; }
    if (st.connected) { toast('Desconecte o ESP32 antes de usar o simulador.', true); return; }
    prepareForNewSource();
    const src = new ACQ.SimulatorSource({ onText: (txt, t) => parser.feed(txt, t), onStatus: onSrcStatus }, {
      fs: Number($('simFs').value), bpm: Number($('simBpm').value), spo2: Number($('simSpo2').value), withMillis: $('simMillis').checked
    });
    src.setFinger($('simFinger').checked);
    st.src = src; st.srcKind = 'sim'; st.portInfo = 'simulador';
    await src.open();
  }

  function serialUnsupportedMsg() {
    if (IS_IOS) return 'iPhone/iPad não permitem acesso à porta USB-serial em nenhum navegador. Use um PC (Chrome/Edge) ou Android (Chrome 148+ com cabo OTG). Aqui você pode usar o simulador e ver as sessões da nuvem.';
    return 'Este navegador não tem Web Serial. Use Google Chrome ou Microsoft Edge no PC, ou Chrome atualizado (148+) no Android com cabo OTG.';
  }

  // ------------------------------------------------------------ sessão
  function newSession(subject, fields) {
    st.sess = {
      id: crypto.randomUUID(), subject, fields, state: 'ready',
      rows: [], flushed: 0, chunkN: 0, tStart: null, startWall: null, lastTrel: 0,
      events: [], pendingMarker: '', invalid: 0, started: null
    };
    st.markers = [];
  }

  function addEvent(type, label = '') {
    const s = st.sess; if (!s) return null;
    const t = nowPair();
    const ev = { timestamp_utc: t.utc, timestamp_local: t.local, t_ms: r1(s.lastTrel, 1), sample_idx: s.rows.length, type, label };
    s.events.push(ev);
    const tag = label ? `${type}:${label}` : type;
    s.pendingMarker = s.pendingMarker ? s.pendingMarker + '|' + tag : tag;
    if (buf.x.length && ['start', 'marcador', 'pausa', 'retomada'].includes(type)) {
      st.markers.push({ x: buf.x[buf.x.length - 1], label: label || type, color: type === 'start' ? '#1f8a4c' : type === 'marcador' ? '#975a16' : '#b7791f' });
    }
    return ev;
  }

  /** Monta metadados (indivíduo + resumo + eventos). */
  function buildMeta(s, status) {
    const C = S.C, rows = s.rows;
    const col = (c) => rows.map((r) => r[c]).filter((v) => v !== null && v !== undefined);
    const avg = (a) => (a.length ? r1(a.reduce((x, y) => x + y, 0) / a.length, 1) : null);
    // taxa medida desconsiderando pausas (intervalos > 1 s)
    let span = 0;
    for (let i = 1; i < rows.length; i++) { const dt = rows[i][C.t_ms] - rows[i - 1][C.t_ms]; if (dt > 0 && dt < 1000) span += dt; }
    const last = rows.length ? rows[rows.length - 1][C.t_ms] : 0;
    const good = rows.filter((r) => r[C.quality] === 'bom').length;
    return {
      schema_version: 2,
      status,
      subject: s.subject,
      session: {
        session_id: s.id, subject_id: s.subject.subject_id,
        source: s.source, port_info: s.portInfo, baud_rate: s.source === 'serial' ? settings.baud : null,
        line_format: st.format, time_source: stamper.source,
        finger_site: s.fields.finger_site, operator: s.fields.operator, session_notes: s.fields.session_notes,
        fs_measured: span > 0 ? r1(((rows.length - 1) * 1000) / span, 2) : null,
        started_at_utc: s.started && s.started.utc, started_at_local: s.started && s.started.local,
        ended_at_utc: s.ended ? s.ended.utc : null, ended_at_local: s.ended ? s.ended.local : null,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        duration_s: r1(last / 1000, 2), n_samples: rows.length, invalid_lines: s.invalid,
        mean_bpm_esp: avg(col(C.bpm_esp)), mean_spo2_esp: avg(col(C.spo2_esp)),
        mean_bpm_web: avg(col(C.bpm_web)), mean_spo2_web: avg(col(C.spo2_web)),
        good_quality_pct: rows.length ? r1((good / rows.length) * 100, 1) : null,
        filter_description: DSP.FILTER_DESCRIPTION,
        spo2_web_formula: `SpO2 = ${settings.A} + (${settings.B})·R + (${settings.C})·R² (R = razão das razões; não calibrada clinicamente)`,
        user_agent: navigator.userAgent, app_version: APP_VERSION
      },
      events: s.events,
      sync: s.sync || { status: 'local_only', attempts: 0 },
      files: s.files || null
    };
  }

  /** Grava as amostras novas no IndexedDB (a cada 5 s durante a coleta). */
  let flushing = false;
  async function flush() {
    const s = st.sess;
    if (!s || !s.started || flushing) return;
    flushing = true;
    try {
      const upto = s.rows.length;
      if (upto > s.flushed) {
        await DB.putChunk(s.id, s.chunkN++, s.rows.slice(s.flushed, upto));
        s.flushed = upto;
      }
      await DB.putSession(buildMeta(s, s.state === 'finishing' ? 'finished' : 'recording'));
    } catch (e) {
      console.error(e);
      toast('Falha ao gravar no navegador: ' + e.message, true);
    } finally { flushing = false; }
  }

  async function startRecording() {
    const s = st.sess;
    if (!s || s.state !== 'ready') return;
    if (!st.connected) { toast('Conecte o ESP32 (ou o simulador) antes de iniciar.', true); return; }
    // Pede a permissão da pasta agora (precisa do clique do usuário)
    if (st.dir) { try { await S.FolderSaver.ensurePermission(st.dir, true); } catch (_) { /* segue com downloads */ } }
    s.started = nowPair();
    s.source = st.srcKind === 'sim' ? 'simulador' : 'serial';
    s.portInfo = st.portInfo;
    s.state = 'recording';
    addEvent('start', 'Início da coleta');
    DB.persist();
    await flush();
    requestWakeLock();
    renderAll();
    toast('Coleta iniciada — gravando.');
  }

  function togglePause() {
    const s = st.sess; if (!s) return;
    if (s.state === 'recording') { s.state = 'paused'; addEvent('pausa', 'Pausa'); }
    else if (s.state === 'paused') { s.state = 'recording'; addEvent('retomada', 'Retomada'); }
    renderAll();
  }

  function markEvent() {
    const s = st.sess; if (!s || (s.state !== 'recording' && s.state !== 'paused')) return;
    const label = $('markerLabel').value.trim().replace(/[\r\n]+/g, ' ').slice(0, 200) || 'Evento';
    addEvent('marcador', label);
    $('markerLabel').value = '';
    renderAll();
    toast('Evento marcado: ' + label);
  }

  /** Gera e salva os arquivos (pasta escolhida ou downloads). */
  async function exportFiles(meta, rows, { auto }) {
    const wanted = S.buildFiles(meta, rows).filter((f) =>
      (f.name.endsWith('.csv') && settings.csv) || (f.name.endsWith('.xlsx') && settings.xlsx) || (f.name.endsWith('.json') && settings.json));
    if (st.dir) {
      try {
        if (await S.FolderSaver.ensurePermission(st.dir, true)) {
          const path = await S.FolderSaver.save(st.dir, meta, wanted);
          return { mode: 'pasta', path, names: wanted.map((f) => f.name), at: new Date().toISOString() };
        }
      } catch (e) { console.warn('Falha ao salvar na pasta', e); toast('Não consegui gravar na pasta escolhida — baixando os arquivos.', true); }
    }
    if (!auto || settings.autoDl) {
      for (const f of wanted) { S.downloadBlob(f.blob, f.name); await new Promise((r) => setTimeout(r, 400)); }
      return { mode: 'downloads', names: wanted.map((f) => f.name), at: new Date().toISOString() };
    }
    return { mode: 'nenhum', names: [], at: new Date().toISOString() };
  }

  async function finishRecording() {
    const s = st.sess;
    if (!s || (s.state !== 'recording' && s.state !== 'paused')) return;
    if (!confirm('Finalizar a coleta e salvar os arquivos?')) return;
    addEvent('fim', 'Fim da coleta');
    s.state = 'finishing';
    s.ended = nowPair();
    renderAll();
    await flush();
    let meta = buildMeta(s, 'finished');
    try { s.files = await exportFiles(meta, s.rows, { auto: true }); }
    catch (e) { toast('Erro ao gerar arquivos: ' + e.message, true); s.files = { mode: 'erro', error: e.message }; }
    s.sync = { status: Cloud.ready() ? 'pending' : 'local_only', attempts: 0 };
    meta = buildMeta(s, 'finished');
    await DB.putSession(meta);
    releaseWakeLock();
    const rows = s.rows;
    st.sess = null;
    renderAll();
    showResult(meta, rows);
    if (Cloud.ready()) {
      await syncOne(meta, rows);
      showResult(await DB.getSession(meta.session.session_id), rows);
    }
  }

  function showResult(meta, rows) {
    const s = meta.session, sync = meta.sync || {}, files = meta.files || {};
    const where = files.mode === 'pasta' ? `Salvos na pasta <b>${esc(files.path)}</b>`
      : files.mode === 'downloads' ? 'Baixados para a pasta <b>Downloads</b>'
        : files.mode === 'erro' ? 'Erro ao gerar: ' + esc(files.error) : 'Não baixados automaticamente (use os botões abaixo)';
    $('resultBody').innerHTML = `
      <dl>
        <dt>Indivíduo</dt><dd>${esc(meta.subject.display_name)} (${esc(meta.subject.subject_id)})</dd>
        <dt>Sessão</dt><dd><code>${esc(s.session_id)}</code></dd>
        <dt>Duração</dt><dd>${fmtTime(s.duration_s)} (${s.duration_s} s)</dd>
        <dt>Amostras</dt><dd>${(s.n_samples || 0).toLocaleString('pt-BR')} @ ${s.fs_measured ?? '—'} Hz${s.invalid_lines ? ` · ${s.invalid_lines} linhas descartadas` : ''}</dd>
        <dt>ESP32 (média)</dt><dd>${s.mean_bpm_esp ?? '—'} BPM · SpO2 ${s.mean_spo2_esp ?? '—'} %</dd>
        <dt>Navegador (média)</dt><dd>${s.mean_bpm_web ?? '—'} BPM · SpO2 ${s.mean_spo2_web ?? '—'} %</dd>
        <dt>Arquivos</dt><dd>${where}</dd>
        <dt>Navegador</dt><dd>Cópia guardada neste navegador (aba Sessões)</dd>
        <dt>Nuvem</dt><dd><span class="badge ${esc(sync.status)}">${esc(SYNC[sync.status] || sync.status)}</span> ${sync.last_error ? esc(sync.last_error) + ' — será reenviada automaticamente.' : (sync.status === 'local_only' ? 'Nuvem não configurada / sem login.' : '')}</dd>
      </dl>
      <div class="downloads">
        <button class="btn primary" data-dl="xlsx">⬇ Excel (.xlsx)</button>
        <button class="btn" data-dl="csv">⬇ CSV</button>
        <button class="btn" data-dl="json">⬇ Metadados (.json)</button>
      </div>`;
    $('resultBody').querySelectorAll('[data-dl]').forEach((b) => b.addEventListener('click', () => downloadOne(meta, rows, b.dataset.dl)));
    if (!$('dlgResult').open) $('dlgResult').showModal();
  }

  function downloadOne(meta, rows, ext) {
    const f = S.buildFiles(meta, rows).find((x) => x.name.endsWith('.' + ext));
    S.downloadBlob(f.blob, f.name);
  }

  // ------------------------------------------------------------ nuvem
  let syncing = false;
  async function syncOne(meta, rows) {
    if (!Cloud.ready()) return meta.sync;
    const sid = meta.session.session_id;
    rows = rows || await DB.getRows(sid);
    meta.sync = Object.assign({ attempts: 0 }, meta.sync, { status: 'uploading' });
    renderPills();
    try {
      await Cloud.pushSession(meta, rows, (done, total) => { $('pillCloud').textContent = `Nuvem: enviando ${Math.round((done / total) * 100)}%`; });
      meta.sync = { status: 'synced', attempts: (meta.sync.attempts || 0) + 1, synced_at: new Date().toISOString(), last_error: null };
      toast(`Sessão ${meta.subject.subject_id} enviada para a nuvem.`);
    } catch (e) {
      meta.sync = { status: 'pending', attempts: (meta.sync.attempts || 0) + 1, last_error: e.message, last_attempt: new Date().toISOString() };
    }
    await DB.putSession(meta);
    renderPills();
    return meta.sync;
  }

  async function syncPending(includeLocalOnly) {
    if (!Cloud.ready() || syncing) return;
    syncing = true;
    try {
      const list = (await DB.listSessions()).filter((m) => m.status === 'finished' && m.sync &&
        (m.sync.status === 'pending' || m.sync.status === 'uploading' || (includeLocalOnly && m.sync.status === 'local_only')));
      for (const m of list) {
        const r = await syncOne(m);
        if (r.status !== 'synced' && Cloud.online === false) break;
      }
      if (!list.length) { try { await Cloud.ping(); } catch (_) { /* status já atualizado */ } }
    } finally { syncing = false; renderPills(); if ($('viewHistorico').classList.contains('active')) renderHistory(); }
  }

  // ------------------------------------------------------------ recuperação de coletas interrompidas
  async function checkRecovery() {
    const list = (await DB.listSessions()).filter((m) => m.status === 'recording');
    const area = $('bannerArea');
    area.querySelectorAll('.recov').forEach((n) => n.remove());
    for (const m of list) {
      if (st.sess && st.sess.id === m.session.session_id) continue;
      const div = document.createElement('div');
      div.className = 'banner warn recov';
      div.innerHTML = `<span class="grow">⚠ Coleta interrompida encontrada: <b>${esc(m.subject.subject_id)}</b>, iniciada em ${esc((m.session.started_at_local || '').replace('T', ' ').slice(0, 19))} (${(m.session.n_samples || 0).toLocaleString('pt-BR')} amostras salvas).</span>
        <button class="btn small primary">Recuperar e salvar arquivos</button><button class="btn small ghost">Descartar</button>`;
      const [bRec, bDel] = div.querySelectorAll('button');
      bRec.onclick = async () => {
        const rows = await DB.getRows(m.session.session_id);
        const lastRow = rows[rows.length - 1];
        m.status = 'finished';
        m.session.n_samples = rows.length;
        if (lastRow) { m.session.ended_at_utc = lastRow[S.C.timestamp_utc]; m.session.ended_at_local = lastRow[S.C.timestamp_local]; m.session.duration_s = r1(lastRow[S.C.t_ms] / 1000, 2); }
        const t = nowPair();
        m.events.push({ timestamp_utc: t.utc, timestamp_local: t.local, t_ms: lastRow ? lastRow[S.C.t_ms] : 0, sample_idx: rows.length, type: 'recuperada', label: 'Coleta interrompida recuperada' });
        m.files = await exportFiles(m, rows, { auto: false });
        m.sync = { status: Cloud.ready() ? 'pending' : 'local_only', attempts: 0 };
        await DB.putSession(m);
        div.remove();
        toast('Coleta recuperada e salva.');
        syncPending(false);
      };
      bDel.onclick = async () => {
        if (!confirm('Descartar definitivamente os dados desta coleta interrompida?')) return;
        await DB.deleteSession(m.session.session_id); div.remove();
      };
      area.appendChild(div);
    }
  }

  // ------------------------------------------------------------ wake lock (impede a tela do celular de apagar)
  async function requestWakeLock() {
    try { if ('wakeLock' in navigator) st.wakeLock = await navigator.wakeLock.request('screen'); } catch (_) { /* ignora */ }
  }
  function releaseWakeLock() { try { if (st.wakeLock) st.wakeLock.release(); } catch (_) { /* ignora */ } st.wakeLock = null; }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && st.sess && (st.sess.state === 'recording' || st.sess.state === 'paused')) requestWakeLock();
  });
  window.addEventListener('beforeunload', (e) => {
    if (st.sess && st.sess.state !== 'ready') { e.preventDefault(); e.returnValue = ''; }
  });

  // ------------------------------------------------------------ renderização
  function renderPills() {
    const set = (el, cls, txt) => { el.className = 'pill ' + cls; el.textContent = txt; };
    const stale = st.connected && performance.now() - st.lastSampleAt > 3000;
    if (!st.connected) set($('pillSrc'), 'off', 'ESP32: desconectado');
    else if (st.srcKind === 'sim') set($('pillSrc'), 'warn', 'SIMULADOR');
    else set($('pillSrc'), stale ? 'warn' : 'on', stale ? 'ESP32: conectado, sem dados' : 'ESP32: recebendo');
    set($('pillHz'), st.connected && rate.hz ? 'on' : 'neutral', st.connected && rate.hz ? `${rate.hz.toFixed(1)} Hz` : '— Hz');
    set($('pillSave'), 'neutral', st.dir ? `Arquivos: pasta ${st.dir.name}` : 'Arquivos: Downloads');
    if (!Cloud.configured()) set($('pillCloud'), 'neutral', 'Nuvem: desativada');
    else if (!Cloud.loggedIn()) set($('pillCloud'), 'warn', 'Nuvem: faça login');
    else set($('pillCloud'), Cloud.online === false ? 'off' : 'on', Cloud.online === false ? 'Nuvem: offline' : `Nuvem: ${Cloud.user() || 'conectado'}`);
    $('btnConnect').textContent = st.srcKind === 'serial' ? '⏏ Desconectar ESP32' : '🔌 Conectar ESP32 (USB)';
    $('btnConnect').classList.toggle('primary', !st.connected);
    $('btnConnect').disabled = st.srcKind === 'sim';
    $('btnSim').textContent = st.srcKind === 'sim' ? 'Parar simulador' : 'Iniciar simulador';
    $('connInfo').textContent = st.connected ? `${st.portInfo}${st.format ? ' · formato: ' + st.format : ''}${stamper.source ? ' · tempo: ' + (stamper.source === 'esp_millis' ? 'millis() do ESP32' : 'estimado no PC') : ''}` : '';
    $('noSignal').classList.toggle('hidden', st.connected && buf.x.length > 0);
    if (st.connected) $('btnReconnect').hidden = true;
  }

  function renderSession() {
    const s = st.sess, sub = st.subject;
    $('sbSubject').textContent = sub ? sub.display_name + (sub.display_name !== sub.subject_id ? ` (${sub.subject_id})` : '') : '—';
    $('sbDetails').textContent = sub ? `${sub.age} anos · ${sub.sex} · Fitzpatrick ${sub.fitzpatrick} · ${sub.activity_level} ${sub.activity_freq_week}x/sem` : '';
    $('sbSession').textContent = s ? s.id : '—';
    const state = s ? s.state : null;
    $('sbState').textContent = state ? STATE[state] : 'sem sessão';
    $('sbState').className = 'state ' + (state || '');
    const active = state === 'recording' || state === 'paused';
    $('btnStart').disabled = !(state === 'ready' && st.connected);
    $('btnStart').title = st.connected ? '' : 'Conecte o ESP32 ou o simulador';
    $('btnPause').disabled = !active;
    $('btnPause').textContent = state === 'paused' ? '▶ Retomar' : '❚❚ Pausar';
    $('btnPause').classList.toggle('active-pause', state === 'paused');
    $('btnMarker').disabled = !active;
    $('btnFinish').disabled = !active;
    $('btnCancel').disabled = active || state === 'finishing';
    $('mTime').textContent = fmtTime(s && s.started ? s.lastTrel / 1000 : 0);
    $('mSamples').textContent = s ? s.rows.length.toLocaleString('pt-BR') : '0';
    const evs = s ? s.events : [];
    $('eventList').innerHTML = evs.length ? evs.slice().reverse().map((e) =>
      `<li><b>${esc(e.timestamp_local.slice(11, 23))}</b> t=${((e.t_ms || 0) / 1000).toFixed(2)} s · amostra ${e.sample_idx} · <strong>${esc(e.type)}</strong> ${esc(e.label)}</li>`).join('')
      : '<li class="muted">Nenhum evento ainda.</li>';
  }

  function renderMetrics() {
    const m = analyzer.metrics, on = st.connected;
    $('mSpo2').textContent = on && latest.spo2Esp ? latest.spo2Esp.toFixed(1) : '—';
    $('mBpm').textContent = on && latest.bpmEsp ? Math.round(latest.bpmEsp) : '—';
    $('mSpo2Web').textContent = 'navegador: ' + (m.spo2 !== null ? m.spo2.toFixed(1) + ' %' : '—');
    $('mBpmWeb').textContent = 'navegador: ' + (m.bpm !== null ? Math.round(m.bpm) + ' BPM' : '—');
    $('mPi').textContent = m.pi !== null && m.pi !== undefined ? m.pi.toFixed(2) : '—';
    $('mHz').textContent = on && rate.hz ? rate.hz.toFixed(1) : '—';
    $('mQuality').textContent = on ? (QUALITY[m.quality] || m.quality) : '—';
    $('mQuality').className = 'q ' + (on ? m.quality : '');
    $('mSat').textContent = on ? `${Math.round((m.saturation || 0) * 100)}% / ${st.invalid}` : '—';
    const con = $('espConsole');
    const atBottom = con.scrollTop + con.clientHeight >= con.scrollHeight - 20;
    con.textContent = st.consoleLines.join('\n') + (st.rawLines.length ? '\n── últimas linhas ──\n' + st.rawLines.join('\n') : '');
    if (atBottom) con.scrollTop = con.scrollHeight;
  }

  function renderAll() { renderPills(); renderSession(); renderMetrics(); }

  // laço de 1 s: taxa, métricas, gravação periódica
  let tick = 0;
  setInterval(() => {
    tick++;
    const hz = rate.compute();
    if (st.connected && hz > 5) {
      stamper.setRate(hz);
      if (Math.abs(analyzer.fs - hz) / hz > 0.1) analyzer.setFs(Math.round(hz));
    }
    if (st.connected) analyzer.compute(); else analyzer.metrics = DSP.PpgAnalyzer.emptyMetrics();
    if (!st.connected) rate.hz = 0;
    renderAll();
    if (tick % 5 === 0 && st.sess && st.sess.started && st.sess.state !== 'finishing') flush();
  }, 1000);
  setInterval(() => syncPending(false), 60000);
  window.addEventListener('online', () => syncPending(false));

  // ------------------------------------------------------------ cadastro
  const form = $('formSubject');
  const ENUMS = {
    sex: ['masculino', 'feminino', 'intersexo', 'nao_informado'], fitzpatrick: ['I', 'II', 'III', 'IV', 'V', 'VI'],
    activity_level: ['sedentario', 'leve', 'moderada', 'intensa'], smoking: ['nunca', 'ex', 'atual', 'nao_informado'],
    peripheral_temp: ['fria', 'normal', 'quente', 'nao_avaliada']
  };

  async function loadSubjects() {
    const list = await DB.listSubjects();
    const sel = $('selExisting');
    sel.innerHTML = '<option value="">— novo indivíduo —</option>' +
      list.map((s) => `<option value="${esc(s.subject_id)}">${esc(s.subject_id)}${s.display_name !== s.subject_id ? ' — ' + esc(s.display_name) : ''}</option>`).join('');
    sel._list = list;
  }
  $('selExisting').addEventListener('change', (e) => {
    const s = (e.target._list || []).find((x) => x.subject_id === e.target.value);
    if (!s) { form.reset(); form.elements.display_name.disabled = false; return; }
    for (const el of form.elements) {
      if (!el.name || !(el.name in s)) continue;
      if (el.type === 'checkbox') el.checked = !!s[el.name];
      else el.value = s[el.name] === null ? '' : s[el.name];
    }
    form.elements.display_name.disabled = !!s.anonymous;
  });
  $('fAnon').addEventListener('change', (e) => {
    form.elements.display_name.disabled = e.target.checked;
    if (e.target.checked) form.elements.display_name.value = '';
  });

  function validateSubject(f) {
    const errors = [];
    const sub = {
      subject_id: f.subject_id.value.trim().toUpperCase(),
      display_name: f.anonymous.checked ? '' : f.display_name.value.trim().slice(0, 120),
      anonymous: f.anonymous.checked,
      age: f.age.value === '' ? null : Number(f.age.value),
      sex: f.sex.value, fitzpatrick: f.fitzpatrick.value, skin_color: f.skin_color.value || null,
      activity_level: f.activity_level.value,
      activity_freq_week: f.activity_freq_week.value === '' ? null : Number(f.activity_freq_week.value),
      nail_polish: f.nail_polish.checked, peripheral_temp: f.peripheral_temp.value, smoking: f.smoking.value,
      respiratory_conditions: f.respiratory_conditions.value.trim(), other_conditions: f.other_conditions.value.trim(),
      clinical_notes: f.clinical_notes.value.trim().slice(0, 2000)
    };
    if (!sub.subject_id) {
      const d = new Date();
      sub.subject_id = `VOL-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${Math.random().toString(16).slice(2, 6).toUpperCase()}`;
    }
    if (!/^[A-Za-z0-9_-]{1,60}$/.test(sub.subject_id)) errors.push('ID do indivíduo: use apenas letras, números, "-" ou "_" (sem espaços).');
    if (!sub.display_name) sub.display_name = sub.subject_id;
    if (sub.age === null || !Number.isInteger(sub.age) || sub.age < 0 || sub.age > 130) errors.push('Idade inválida (0–130).');
    if (!ENUMS.sex.includes(sub.sex)) errors.push('Selecione o sexo biológico.');
    if (!ENUMS.fitzpatrick.includes(sub.fitzpatrick)) errors.push('Selecione o fototipo (Fitzpatrick I–VI).');
    if (!ENUMS.activity_level.includes(sub.activity_level)) errors.push('Selecione o nível de atividade física.');
    if (sub.activity_freq_week === null || !Number.isInteger(sub.activity_freq_week) || sub.activity_freq_week < 0 || sub.activity_freq_week > 7) errors.push('Frequência semanal: 0 a 7 dias.');
    if (!ENUMS.peripheral_temp.includes(sub.peripheral_temp)) errors.push('Selecione a temperatura periférica.');
    if (!ENUMS.smoking.includes(sub.smoking)) errors.push('Selecione a condição de tabagismo.');
    return { sub, errors };
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    $('formErrors').innerHTML = '';
    if (st.sess && st.sess.state !== 'ready') { $('formErrors').textContent = 'Há uma coleta em andamento. Finalize-a antes de iniciar outra.'; return; }
    let firstBad = null;
    for (const el of form.elements) {
      if (!el.name) continue;
      const bad = el.required && !String(el.value).trim();
      el.classList.toggle('invalid', bad);
      if (bad && !firstBad) firstBad = el;
    }
    if (firstBad) { $('formErrors').textContent = 'Preencha os campos obrigatórios destacados.'; firstBad.focus(); return; }
    const f = form.elements;
    const { sub, errors } = validateSubject(f);
    if (errors.length) { $('formErrors').innerHTML = '<ul>' + errors.map((x) => `<li>${esc(x)}</li>`).join('') + '</ul>'; return; }
    const existing = await DB.getSubject(sub.subject_id);
    const t = nowPair();
    sub.created_at_utc = existing ? existing.created_at_utc : t.utc;
    sub.created_at_local = existing ? existing.created_at_local : t.local;
    sub.updated_at_utc = t.utc;
    await DB.putSubject(sub);
    openSession(sub, { finger_site: f.finger_site.value, operator: f.operator.value.trim(), session_notes: f.session_notes.value.trim() });
    toast(`Cadastro ${existing ? 'atualizado' : 'salvo'}: ${sub.subject_id}. Coleta liberada.`);
    loadSubjects();
  });

  function openSession(subject, fields) {
    st.subject = subject; st.sessionFields = fields;
    newSession(subject, fields);
    $('tabColeta').disabled = false; $('tabColeta').title = '';
    showView('viewColeta');
    renderAll();
  }

  // ------------------------------------------------------------ botões da coleta
  $('btnConnect').addEventListener('click', () => connectSerial());
  $('btnReconnect').addEventListener('click', () => connectSerial($('btnReconnect')._port));
  $('btnSim').addEventListener('click', toggleSimulator);
  $('simFinger').addEventListener('change', (e) => { if (st.srcKind === 'sim') st.src.setFinger(e.target.checked); });
  $('selBaud').value = String(settings.baud);
  $('btnStart').addEventListener('click', startRecording);
  $('btnPause').addEventListener('click', togglePause);
  $('btnMarker').addEventListener('click', markEvent);
  $('markerLabel').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !$('btnMarker').disabled) markEvent(); });
  $('btnFinish').addEventListener('click', finishRecording);
  $('btnCancel').addEventListener('click', () => {
    if (st.sess && st.sess.state !== 'ready') return;
    st.sess = null; $('tabColeta').disabled = true;
    showView('viewCadastro'); renderAll();
  });
  $('btnAgain').addEventListener('click', () => { $('dlgResult').close(); openSession(st.subject, st.sessionFields); toast('Nova sessão pronta para o mesmo indivíduo.'); });
  $('btnNewSubject').addEventListener('click', () => {
    $('dlgResult').close();
    form.reset(); $('selExisting').value = ''; form.elements.display_name.disabled = false;
    $('tabColeta').disabled = true; showView('viewCadastro');
  });

  $('modeRaw').addEventListener('click', () => { st.mode = 'raw'; $('modeRaw').classList.add('active'); $('modeFilt').classList.remove('active'); $('chkInvert').disabled = true; updatePlotLabel(); });
  $('modeFilt').addEventListener('click', () => { st.mode = 'filt'; $('modeFilt').classList.add('active'); $('modeRaw').classList.remove('active'); $('chkInvert').disabled = false; updatePlotLabel(); });
  $('winSel').addEventListener('change', (e) => { st.winSec = Number(e.target.value); });
  $('chkInvert').addEventListener('change', (e) => { st.invert = e.target.checked; updatePlotLabel(); });

  // ------------------------------------------------------------ histórico
  async function renderHistory() {
    const list = (await DB.listSessions()).filter((m) => m.status === 'finished');
    $('histBody').innerHTML = list.length ? list.map((m) => {
      const s = m.session, sync = (m.sync && m.sync.status) || 'local_only';
      return `<tr data-id="${esc(s.session_id)}">
        <td>${esc((s.started_at_local || '').replace('T', ' ').slice(0, 19))}</td>
        <td>${esc(m.subject.subject_id)}${m.subject.display_name && m.subject.display_name !== m.subject.subject_id ? ' — ' + esc(m.subject.display_name) : ''}${s.source === 'simulador' ? ' <span class="badge local_only">sim</span>' : ''}</td>
        <td>${fmtTime(s.duration_s)}</td>
        <td>${(s.n_samples || 0).toLocaleString('pt-BR')}</td>
        <td>${s.mean_bpm_esp ?? '—'} / ${s.mean_spo2_esp ?? '—'}</td>
        <td><span class="badge ${esc(sync)}" title="${esc((m.sync && m.sync.last_error) || '')}">${esc(SYNC[sync] || sync)}</span></td>
        <td><span class="act">
          <button class="btn" data-a="xlsx">XLSX</button><button class="btn" data-a="csv">CSV</button><button class="btn" data-a="json">JSON</button>
          ${sync !== 'synced' ? '<button class="btn" data-a="sync">Enviar</button>' : ''}
          <button class="btn ghost" data-a="del" title="Apagar do navegador">🗑</button></span></td></tr>`;
    }).join('') : '<tr><td colspan="7" class="muted">Nenhuma sessão salva neste navegador.</td></tr>';
    $('histBody').querySelectorAll('button[data-a]').forEach((b) => b.addEventListener('click', async () => {
      const id = b.closest('tr').dataset.id;
      const meta = await DB.getSession(id);
      const a = b.dataset.a;
      if (a === 'del') {
        const warn = meta.sync && meta.sync.status === 'synced' ? '' : '\n\nATENÇÃO: esta sessão NÃO está na nuvem. Garanta que você tem os arquivos baixados.';
        if (!confirm(`Apagar a sessão ${meta.subject.subject_id} deste navegador?${warn}`)) return;
        await DB.deleteSession(id); renderHistory(); return;
      }
      if (a === 'sync') {
        if (!Cloud.ready()) { toast('Configure a nuvem e faça login (aba Configurações).', true); return; }
        b.disabled = true; await syncOne(meta); renderHistory(); return;
      }
      downloadOne(meta, await DB.getRows(id), a);
    }));
  }
  $('btnRefresh').addEventListener('click', renderHistory);
  $('btnSyncAll').addEventListener('click', async () => {
    if (!Cloud.ready()) { toast('Configure a nuvem e faça login (aba Configurações).', true); return; }
    await syncPending(true); toast('Envio concluído.');
  });

  $('btnCloudList').addEventListener('click', async () => {
    if (!Cloud.ready()) { toast('Faça login na nuvem (aba Configurações).', true); return; }
    $('cloudListInfo').textContent = 'Carregando…';
    try {
      const list = await Cloud.listSessions();
      $('cloudListInfo').textContent = `${list.length} sessão(ões) na nuvem.`;
      $('cloudBody').innerHTML = list.map((s) => `<tr data-id="${esc(s.session_id)}">
        <td>${esc((s.started_at_local || '').replace('T', ' ').slice(0, 19))}</td><td>${esc(s.subject_id)}</td>
        <td>${fmtTime(s.duration_s)}</td><td>${(s.n_samples || 0).toLocaleString('pt-BR')}</td>
        <td>${s.mean_bpm_esp ?? '—'} / ${s.mean_spo2_esp ?? '—'}</td><td>${esc(s.source || '')}${s.sync_status !== 'synced' ? ' <span class="badge pending">incompleta</span>' : ''}</td>
        <td><span class="act"><button class="btn" data-a="xlsx">XLSX</button><button class="btn" data-a="csv">CSV</button><button class="btn" data-a="json">JSON</button></span></td></tr>`).join('');
      $('cloudBody').querySelectorAll('button[data-a]').forEach((b) => b.addEventListener('click', async () => {
        const id = b.closest('tr').dataset.id;
        b.disabled = true; const old = b.textContent;
        try {
          const { meta, rows } = await Cloud.fetchSession(id, (d, t) => { b.textContent = Math.round((d / Math.max(1, t)) * 100) + '%'; });
          downloadOne(meta, rows, b.dataset.a);
        } catch (e) { toast('Erro ao baixar: ' + e.message, true); }
        b.disabled = false; b.textContent = old;
      }));
    } catch (e) { $('cloudListInfo').textContent = 'Erro: ' + e.message; }
  });

  // ------------------------------------------------------------ configurações
  function renderConfig() {
    $('cfgUrl').value = settings.url; $('cfgKey').value = settings.key;
    $('loginBox').hidden = Cloud.loggedIn(); $('logoutBox').hidden = !Cloud.loggedIn();
    $('loginUser').textContent = Cloud.user() || '';
    $('optAutoDl').checked = settings.autoDl; $('optCsv').checked = settings.csv; $('optXlsx').checked = settings.xlsx; $('optJson').checked = settings.json;
    $('cfgFinger').value = settings.finger; $('cfgA').value = settings.A; $('cfgB').value = settings.B; $('cfgC').value = settings.C;
    $('dirInfo').innerHTML = st.dir ? `Arquivos salvos automaticamente em <b>${esc(st.dir.name)}</b>.` : 'Nenhuma pasta escolhida: os arquivos vão para <b>Downloads</b>.';
    $('btnChooseDir').disabled = !S.FolderSaver.supported();
    if (!S.FolderSaver.supported()) $('dirInfo').innerHTML = 'Este navegador não permite escolher pasta: os arquivos vão para <b>Downloads</b>.';
    const ok = (b) => (b ? '✅' : '❌');
    $('compatList').innerHTML = [
      `${ok(ACQ.SerialSource.supported())} Porta serial (Web Serial) ${ACQ.SerialSource.supported() ? '' : '— ' + esc(serialUnsupportedMsg())}`,
      `${ok(S.FolderSaver.supported())} Salvar direto numa pasta escolhida`,
      `${ok('indexedDB' in window)} Armazenamento interno (IndexedDB)`,
      `${ok('wakeLock' in navigator)} Manter a tela ligada durante a coleta`,
      `${ok(window.isSecureContext)} Contexto seguro (HTTPS)`
    ].map((x) => `<li>${x}</li>`).join('');
  }
  ['optAutoDl', 'optCsv', 'optXlsx', 'optJson'].forEach((id) => $(id).addEventListener('change', () => {
    settings.autoDl = $('optAutoDl').checked; settings.csv = $('optCsv').checked; settings.xlsx = $('optXlsx').checked; settings.json = $('optJson').checked;
    saveSettings();
  }));
  $('btnChooseDir').addEventListener('click', async () => {
    try { st.dir = await S.FolderSaver.choose(); renderConfig(); renderPills(); toast('Pasta escolhida: ' + st.dir.name); }
    catch (e) { if (e.name !== 'AbortError') toast('Não foi possível usar a pasta: ' + e.message, true); }
  });
  $('btnForgetDir').addEventListener('click', async () => { await S.FolderSaver.forget(); st.dir = null; renderConfig(); renderPills(); });
  $('btnSaveCloud').addEventListener('click', () => {
    settings.url = $('cfgUrl').value.trim(); settings.key = $('cfgKey').value.trim(); saveSettings();
    Cloud.configure(settings.url, settings.key); renderPills(); toast('Configuração da nuvem salva.');
  });
  $('btnLogin').addEventListener('click', async () => {
    settings.url = $('cfgUrl').value.trim(); settings.key = $('cfgKey').value.trim(); saveSettings();
    Cloud.configure(settings.url, settings.key);
    try {
      await Cloud.login($('loginEmail').value.trim(), $('loginPass').value);
      $('loginPass').value = '';
      toast('Login realizado.'); renderConfig(); renderPills(); syncPending(false);
    } catch (e) { toast('Login falhou: ' + e.message, true); }
  });
  $('btnLogout').addEventListener('click', () => { Cloud.logout(); renderConfig(); renderPills(); });
  $('btnTestCloud').addEventListener('click', async () => {
    $('cloudPing').textContent = 'testando…';
    try { await Cloud.ping(); $('cloudPing').textContent = '✅ conexão e permissões OK.'; }
    catch (e) { $('cloudPing').textContent = '❌ ' + e.message; }
    renderPills();
  });
  $('btnSaveProc').addEventListener('click', () => {
    settings.finger = Number($('cfgFinger').value) || 40000;
    settings.A = Number($('cfgA').value); settings.B = Number($('cfgB').value); settings.C = Number($('cfgC').value);
    saveSettings();
    Object.assign(analyzer.opts, { fingerThreshold: settings.finger, spo2A: settings.A, spo2B: settings.B, spo2C: settings.C });
    toast('Parâmetros aplicados.');
  });

  // ------------------------------------------------------------ início
  async function init() {
    updatePlotLabel();
    if (!ACQ.SerialSource.supported()) {
      const b = document.createElement('div');
      b.className = 'banner info';
      b.innerHTML = `<span class="grow">ℹ ${esc(serialUnsupportedMsg())}</span>`;
      $('bannerArea').appendChild(b);
      $('btnConnect').disabled = true;
    } else {
      navigator.serial.addEventListener('connect', refreshKnownPorts);
      refreshKnownPorts();
    }
    try { st.dir = (await S.FolderSaver.get()) || null; } catch (_) { st.dir = null; }
    await loadSubjects();
    await checkRecovery();
    renderAll();
    if (Cloud.ready()) syncPending(false);
  }
  init().catch((e) => { console.error(e); toast('Erro ao iniciar: ' + e.message, true); });

  // expõe para depuração/testes
  window.__ppg = { st, analyzer, rate, stamper, settings };
})();
