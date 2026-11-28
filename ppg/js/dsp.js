/*
 * dsp.js — Processamento de sinal PPG compartilhado entre BACK-END (Node) e FRONT-END (navegador).
 *
 * Carregado no navegador (window.PPGDSP) e também no Node (module.exports) para os testes.
 * O sinal "filtrado" mostrado no dashboard é exatamente o mesmo usado nas estimativas do navegador.
 * As estimativas do navegador (BPM/SpO2 "web") são independentes das calculadas no firmware do ESP32
 * e servem como comparação/validação; ambas são gravadas.
 *
 * CADEIA DE FILTRAGEM (sinal "filtrado/condicionado"):
 *   1) Passa-altas Butterworth 2ª ordem, fc = 0,5 Hz  -> remove a componente DC e a deriva lenta (respiração/movimento lento)
 *   2) Passa-baixas Butterworth 2ª ordem, fc = 5,0 Hz -> remove ruído de alta frequência / rede
 *   Resultado: passa-banda 0,5–5 Hz (≈ 30–300 BPM), componente AC pulsátil centrada em zero (unidade: counts do ADC).
 *
 * ESTIMATIVAS (janela deslizante de 8 s, recalculadas a cada 1 s):
 *   - BPM: detecção de picos no IR filtrado invertido (sístole = pico), mediana dos intervalos entre picos.
 *   - SpO2: razão das razões R = (AC_red/DC_red)/(AC_ir/DC_ir) com AC = desvio-padrão do sinal filtrado
 *           e DC = média do sinal bruto; SpO2 = A + B·R + C·R² (padrão: 110 − 25·R, curva empírica genérica).
 *     ATENÇÃO: a curva NÃO é calibrada para este hardware — o valor é uma ESTIMATIVA para pesquisa,
 *     não um valor clínico. Para validação, compare com oxímetro de referência e ajuste A, B e C.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PPGDSP = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** Valor máximo do ADC de 18 bits do MAX30102. */
  const ADC_MAX = 262143;

  /** Descrição textual do filtro (é gravada nos metadados da sessão e mostrada na tela). */
  const FILTER_DESCRIPTION =
    'Passa-banda 0,5–5 Hz (Butterworth 2ª ordem passa-altas 0,5 Hz + passa-baixas 5 Hz em cascata, forma direta I); DC removido';

  /**
   * Filtro biquad (IIR de 2ª ordem) com coeficientes do "Audio EQ Cookbook" (R. Bristow-Johnson).
   * Q = 1/sqrt(2) => resposta Butterworth.
   */
  class Biquad {
    constructor(type, fc, fs, q = Math.SQRT1_2) {
      const w0 = (2 * Math.PI * fc) / fs;
      const cosw = Math.cos(w0);
      const alpha = Math.sin(w0) / (2 * q);
      let b0, b1, b2;
      if (type === 'lowpass') {
        b0 = (1 - cosw) / 2; b1 = 1 - cosw; b2 = (1 - cosw) / 2;
      } else if (type === 'highpass') {
        b0 = (1 + cosw) / 2; b1 = -(1 + cosw); b2 = (1 + cosw) / 2;
      } else {
        throw new Error('Tipo de filtro desconhecido: ' + type);
      }
      const a0 = 1 + alpha;
      this.type = type;
      this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0;
      this.a1 = (-2 * cosw) / a0; this.a2 = (1 - alpha) / a0;
      this.reset();
    }
    reset() {
      this.x1 = 0; this.x2 = 0; this.y1 = 0; this.y2 = 0;
      this.primed = false;
    }
    /** Processa uma amostra e devolve a saída filtrada. */
    process(x) {
      if (!this.primed) {
        // Pré-carrega o estado com a primeira amostra para evitar um transiente gigante
        // (o sinal bruto tem DC ~100.000 counts). Para o passa-altas, a saída em regime é 0;
        // para o passa-baixas, a saída em regime é o próprio valor.
        this.x1 = this.x2 = x;
        this.y1 = this.y2 = this.type === 'highpass' ? 0 : x;
        this.primed = true;
      }
      const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
      this.x2 = this.x1; this.x1 = x;
      this.y2 = this.y1; this.y1 = y;
      return y;
    }
  }

  /** Passa-banda PPG (0,5–5 Hz) para UM canal. */
  class PpgBandpass {
    constructor(fs, fLow = 0.5, fHigh = 5.0) {
      this.fs = fs;
      this.hp = new Biquad('highpass', fLow, fs);
      this.lp = new Biquad('lowpass', fHigh, fs);
    }
    process(x) { return this.lp.process(this.hp.process(x)); }
    reset() { this.hp.reset(); this.lp.reset(); }
  }

  /** Buffer circular de tamanho fixo com Float64Array. */
  class Ring {
    constructor(capacity) {
      this.buf = new Float64Array(capacity);
      this.capacity = capacity;
      this.start = 0;
      this.length = 0;
    }
    push(v) {
      const idx = (this.start + this.length) % this.capacity;
      this.buf[idx] = v;
      if (this.length < this.capacity) this.length++;
      else this.start = (this.start + 1) % this.capacity;
    }
    /** Copia os últimos n valores (ou todos) em ordem cronológica. */
    last(n = this.length) {
      n = Math.min(n, this.length);
      const out = new Float64Array(n);
      const offset = this.length - n;
      for (let i = 0; i < n; i++) out[i] = this.buf[(this.start + offset + i) % this.capacity];
      return out;
    }
    clear() { this.start = 0; this.length = 0; }
  }

  // ---------- Funções estatísticas utilitárias ----------
  function mean(a) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return a.length ? s / a.length : 0; }
  function std(a) {
    const m = mean(a); let s = 0;
    for (let i = 0; i < a.length; i++) s += (a[i] - m) * (a[i] - m);
    return a.length > 1 ? Math.sqrt(s / (a.length - 1)) : 0;
  }
  function median(a) {
    if (!a.length) return NaN;
    const s = Array.from(a).sort((x, y) => x - y);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  function percentile(a, p) {
    if (!a.length) return NaN;
    const s = Array.from(a).sort((x, y) => x - y);
    const idx = Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))));
    return s[idx];
  }

  /**
   * Detecta picos sistólicos num sinal AC (já invertido, sístole para cima).
   * @returns {number[]} índices dos picos
   */
  function detectPeaks(x, fs) {
    const minDist = Math.round(0.33 * fs);       // ≤ 180 BPM
    const half = Math.max(1, Math.round(0.2 * fs)); // vizinhança para máximo local
    const thr = 0.35 * percentile(x, 95);         // limiar adaptativo
    const peaks = [];
    for (let i = half; i < x.length - half; i++) {
      const v = x[i];
      if (v < thr || v <= 0) continue;
      let isMax = true;
      for (let k = i - half; k <= i + half; k++) {
        if (x[k] > v || (x[k] === v && k < i)) { isMax = false; break; }
      }
      if (!isMax) continue;
      if (peaks.length && i - peaks[peaks.length - 1] < minDist) {
        // mantém o maior dos dois picos muito próximos
        if (v > x[peaks[peaks.length - 1]]) peaks[peaks.length - 1] = i;
        continue;
      }
      peaks.push(i);
    }
    return peaks;
  }

  /**
   * Analisador em tempo real: recebe amostras brutas IR/RED e mantém estimativas de
   * BPM, SpO2, índice de perfusão e qualidade do sinal.
   */
  class PpgAnalyzer {
    constructor(fs = 100, opts = {}) {
      this.opts = Object.assign({
        windowSec: 8,            // janela de análise
        fingerThreshold: 40000,  // IR DC mínimo (mesmo limiar do firmware) para considerar "dedo presente"
        // Curva de calibração: SpO2 = A + B·R + C·R²  (padrão genérico: 110 − 25·R)
        spo2A: 110,
        spo2B: -25,
        spo2C: 0
      }, opts);
      this.setFs(fs);
    }
    setFs(fs) {
      this.fs = fs;
      const cap = Math.round(this.opts.windowSec * fs);
      this.irRaw = new Ring(cap); this.redRaw = new Ring(cap);
      this.irF = new Ring(cap); this.redF = new Ring(cap);
      this.fIr = new PpgBandpass(fs); this.fRed = new PpgBandpass(fs);
      this.count = 0;
      this.metrics = PpgAnalyzer.emptyMetrics();
    }
    static emptyMetrics() {
      return { bpm: null, spo2: null, pi: null, R: null, finger: false, saturation: 0, quality: 'sem_sinal', peaks: 0 };
    }
    reset() { this.setFs(this.fs); }

    /** Adiciona uma amostra bruta; devolve os valores filtrados {ir, red}. */
    push(ir, red) {
      const fi = this.fIr.process(ir);
      const fr = this.fRed.process(red);
      this.irRaw.push(ir); this.redRaw.push(red);
      this.irF.push(fi); this.redF.push(fr);
      this.count++;
      return { ir: fi, red: fr };
    }

    /** Recalcula as métricas sobre a janela atual (chame ~1x por segundo). */
    compute() {
      const fs = this.fs;
      const m = PpgAnalyzer.emptyMetrics();
      const n = this.irRaw.length;
      if (n < fs * 1) { this.metrics = m; return m; }

      const irR = this.irRaw.last(), redR = this.redRaw.last();
      // Saturação: fração das amostras do último segundo perto do fundo de escala do ADC
      const lastSec = Math.min(n, fs);
      let sat = 0;
      for (let i = n - lastSec; i < n; i++) if (irR[i] >= ADC_MAX - 500 || redR[i] >= ADC_MAX - 500) sat++;
      m.saturation = sat / lastSec;

      const dcIr = mean(irR), dcRed = mean(redR);
      // Dedo: média do último 0,5 s (resposta rápida ao retirar o dedo)
      const recent = irR.subarray(Math.max(0, n - Math.round(fs / 2)));
      m.finger = mean(recent) > this.opts.fingerThreshold && dcIr > this.opts.fingerThreshold * 0.8;

      if (!m.finger) { m.quality = 'sem_dedo'; this.metrics = m; return m; }
      if (m.saturation > 0.05) { m.quality = 'saturado'; this.metrics = m; return m; }

      // Aguarda 4 s após (re)início do filtro para o transiente se dissipar
      if (this.count < fs * 4) { m.quality = 'estabilizando'; this.metrics = m; return m; }

      const irF = this.irF.last(), redF = this.redF.last();
      const acIrPP = percentile(irF, 97) - percentile(irF, 3);
      m.pi = dcIr > 0 ? (acIrPP / dcIr) * 100 : null;  // índice de perfusão (%)

      // BPM — picos no IR filtrado invertido (absorção máxima = sístole)
      const inv = new Float64Array(irF.length);
      for (let i = 0; i < irF.length; i++) inv[i] = -irF[i];
      const peaks = detectPeaks(inv, fs);
      m.peaks = peaks.length;
      const intervals = [];
      for (let i = 1; i < peaks.length; i++) {
        const dt = (peaks[i] - peaks[i - 1]) / fs;
        if (dt >= 0.3 && dt <= 2.0) intervals.push(dt);
      }
      let cv = 0;
      if (intervals.length >= 3) {
        const med = median(intervals);
        m.bpm = Math.round((60 / med) * 10) / 10;
        cv = std(intervals) / mean(intervals);
      }

      // SpO2 — razão das razões
      const acIr = std(irF), acRed = std(redF);
      if (acIr > 0 && dcRed > 0) {
        const R = (acRed / dcRed) / (acIr / dcIr);
        m.R = Math.round(R * 1000) / 1000;
        const s = this.opts.spo2A + this.opts.spo2B * R + this.opts.spo2C * R * R;
        m.spo2 = Math.round(Math.max(70, Math.min(100, s)) * 10) / 10;
      }

      if (m.pi !== null && m.pi < 0.1) { m.quality = 'fraco'; m.bpm = null; m.spo2 = null; }
      else if (m.bpm === null || cv > 0.25) m.quality = 'ruidoso';
      else m.quality = 'bom';

      this.metrics = m;
      return m;
    }
  }

  return { ADC_MAX, FILTER_DESCRIPTION, Biquad, PpgBandpass, PpgAnalyzer, Ring, detectPeaks, mean, std, median, percentile };
});
