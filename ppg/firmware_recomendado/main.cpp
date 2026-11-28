/*
 * main.cpp — VERSÃO RECOMENDADA (opcional) do seu firmware.
 *
 * O site funciona com o seu main.cpp original, sem nenhuma mudança. Esta versão mantém os SEUS algoritmos de BPM
 * e SpO2 e o SEU display (display_oled.h/.cpp não mudam), com 3 correções:
 *
 *  1) IR e RED da MESMA amostra, a 100 Hz.
 *     No original, getIR() e getRed() esperam cada um por uma amostra NOVA do sensor. Assim, cada linha juntava o
 *     IR de uma amostra com o RED da seguinte (10 ms depois), e a taxa efetiva caía para ~50 Hz.
 *     Aqui lemos o FIFO com check()/available() e processamos todas as amostras (400 Hz / média 4 = 100 Hz).
 *
 *  2) Tempo de cada amostra enviado na 1ª coluna: "t_ms,ir,red,spo2,bpm".
 *     O site detecta o formato sozinho e passa a usar o relógio do ESP32 (timestamps exatos, sem o jitter da USB).
 *     O cálculo do BPM também passa a usar esse tempo por amostra, em vez do millis() do momento da leitura.
 *
 *  3) Display atualizado sem perder amostras: durante os ~25-30 ms da atualização do OLED o sensor acumula
 *     ~3 amostras, que a biblioteca (até 4 por leitura) recupera na volta do loop.
 *
 * ATENÇÃO: a curva de SpO2 foi mantida exatamente como estava (veja o comentário no cálculo).
 */
#include <Wire.h>
#include "MAX30105.h"
#include "display_oled.h"

#define SDA_PIN 8
#define SCL_PIN 9

MAX30105 particleSensor;

// Taxa efetiva = sampleRate / sampleAverage (configurado no setup)
const int SAMPLE_RATE_HZ = 100;
const float SAMPLE_PERIOD_MS = 1000.0 / SAMPLE_RATE_HZ;

// Variáveis para calcular os Batimentos por Minuto (BPM)
const byte RATE_SIZE = 6;
byte rates[RATE_SIZE];
byte rateSpot = 0;
byte ratesFilled = 0;
int beatAvg = 0;

float irBaseline = 0;
float acSignal = 0;
const float hpAlpha = 0.98;
float peakEnv = 100;
float threshold = 0;
bool aboveThreshold = false;
unsigned long lastBeatTime = 0;
const unsigned long MIN_BEAT_INTERVAL_MS = 300;
const unsigned long MAX_SILENCE_MS = 3000;

bool wasFingerDetected = false;
int warmupCounter = 0;
const int WARMUP_SAMPLES = 100;     // 1 s a 100 Hz

// ---------- Variáveis para SpO2 ----------
long irACmax = -999999, irACmin = 999999;
long redACmax = -999999, redACmin = 999999;
long irDC = 0, redDC = 0;
unsigned long lastSpo2Calc = 0;
float spo2 = 0;

unsigned long lastDisplayUpdate = 0;
bool dedoDetectadoAtual = false;

// Relógio das amostras (ms): estimador que segue o millis() sem o jitter do loop
float tEst = -1;

/** Processa UMA amostra (seu algoritmo original, usando o tempo da amostra). */
void processarAmostra(long irValue, long redValue, unsigned long now) {
  bool dedoDetectado = (irValue > 40000);
  dedoDetectadoAtual = dedoDetectado;

  if (dedoDetectado) {
    if (!wasFingerDetected) {
      irBaseline = irValue;
      peakEnv = 100;
      aboveThreshold = false;
      lastBeatTime = 0;
      ratesFilled = 0;
      rateSpot = 0;
      warmupCounter = 0;
    }
    wasFingerDetected = true;

    // Filtro passa-altas (remoção do DC)
    float w = irValue + hpAlpha * irBaseline;
    acSignal = w - irBaseline;
    irBaseline = w;

    if (warmupCounter < WARMUP_SAMPLES) warmupCounter++;
    float decayAlpha = (warmupCounter < WARMUP_SAMPLES) ? 0.95 : 0.99;

    float absAC = fabs(acSignal);
    if (absAC > peakEnv) peakEnv = peakEnv * 0.7 + absAC * 0.3;
    else peakEnv = peakEnv * decayAlpha + absAC * (1.0 - decayAlpha);
    threshold = peakEnv * 0.35;

    if (aboveThreshold && (now - lastBeatTime) > 1200) aboveThreshold = false;

    if (!aboveThreshold && acSignal > threshold) {
      if (now - lastBeatTime > MIN_BEAT_INTERVAL_MS) {
        if (lastBeatTime != 0) {
          unsigned long delta = now - lastBeatTime;
          float bpm = 60000.0 / delta;
          if (bpm >= 30 && bpm <= 200) {
            bool aceitar = true;
            if (ratesFilled >= 3) {
              float diffRatio = fabs(bpm - beatAvg) / (float)beatAvg;
              if (diffRatio > 0.5) aceitar = false;
            }
            if (aceitar) {
              rates[rateSpot++] = (byte)bpm;
              rateSpot %= RATE_SIZE;
              if (ratesFilled < RATE_SIZE) ratesFilled++;
              beatAvg = 0;
              for (byte i = 0; i < ratesFilled; i++) beatAvg += rates[i];
              beatAvg /= ratesFilled;
            }
          }
        }
        lastBeatTime = now;
      }
      aboveThreshold = true;
    } else if (aboveThreshold && acSignal < threshold * 0.3) {
      aboveThreshold = false;
    }

    if (lastBeatTime != 0 && (now - lastBeatTime) > MAX_SILENCE_MS) {
      beatAvg = 0;
      ratesFilled = 0;
      rateSpot = 0;
    }

    // SpO2 (janela de 1 s)
    if (irValue  > irACmax)  irACmax  = irValue;
    if (irValue  < irACmin)  irACmin  = irValue;
    if (redValue > redACmax) redACmax = redValue;
    if (redValue < redACmin) redACmin = redValue;
    irDC  = irValue;
    redDC = redValue;

    if (now - lastSpo2Calc > 1000) {
      float irAC  = (float)(irACmax  - irACmin);
      float redAC = (float)(redACmax - redACmin);
      if (irDC > 0 && redDC > 0 && irAC > 0) {
        float R = (redAC / (float)redDC) / (irAC / (float)irDC);
        // Curva mantida do original. ATENÇÃO: ela CRESCE com R até R≈1,16
        // (derivada 13,8145 − 11,89·R > 0). Fisiologicamente, SpO2 deve CAIR quando R aumenta.
        // Revise essa calibração com dados de um oxímetro de referência que incluam saturações baixas.
        spo2 = -5.9472 * (R * R) + (13.8145) * R + 93.23;
        if (spo2 > 100) spo2 = 100;
        if (spo2 < 70)  spo2 = 70;
      }
      irACmax = -999999; irACmin = 999999;
      redACmax = -999999; redACmin = 999999;
      lastSpo2Calc = now;
    }
  } else {
    beatAvg = 0;
    spo2 = 0;
    ratesFilled = 0;
    rateSpot = 0;
    lastBeatTime = 0;
    aboveThreshold = false;
    peakEnv = 100;
    wasFingerDetected = false;
  }

  // Saída serial: t_ms,ir,red,spo2,bpm  (o site também aceita o formato antigo sem t_ms)
  Serial.print(now); Serial.print(',');
  Serial.print(irValue); Serial.print(',');
  Serial.print(redValue); Serial.print(',');
  Serial.print(spo2); Serial.print(',');
  Serial.println(beatAvg);
}

void setup() {
  Serial.begin(115200);
  Wire.begin(SDA_PIN, SCL_PIN);
  Wire.setClock(400000);

  initDisplay();

  if (!particleSensor.begin(Wire, I2C_SPEED_FAST)) {
    Serial.println("MAX30102 nao encontrado.");
    while (1) delay(1000);
  }

  byte ledBrightness = 27;
  byte sampleAverage = 4;
  byte ledMode = 2;
  int sampleRate = 400;     // 400 / 4 = 100 Hz efetivos
  int pulseWidth = 411;
  int adcRange = 4096;
  particleSensor.setup(ledBrightness, sampleAverage, ledMode, sampleRate, pulseWidth, adcRange);
  particleSensor.clearFIFO();
}

void loop() {
  // Lê TODAS as amostras novas do FIFO do sensor; IR e RED vêm da mesma amostra
  particleSensor.check();
  int pendentes = particleSensor.available();
  if (pendentes > 0) {
    unsigned long agora = millis();
    while (particleSensor.available()) {
      long ir = particleSensor.getFIFOIR();
      long red = particleSensor.getFIFORed();
      particleSensor.nextSample();
      pendentes--;
      // instante medido desta amostra = leitura − (amostras mais novas na fila) × período
      float tMeas = (float)agora - pendentes * SAMPLE_PERIOD_MS;
      // tempo uniforme: avança um período por amostra e corrige devagar (1/64) em direção ao medido
      if (tEst < 0 || fabs(tMeas - (tEst + SAMPLE_PERIOD_MS)) > 100) tEst = tMeas;
      else { tEst += SAMPLE_PERIOD_MS; tEst += (tMeas - tEst) / 64.0; }
      processarAmostra(ir, red, (unsigned long)tEst);
    }
  }

  // Atualiza o OLED a cada 1 s (as ~3 amostras geradas nesse tempo são lidas na próxima volta)
  if (millis() - lastDisplayUpdate > 1000) {
    lastDisplayUpdate = millis();
    updateDisplay(dedoDetectadoAtual, beatAvg, (int)spo2);
  }
}
