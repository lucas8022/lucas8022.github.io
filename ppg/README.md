# PPG Monitor — MAX30102 + ESP32 (site estático para GitHub Pages)

Dashboard web para coletar e visualizar em tempo real o sinal **PPG** (IR e RED), **SpO2** e **BPM** de um MAX30102 ligado a um ESP32 **pelo cabo USB (serial)**. O cadastro do voluntário é obrigatório antes da coleta. Os dados são salvos em **CSV + Excel + JSON** e, opcionalmente, na nuvem (**Supabase**).

É tudo HTML/CSS/JS puro: não precisa de servidor, Node ou Python.

---

## 1. Publicar no GitHub Pages

1. Crie um repositório no GitHub (ex.: `ppg-monitor`). Ele pode ser público ou privado; Pages em repositório privado exige plano pago.
2. Envie **o conteúdo desta pasta** para a raiz do repositório. O `index.html` precisa ficar na raiz. Pelo site do GitHub: *Add file → Upload files* → arraste tudo, incluindo as pastas `js`, `vendor`, `supabase` e `firmware_recomendado`.
3. No repositório: **Settings → Pages → Source: Deploy from a branch → Branch: `main` / `(root)` → Save**.
4. Em 1–2 minutos o site fica disponível em `https://SEU-USUARIO.github.io/ppg-monitor/`.

> Também dá para testar sem publicar: dê dois cliques no `index.html` e ele abre no Chrome. A porta serial funciona assim também.

---

## 2. Onde funciona

| Dispositivo / navegador | Ler o ESP32 pela USB | Ver sessões, baixar arquivos, simulador |
|---|---|---|
| PC com **Chrome** ou **Edge** (Windows/Mac/Linux) | ✅ | ✅ |
| **Android** com **Chrome 148+** e cabo **OTG** (USB-C ↔ USB do ESP32) | ✅ | ✅ |
| iPhone / iPad (qualquer navegador) | ❌ a Apple não permite | ✅ (sessões da nuvem) |
| Firefox / Safari no PC | ❌ | ✅ |

A aba **⚙ Configurações → Compatibilidade** mostra o que o navegador atual suporta.

---

## 3. Uso

1. **Cadastro**: preencha os dados do indivíduo. Os campos com * são obrigatórios. O ID pode ser anônimo, por exemplo `VOL-001`. Clique em **Salvar cadastro e liberar coleta**.
2. **Coleta**:
   - Ligue o ESP32 no USB e clique em **🔌 Conectar ESP32 (USB)**. Escolha a porta (CP210x, CH340 ou "USB JTAG/serial"). O baud padrão é 115200, igual ao firmware.
   - Feche o **Monitor Serial da Arduino IDE** antes. Só um programa pode usar a porta por vez.
   - Os indicadores mostram a taxa real (Hz), o formato detectado, a qualidade do sinal e o dedo no sensor.
   - **● Iniciar Coleta** → **⚑ Marcar** eventos (com rótulo) → **❚❚ Pausar/Retomar** → **■ Finalizar Coleta**.
   - O gráfico alterna entre o sinal **Bruto**, exatamente como o ESP32 enviou, e o **Filtrado** (passa-banda 0,5–5 Hz, sem a componente DC). O texto acima do gráfico diz qual dos dois está sendo plotado.
   - Os cartões grandes mostram **SpO2 e BPM calculados pelo ESP32**. Abaixo deles aparece a **estimativa independente do navegador**, para comparar.
3. **Ao finalizar**, os arquivos são gerados:
   - **PC (Chrome/Edge):** escolha uma vez uma pasta em *Configurações → Pasta de salvamento automático*. Daí em diante tudo é gravado em `pasta/ID_do_indivíduo/data_hora_sessão/`.
   - **Sem pasta escolhida, ou no celular:** os arquivos são baixados para **Downloads**.
   - Sempre fica também uma cópia **dentro do navegador**, que aparece na aba **Sessões**. De lá dá para baixar de novo, enviar para a nuvem ou apagar.
4. **Se a página recarregar** (o Chrome pode descartar abas paradas em segundo plano para economizar memória, ou um F5 sem querer), o site volta sozinho para onde estava: mesmo indivíduo, ESP32 reconectado automaticamente e, se estava gravando, a coleta volta **pausada** com tudo o que já tinha sido gravado. Basta clicar em **Retomar**. O intervalo em que a página ficou fora aparece no arquivo como um salto no tempo e um evento "Coleta continuada". As amostras são salvas no navegador a cada 2 s e sempre que você sai da aba.
   Para o Chrome não descartar a aba: **Configurações → Desempenho → Sempre manter estes sites ativos → Adicionar** → `lucas8022.github.io`. Se o cabo for desconectado e religado, o site também reconecta sozinho.

**Celular:** a tela fica ligada automaticamente durante a coleta. Mesmo assim, não troque de app nem bloqueie o telefone enquanto grava.

---

## 4. Arquivos gerados

`<ID>_<data-hora>_amostras.csv`: uma linha por amostra, separador vírgula, ponto decimal.

| coluna | significado |
|---|---|
| `timestamp_utc`, `timestamp_local` | instante da amostra |
| `t_ms` | ms desde o início da coleta |
| `sample_idx` | índice sequencial |
| `esp_millis` | `millis()` do ESP32 (vazio no firmware original) |
| `ir_raw`, `red_raw` | contagens brutas do ADC (18 bits) |
| `spo2_esp`, `bpm_esp` | valores calculados **no ESP32** (vazio quando o firmware manda 0) |
| `spo2_web`, `bpm_web` | estimativas **do navegador** (comparação) |
| `finger` | 1 = dedo detectado (IR > limiar) |
| `quality` | `bom`, `ruidoso`, `fraco`, `saturado`, `sem_dedo`, `estabilizando` |
| `marker` | eventos naquela amostra (`start`, `marcador:<rótulo>`, `pausa`, `retomada`, …) |

`<ID>_<data-hora>_sessao.xlsx`: abas **Indivíduo**, **Sessão** (resumo, taxa medida, médias, formato, baud, navegador), **Eventos** e **Amostras**.
`<ID>_<data-hora>_metadados.json`: cadastro, resumo e eventos.

---

## 5. Nuvem (Supabase)

O site já está ligado ao projeto Supabase **ppg-monitor** (região São Paulo); a URL e a chave pública estão em `config.js`. As tabelas e as regras de segurança de `supabase/schema.sql` já foram aplicadas.

**Quem pode ver os dados:** só quem está na **lista de membros da equipe** (tabela `lab_members`). Ter uma conta no Supabase não basta, então mesmo que alguém crie uma conta sozinho, não enxerga nada.

**Para liberar uma pessoa:**
1. No painel do Supabase: **Authentication → Users → Add user → Create new user**. Informe e-mail e senha e marque **Auto Confirm User**.
2. Adicione a pessoa à equipe: **SQL Editor** → rode
   ```sql
   insert into public.lab_members (user_id, email)
   select id, email from auth.users where email = 'pessoa@exemplo.com';
   ```
   (ou peça ao Claude, que faz isso pelo plugin do Supabase).
3. No site: **Configurações → Nuvem → Entrar** com esse e-mail e senha.

Recomendado: em **Authentication → Sign In / Providers**, desligue **Allow new users to sign up**.

**Funcionamento:** ao finalizar, a sessão é enviada automaticamente. Se a internet cair, ela fica **Pendente** e é reenviada a cada 60 s ou quando a conexão volta. O envio pode ser repetido sem duplicar dados. Na aba **Sessões → Na nuvem** dá para baixar qualquer coleta da equipe, inclusive pelo iPhone.

**Espaço:** o plano gratuito tem 500 MB de banco. Uma hora de coleta a 50 Hz ocupa cerca de 20–25 MB.

Para usar outro projeto, troque a URL e a chave em `config.js` e rode `supabase/schema.sql` no SQL Editor do novo projeto.

## 6. Formato serial aceito

O site detecta o formato sozinho, linha a linha:

| linha | quando |
|---|---|
| `ir,red,spo2,bpm` | **seu firmware atual** (`Serial.print(irValue) … println(beatAvg)`) |
| `t_ms,ir,red,spo2,bpm` | firmware recomendado (`firmware_recomendado/main.cpp`), com timestamps do ESP32 |
| `ir,red` | só os canais brutos |

Linhas com texto (ex.: `MAX30102 nao encontrado.`) aparecem no **Console do ESP32** e são registradas como evento. Linhas corrompidas são descartadas e contadas.

---

## 7. Revisão do firmware atual

O site funciona com o seu código **sem nenhuma mudança**. Pontos encontrados na revisão:

1. **IR e RED de amostras diferentes, e taxa de ~50 Hz.** `getIR()` e `getRed()` (biblioteca SparkFun) **esperam cada um por uma amostra nova**. Assim, cada linha junta o IR de uma amostra com o RED da seguinte, e a taxa efetiva cai para ~50 Hz, embora o sensor gere 100 Hz (400/4). O site mostra a taxa real medida.
2. **Sem tempo do ESP32 na linha.** O site estima o tempo de cada amostra pela chegada na USB, com suavização. Funciona, mas com `millis()` na linha o tempo fica exato.
3. **Curva de SpO2:** `SpO2 = −5,9472·R² + 13,8145·R + 93,23` **cresce** com R até R≈1,16. Fisiologicamente, a SpO2 deve **cair** quando R aumenta. Na prática, o valor fica preso entre ~93 % e 100 % e não detectaria uma dessaturação real. Vale refazer a calibração contra um oxímetro de referência, com pontos de saturação mais baixa. Os sinais brutos ficam salvos, então dá para recalcular depois. O navegador mostra uma estimativa independente (`110 − 25·R` por padrão, ajustável em Configurações) para comparar.
4. `while (1);` se o OLED ou o sensor falhar: o ESP32 trava sem avisar o site. A mensagem de erro aparece no console do site, se der tempo de ser enviada.

`firmware_recomendado/main.cpp` corrige os itens 1 e 2. Ele mantém os seus algoritmos, a sua curva e o seu `display_oled.h/.cpp` (que não mudam). Para usar, substitua o seu `main.cpp` por ele.

Se a sua placa for **ESP32-C3/S3 ligada pela USB nativa**, ative **"USB CDC On Boot: Enabled"** na Arduino IDE para o `Serial` sair pela USB.

---

## 8. Problemas comuns

| sintoma | solução |
|---|---|
| Botão "Conectar" desativado | use Chrome/Edge no PC ou Chrome 148+ no Android |
| "Não foi possível abrir a porta" | feche o Monitor Serial / Plotter da Arduino IDE e outras abas do site |
| A porta não aparece na lista | instale o driver CP210x ou CH340 no Windows; teste outro cabo (alguns só carregam) |
| Recebendo, mas "linhas inválidas" alto | confira o baud (115200) |
| "Sem dedo" / "Sinal fraco" | posicione o dedo sem apertar e proteja da luz ambiente |
| "Saturado" | reduza `ledBrightness` no firmware |
| Nuvem "faça login" / "offline" | Configurações → login; os dados continuam salvos localmente e são reenviados depois |

---

## Estrutura

```
index.html  style.css  config.js
js/dsp.js           filtros, BPM/SpO2 do navegador, qualidade
js/acquisition.js   Web Serial, leitura das linhas, tempo, simulador
js/storage.js       IndexedDB, CSV/XLSX/JSON, pasta automática
js/cloud.js         Supabase (login + REST)
js/app.js           interface
vendor/             Chart.js 4.6 e SheetJS 0.18 (locais, funcionam offline)
supabase/schema.sql
firmware_recomendado/main.cpp
```
