/*
 * acquisition.js — Aquisição de dados: porta serial (Web Serial API), simulador e interpretação das linhas.
 *
 * FORMATO ACEITO (detectado automaticamente, linha a linha, separador vírgula; também aceita ";" ou TAB):
 *   ir,red,spo2,bpm              <- formato do seu firmware atual (Serial.print(irValue) ... println(beatAvg))
 *   millis,ir,red,spo2,bpm       <- formato recomendado (com relógio do ESP32 => timestamps exatos)
 *   ir,red                       <- só os canais brutos
 * Linhas com texto (ex.: "MAX30102 nao encontrado.") são mostradas no "Console do ESP32" e não viram amostra.
 * spo2 = 0 e bpm = 0 são tratados como "sem leitura" (o seu firmware manda 0 sem dedo / em aquecimento).
 *
 * TEMPO DAS AMOSTRAS
 *   - Se a linha trouxer millis(): usa o relógio do ESP32 (exato).
 *   - Senão: a USB entrega as linhas em rajadas, então o instante de chegada tem "jitter". O Timestamper
 *     estima a taxa real e gera tempos uniformes que acompanham lentamente o relógio do PC (tipo PLL).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PPGAcq = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const ADC_MAX = 262143;
  const NUM = /^-?\d+(?:\.\d+)?$/;
  const FORMATS = { 2: 'ir,red', 4: 'ir,red,spo2,bpm', 5: 'millis,ir,red,spo2,bpm' };

  /** Interpreta UMA linha. Retorna {kind:'sample'|'message'|'invalid', ...}. */
  function parseLine(raw) {
    const line = raw.trim();
    if (!line) return { kind: 'empty' };
    const f = line.split(/[,;\t]/).map((x) => x.trim());
    if (!f.every((x) => NUM.test(x))) {
      // Texto do firmware (mensagens de erro, boot etc.)
      // Só considera "mensagem" se tiver uma palavra (3+ letras); fragmentos tipo "12a,77" são ruído
      return /[A-Za-zÀ-ÿ]{3,}/.test(line) ? { kind: 'message', text: line.slice(0, 200) } : { kind: 'invalid', text: line };
    }
    const v = f.map(Number);
    let espMs = null, ir, red, spo2 = null, bpm = null;
    if (v.length === 4) [ir, red, spo2, bpm] = v;
    else if (v.length === 5) [espMs, ir, red, spo2, bpm] = v;
    else if (v.length === 2) [ir, red] = v;
    else return { kind: 'invalid', text: line };
    // Validação (linhas corrompidas por ruído na serial são descartadas)
    if (!Number.isInteger(ir) || !Number.isInteger(red) || ir < 0 || red < 0 || ir > ADC_MAX || red > ADC_MAX) return { kind: 'invalid', text: line };
    if (spo2 !== null && (spo2 < 0 || spo2 > 100)) return { kind: 'invalid', text: line };
    if (bpm !== null && (bpm < 0 || bpm > 300)) return { kind: 'invalid', text: line };
    if (espMs !== null && (espMs < 0 || !Number.isFinite(espMs))) return { kind: 'invalid', text: line };
    return {
      kind: 'sample', raw: line, fmt: FORMATS[v.length], espMs, ir, red,
      spo2Esp: spo2 ? spo2 : null,   // 0 => sem leitura
      bpmEsp: bpm ? bpm : null
    };
  }

  /** Junta pedaços de texto vindos da serial e entrega linhas completas. */
  class LineParser {
    constructor(onLine) {
      this.onLine = onLine;
      this.buf = '';
      this.skipFirst = true;   // a 1ª linha após abrir a porta costuma vir cortada pela metade
    }
    reset() { this.buf = ''; this.skipFirst = true; }
    feed(text, arrivalMs) {
      this.buf += text;
      if (this.buf.length > 20000 && this.buf.indexOf('\n') < 0) this.buf = ''; // lixo sem quebra de linha
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        if (this.skipFirst) { this.skipFirst = false; continue; }
        this.onLine(parseLine(line), arrivalMs);
      }
    }
  }

  /**
   * Gera o tempo de cada amostra (ms, monotônico, desde a conexão).
   */
  class Timestamper {
    constructor() { this.reset(); }
    reset() {
      this.t = null;          // último tempo gerado
      this.periodMs = 20;     // período estimado (atualizado pela taxa medida)
      this.lastEsp = null;
      this.espOffset = 0;
      this.arrival0 = null;
      this.source = null;     // 'esp_millis' | 'pc_estimado'
      this.espResets = 0;
    }
    setRate(hz) { if (hz > 1 && hz < 2000) this.periodMs = 1000 / hz; }
    stamp(arrivalMs, espMs) {
      if (espMs !== null && espMs !== undefined) {
        this.source = 'esp_millis';
        if (this.lastEsp !== null && espMs < this.lastEsp) {
          // ESP32 reiniciou (millis voltou): mantém o tempo contínuo
          this.espOffset = this.t + this.periodMs - espMs;
          this.espResets++;
        }
        if (this.lastEsp === null) this.espOffset = -espMs;
        this.lastEsp = espMs;
        this.t = espMs + this.espOffset;
        return this.t;
      }
      this.source = 'pc_estimado';
      if (this.arrival0 === null) { this.arrival0 = arrivalMs; this.t = 0; return 0; }
      const meas = arrivalMs - this.arrival0;
      this.t += this.periodMs;
      const err = meas - this.t;
      if (Math.abs(err) > 250) this.t = meas;   // pausa longa / travamento: realinha
      else this.t += err * 0.02;                // correção lenta (remove o jitter da USB)
      return this.t;
    }
  }

  /** Taxa de amostragem real (Hz) numa janela deslizante de 3 s. */
  class RateMeter {
    constructor() { this.reset(); }
    reset() { this.times = []; this.hz = 0; }
    push(tMs) {
      this.times.push(tMs);
      const lim = tMs - 3000;
      while (this.times.length > 2 && this.times[0] < lim) this.times.shift();
    }
    compute() {
      const n = this.times.length;
      this.hz = n > 5 ? ((n - 1) * 1000) / (this.times[n - 1] - this.times[0]) : 0;
      return this.hz;
    }
  }

  // ---------------------------------------------------------------- Fonte: porta serial real
  class SerialSource {
    constructor({ onText, onStatus, onError }) {
      this.onText = onText; this.onStatus = onStatus || (() => {}); this.onError = onError || (() => {});
      this.port = null; this.reader = null; this.running = false; this.info = '';
    }
    static supported() { return typeof navigator !== 'undefined' && !!navigator.serial && typeof navigator.serial.requestPort === 'function'; }

    /** Abre a porta. `port` opcional (reconexão sem o seletor). */
    async open(baudRate, port) {
      this.port = port || await navigator.serial.requestPort();
      await this.port.open({ baudRate, bufferSize: 65536 });
      const i = this.port.getInfo ? this.port.getInfo() : {};
      this.info = i.usbVendorId ? `USB ${i.usbVendorId.toString(16).padStart(4, '0')}:${(i.usbProductId || 0).toString(16).padStart(4, '0')}` : 'porta serial';
      this.running = true;
      this.onStatus('connected');
      this._loop();
    }

    async _loop() {
      const decoder = new TextDecoder();
      while (this.running && this.port && this.port.readable) {
        this.reader = this.port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await this.reader.read();
            if (done) break;
            if (value && value.length) this.onText(decoder.decode(value, { stream: true }), performance.now());
          }
        } catch (e) {
          // Erros como "Break"/"Framing" são recuperáveis; "device lost" encerra
          if (!this.running) break;
          if (e && /lost|disconnected|NetworkError/i.test(e.name + ' ' + e.message)) { this.onError(e); break; }
          this.onError(e);
        } finally {
          try { this.reader.releaseLock(); } catch (_) { /* ignora */ }
          this.reader = null;
        }
      }
      if (this.running) await this.close(true);
    }

    async close(lost = false) {
      const wasRunning = this.running;
      this.running = false;
      try { if (this.reader) await this.reader.cancel(); } catch (_) { /* ignora */ }
      try { if (this.port) await this.port.close(); } catch (_) { /* ignora */ }
      if (wasRunning) this.onStatus(lost ? 'lost' : 'closed');
    }
  }

  // ---------------------------------------------------------------- Fonte: simulador (mesmo texto do firmware)
  function gauss() {
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  function beatShape(phase) {
    const sys = Math.exp(-Math.pow((phase - 0.15) / 0.07, 2));
    const dia = 0.45 * Math.exp(-Math.pow((phase - 0.42) / 0.09, 2));
    return (sys + dia) / 1.05;
  }

  class SimulatorSource {
    /**
     * Gera linhas idênticas às do firmware: "ir,red,spo2,bpm" (ou "millis,ir,red,spo2,bpm").
     * As linhas são entregues em rajadas de ~30 ms, como acontece numa USB-serial real.
     */
    constructor({ onText, onStatus }, opts = {}) {
      this.onText = onText; this.onStatus = onStatus || (() => {});
      this.fs = opts.fs || 50; this.bpm = opts.bpm || 72; this.spo2 = opts.spo2 || 97;
      this.withMillis = !!opts.withMillis;
      this.finger = true;
      this.info = 'simulador';
      this.running = false;
    }
    async open() {
      this.running = true;
      this.idx = 0; this.phase = 0; this.drift = 0; this.fingerSince = 0;
      this.t0 = performance.now();
      this.espMs0 = 1200 + Math.floor(Math.random() * 500);
      this.onStatus('connected');
      // texto de boot + primeira linha cortada (o parser deve ignorar)
      this.onText('ets Jun  8 2016 00:22:57\r\nrst:0x1 (POWERON_RESET)\r\n5432,', performance.now());
      this.timer = setInterval(() => this._tick(), 30);
    }
    async close() {
      if (!this.running) return;
      this.running = false; clearInterval(this.timer);
      this.onStatus('closed');
    }
    setFinger(on) { if (on !== this.finger) { this.finger = on; this.fingerSince = this.idx; } }
    _tick() {
      const due = Math.floor(((performance.now() - this.t0) / 1000) * this.fs);
      let out = '';
      while (this.idx < due) out += this._line();
      if (out) this.onText(out, performance.now());
    }
    _line() {
      const fs = this.fs, t = this.idx / fs;
      this.drift += gauss() * 0.02; this.drift *= 0.999;
      const hr = this.bpm + 3 * Math.sin(2 * Math.PI * 0.25 * t) + this.drift;
      this.phase += hr / 60 / fs; if (this.phase >= 1) this.phase -= 1;
      const p = beatShape(this.phase);
      const R = (110 - this.spo2) / 25;
      const resp = Math.sin(2 * Math.PI * 0.25 * t);
      let ir, red, spo2 = 0, bpm = 0;
      if (this.finger) {
        ir = 120000 * (1 - 0.012 * p) + 350 * resp + 45 * gauss();
        red = 95000 * (1 - 0.012 * R * p) + 260 * resp + 40 * gauss();
        // valores "do firmware": só depois de ~3 s de dedo no sensor (aquecimento)
        if ((this.idx - this.fingerSince) / fs > 3) {
          spo2 = Math.min(100, this.spo2 + 0.4 * gauss());
          bpm = Math.round(hr);
        }
      } else {
        ir = 1500 + 300 * Math.random(); red = 1200 + 300 * Math.random();
      }
      const espMs = this.espMs0 + Math.round((this.idx * 1000) / fs);
      this.idx++;
      const core = `${Math.round(ir)},${Math.round(red)},${spo2.toFixed(2)},${bpm}`;
      return (this.withMillis ? espMs + ',' : '') + core + '\r\n';
    }
  }

  return { parseLine, LineParser, Timestamper, RateMeter, SerialSource, SimulatorSource, ADC_MAX };
});
