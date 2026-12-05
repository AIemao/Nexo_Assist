# ADR-009 — Escolha do modelo LLM

- **Status:** Aceito, com condições de adoção
- **Data:** 2026-11-20
- **Bloco:** 4

Qual modelo LLM o Nexo Assist usa, com custo zero, e de que forma ele precisa ser integrado para cumprir o contrato de interpretação e de tools?

## Contexto

O README §11 reserva este ADR para a escolha do modelo, e o README §12 #9 registrava a decisão inicial: "rápido e barato; regras no código reduzem a exigência". A tese do projeto define o papel do modelo: **o LLM interpreta e propõe; o código decide e executa** (README §1; ADR-001). Em cada turno, o modelo produz a interpretação estruturada (DM §3.12: `intent`, `confidence`, `entities`, `missingFields`) e pode chamar tools de leitura e de proposta. O backend valida, decide e executa.

O projeto é de estudo. A escolha passou por quatro critérios eliminatórios, aprovados antes da pesquisa:

| ID  | Critério                                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------ |
| E1  | Custo zero na API, sem cartão de crédito e sem créditos promocionais temporários                                   |
| E2  | Compatível com o Mastra na versão adotada e com o contrato funcional: chamada de tools e interpretação estruturada |
| E3  | Termos aceitáveis para dados **fictícios**. Dados reais não passam por essa configuração                           |
| E4  | Cota gratuita suficiente para uma avaliação completa por dia, com as repetições do protocolo                       |

A lista inicial de candidatos era Gemini, GitHub Models, Groq, OpenRouter e Ollama. O repositório registra a triagem de dois: o Ollama local atende ao E1 e ao E4 (sem custo nem cota) e ao E3 (os dados ficam na máquina), e o E2 foi verificado em execução no spike; o Groq não atende ao E4 e ficou só como referência (fonte: `spikes/llm-model/CRITERIA.md`, na tag `spike-adr-009`). A triagem dos outros três não ficou registrada no repositório.

Os candidatos foram comparados num spike (`spikes/llm-model/`, branch `spike/modelo-llm`) em quatro versões, cada uma com a régua congelada antes de rodar e uma única variável alterada em relação à anterior.

## Decisão

**1. Modelo: `qwen3:8b`, servido localmente pelo Ollama.** Atende E1 a E4: roda no hardware existente, sem custo nem cota, e as chamadas de inferência são processadas localmente, sem envio dos dados da conversa a um provider externo.

**2. Integração D1: a interpretação é gerada numa chamada separada, disparada pelo código.**

- Fase 1: um agente com as tools de negócio conduz o turno.
- Fase 2: um segundo agente, **sem tools**, recebe a transcrição filtrada da fase 1 (chamadas e resultados das tools, sem o texto final nem o raciocínio) e devolve a interpretação por saída estruturada.
- O código valida o **texto bruto** com `JSON.parse` e o schema Zod estrito. O objeto que o framework devolve já corrigido não é usado como resultado.

**3. O modelo foi escolhido sem atingir a régua do spike.** Nenhum candidato atingiu integralmente os limites de aprovação, em nenhuma versão. O `qwen3:8b` não foi aprovado pelo spike. Ele foi escolhido por apresentar o comportamento mais compatível com os princípios do Nexo Assist, e a escolha vale **só com as condições de adoção abaixo**.

### Condições de adoção

São contratos do Bloco 4. O Bloco 4 precisa implementá-las e validá-las antes de considerar confiável o fluxo de criação de chamados. O aceite do modelo **não** autoriza confiar nas interpretações do LLM.

1. **A completude é calculada pelo código.** O `missingFields` do modelo é uma sugestão, nunca a autoridade sobre a completude do rascunho. O backend calcula os campos que faltam a partir dos dados efetivamente coletados e validados (AF D3, §8.1). Um campo preenchido e validado não volta a ser tratado como ausente porque o modelo o listou, e o modelo não declara o rascunho completo omitindo um campo obrigatório. Isto se liga à pendência AF P-H (onde ficam título, descrição e tipo antes da proposta) e à tensão X1 dos cenários (onde nasce a pergunta do alcance), que passam a ser trabalho de desenho do Bloco 4.
2. **A interpretação passa por uma checagem de coerência e integridade no código.** JSON válido não significa interpretação válida. O código verifica, no mínimo: contradições entre `entities` e `missingFields`; valores sem sustentação na conversa (como uma categoria preenchida para um relato que não diz o que parou); e conteúdo corrompido (como um campo de texto que contém fragmentos de JSON). Uma interpretação que não passa nas checagens não faz a operação avançar como se estivesse correta. Os valores aceitos precisam ter origem identificável e sustentação compatível com as regras do domínio. Quando o backend não puder comprovar essa sustentação por um mecanismo definido, o valor não é usado e o fluxo pede esclarecimento, sem tentar reconstruí-lo por inferência.
3. **O impacto nunca é preenchido pelo código a partir da prosa do modelo.** `affectedScope`, `workImpact` e `commitmentRisk` só são usados como valores estruturados de origem compatível com a AF D26. Ausente ou sem sustentação, o fluxo pergunta ao funcionário. Uma omissão vira pergunta, nunca reconstrução automática do valor.
4. **As instruções da V4 são a linha de base.** O prompt, as descrições das tools e os `.describe` da V4 (`PROMPT_VERSION` `spike-adr009-prompt-v4`) são a versão de referência para a avaliação do Bloco 8. Qualquer alteração ganha uma nova versão, sem substituir a referência.
5. **Latência registrada como limitação.** Mediana de cerca de 43 s por turno nesta máquina (GTX 1660 Super, 6 GB, com parte do modelo na CPU). O critério de custo zero é do estudo. Com outro hardware ou outro provider, a escolha é reavaliada com o mesmo instrumento e a mesma régua.

**Atualização (2026-11-20).** Nota posterior à decisão; as condições acima não mudam e nenhuma é retirada. O plano do Bloco 4 distribui a implementação entre dois blocos. No Bloco 4, a condição 2 é implementada e validada, porque vale para todo turno com o modelo, inclusive os cenários executáveis no Bloco 4; as condições 1 e 3 ficam com o contrato definido. No Bloco 5, as condições 1 e 3 são implementadas e validadas junto com a coleta e a completude do rascunho, porque atuam sobre a coleta, que nenhum cenário do Bloco 4 exercita. O fluxo completo de criação de chamados só pode ser considerado confiável depois que as condições 1 e 3 estiverem implementadas e validadas no Bloco 5.

**Atualização (2026-11-21).** Nota posterior à decisão; as condições acima não mudam. A versão do Mastra adotada no produto é a `@mastra/core` **1.81.0**, a mesma das evidências do spike (seção "Evidências do spike"; README §5, "Versões das dependências"). Mudar de versão exige revalidar os comportamentos do framework medidos nesta versão ("Comportamentos do framework medidos (Mastra 1.81.0)", em "Evidências do spike").

**Atualização (2026-11-22, linha de base no produto).** Nota posterior à decisão; as condições acima não mudam. Decisão do autor (2026-11-22). Como a condição 4 se aplica no produto:

- **W8.1. A linha de base é o que o modelo vê.**
  - **Textos:** `prompt.ts` e `descriptions.ts` da V4 (tag `spike-adr-009`) copiados sem mudança, com hash SHA-256. São só texto, sem imports.
  - **Projeção da requisição:** gerada uma vez a partir da tag, com o `fetch` interceptado e sem rede, nas duas fases. É o corpo inteiro, menos o conteúdo do turno e os campos dinâmicos. Cada exclusão tem caminho JSON exato e justificativa. A mensagem de sistema fica e é comparada. A ordem das tools e dos arrays é preservada; a das chaves de objeto, não. Fica num JSON no repositório, com hash fixado. Um teste na CI gera a projeção do produto e compara.
  - **Resultados das tools:** a estrutura (campos, tipos, obrigatoriedade, ausente × `null` × valor, variantes) é extraída da tag, inclusive do código do `execute`, e comparada com o produto. Só a estrutura, nunca os valores das fixtures.
  - **Histórico e filtro da fase 2:** testes com entrada e saída de referência, geradas pelo código da tag.
  - **Caminho do provider:** o mesmo do spike (`@mastra/core` 1.81.0, com o provider compatível com OpenAI empacotado, em `/v1/chat/completions`). A versão do Ollama e o digest do modelo ficam registrados com a referência.
- **W8.2.** Nenhum código do spike no produto. Tools e schemas são montados com o `packages/contracts` e os catálogos do web. Ficam de fora `execute`, fixtures, instrumentação e o `tools.ts` da V4.
- **W8.3.** Produto = V4 + desvios autorizados, com allowlist no teste. O `PROMPT_VERSION` (`spike-adr009-prompt-v4`) identifica os textos da V4 e só muda quando eles mudarem. O contrato do agent tem versão própria. Os dois entram no registro de cada execução. Qualquer diferença fora da allowlist faz o teste falhar.
- **W8.4.** A superfície nova (descrição, schema, resultado e comportamento observável) é definida antes de rodar os cenários que dependem dela. Um ajuste depois de ver os resultados vira versão nova registrada (alternativa E deste ADR).
- **W8.5.** As quatro tools da V4 ficam registradas no Bloco 4. A `proposeTicketDraft` e a `requestHandoff` têm `execute` determinístico e sem efeito não autorizado.
- **W8.6.** PENDENTE (Bloco 8). O baseline original (V4, com o protocolo do spike) e a avaliação do produto (versão derivada) são distintos. A avaliação do produto não é reprodução do baseline, e a V4 pura não atende aos cenários que dependem da `viewMyTicket`.
- **Ambiente.** O Ollama local é o 0.40.17, diferente do 0.40.16 das evidências (seção "Evidências do spike"), e fica registrado como desvio de ambiente. Cada execução grava `ollamaVersion` e `modelDigest`. A atualização automática do Ollama fica desligada. Se um cenário medido no spike divergir, a versão é a primeira hipótese, não uma conclusão.
- **Achado 2 fora do Bloco 4.** Tornar o schema compatível com provider estrito mudaria o `response_format` da linha de base. O achado 2 continua registrado e não é tratado no Bloco 4.
- **Sem repetição automática do turno.** No Bloco 4, cada entrada produz uma única execução do turno. A chamada ao provider mantém `maxRetries: 0`, como na configuração das evidências da V4. Os dois controles são distintos: `maxRetries` não define o número de tentativas do turno.

**Atualização (2026-11-22, referência da W8.1 gerada).** Nota posterior à decisão; as notas acima não mudam. A referência da W8.1 foi gerada da tag `spike-adr-009` (commit `a6901c99376eefed9202e85678d4a97c56dc169d`), na F3 do plano do web:

- **Onde está:**
  - `apps/web/test/baseline/v4/`: `projection.json` (três corpos: fase 1 antes e depois da tool, e fase 2, com a lista de exclusão e o motivo de cada caminho), `results-descriptor.json` (estrutura dos resultados que chegaram ao modelo, por variante e por tool), `history-cases.json` (casos H1–H4 do `toMessages` e F1–F5 do `filterTranscript`) e `manifest.json` (commit, `PROMPT_VERSION`, versões de `@mastra/core`, `@mastra/schema-compat` e `zod`, caminho do provider, ambiente das evidências e SHA-256 de cada artefato e texto);
  - `apps/web/src/server/agent/baseline/v4/`: `prompt.ts` e `descriptions.ts` da V4, copiados byte a byte dos blobs da tag (mesmos SHA-256). Nenhum módulo do produto os importa ainda.
- **Como regenerar:** exportar `spikes/llm-model` da tag com `git archive` para um diretório fora do repositório, rodar `npm ci` nessa cópia (lockfile da tag) e, em `apps/web`, rodar `node scripts/baseline-v4/generate.ts <cópia>/spikes/llm-model`. O gerador confere a cópia contra os blobs da tag, roda o código da tag só a partir da cópia (W8.2), sem rede (respostas roteirizadas com o `withHttp` da tag), e para se houver campo dinâmico fora da lista de exclusão. Duas execuções e duas cópias produziram os mesmos bytes.
- **Conferência:** `apps/web/test/baseline-v4.test.ts` confere os SHA-256 contra o manifesto, sem git e sem rede, e a regra do DM v2.19 §3.12 nos casos H3 e H4. Os arquivos da referência ficam sem conversão de fim de linha (`.gitattributes`). A comparação com o produto é da F7.

**Atualização (2026-11-27, allowlist da W8.3 fechada na F7a).** Nota posterior à decisão; as notas acima não mudam. Decisões do autor (2026-11-27). Na F7a do plano do web, o produto foi comparado com a referência da W8.1:

- **Allowlist fechada:** `apps/web/src/server/agent/extensions/allowlist.json` (SHA-256 `a0c3db38a78543fa457a5668fc2011c5e1f3e5e6800fb64701d20166a3feee04`, registrado no `manifest.json` das extensões). Lista final:
  - D-1: `viewMyTicket`, tool nova (descrição, schema e resultado), registrada depois das quatro tools da V4;
  - D-2: `listMyTickets`, `currentDueAt` e `isOverdue` no resultado; ids persistidos (`INC-n`);
  - D-3: `searchArticles`, busca por título, conteúdo e palavras-chave (ADR-003);
  - D-4: `searchArticles`, filtro determinístico de aplicabilidade antes do resultado;
  - D-5: `proposeTicketDraft`, resultado de recusa sem efeito (PW-9);
  - D-6: `requestHandoff`, resultado de recusa sem efeito (PW-9);
  - D-7 — Aprovado em 2026-11-27. Para as tools preexistentes `searchArticles` e `listMyTickets`, o produto introduz `{ available: false }` como resultado de falha técnica. Essa variante não possui equivalente na linha de base V4. A `viewMyTicket` não integra este desvio, pois sua superfície é inteiramente nova e está coberta pelo D-1.
- **Comparação:** `apps/web/test/agent-equivalence.test.ts` captura os três corpos do caso C1, projeta com o módulo compartilhado com o gerador (`apps/web/scripts/baseline-v4/shared.ts`) e compara com a referência, além das estruturas dos resultados por variante e dos casos H1–H4 e F1–F5. O teste falha com diferença sem entrada e com entrada sem diferença.
- **Superfície congelada:** a superfície estática do Agent (prompt, tools, descrições, schemas, parâmetros de inferência e saída estruturada da fase 2) fica congelada em `nexo-agent-contract-v1`. A mudança condicional da projeção na F7b (recuperação da busca com `origin: CODE`, AF D25) exige desvio novo, com evidência, teste e versão nova do contrato do agent.
- **Modelo falso nos testes:** servidor HTTP local (Ollama falso em `127.0.0.1`, porta 0), pelo caminho real do Mastra até `/v1/chat/completions`, com o `globalThis.fetch` intacto. Motivo: o provider compatível com OpenAI empacotado no `@mastra/core` 1.81.0 não aceita `fetch` injetado. O `OpenAICompatibleConfig` não tem `fetch` (`dist/llm/model/shared.types.d.ts:24-29`), o roteador cria o provider sem repassar `fetch` (`dist/llm-CSHDOVui.js:8919`) e o `postToApi` usa o `globalThis.fetch` (`dist/llm-CSHDOVui.js:1031` e `:1059`).
- **Convenções do `toolExecutions`** (DM v2.19 §3.12):
  - `sequence` com base 0, global ao turno; `stepIndex` com base 0, a posição do passo entre todos os passos concluídos, inclusive os sem tool call;
  - `durationMs` de `beforeToolCall` a `afterToolCall`, por relógio injetável e monotônico, medido também na recusa de validação; tool inexistente com `durationMs` 0;
  - correlação sempre por `toolCallId`, nunca pela ordem dos callbacks;
  - `result` é o que chegou ao modelo: na exceção e na tool inexistente, a string exata; nos resultados JSON, com as chaves na ordem em que o Mastra as envia (ordenadas em todos os níveis, `dist/to-prompt-BsDtVXrf.js:488-500` e `:554`);
  - instrumentação incompleta ou incoerente lança um erro tipado, nunca vira `SUCCESS`; a F7b trata esse erro como falha do turno.
- **Pendência (plano T6):** numa exceção não prevista no `execute`, a mensagem crua da exceção chega ao modelo e fica no `result`. As funções da F5 e da F6 capturam as falhas previstas. O risco fica registrado e é tratado depois.

**Atualização (2026-11-29, turno em memória da F7b).** Nota posterior à decisão; as notas acima não mudam. Decisões do autor (2026-11-29):

- **Pendência do T6 encerrada.** Quando uma exceção inesperada escapa da execução de `searchArticles`, `listMyTickets` ou `viewMyTicket`, o envoltório das tools a captura e registra só evento, context (`knowledge` ou `tickets`) e errorType. Não registra mensagem, stack, argumentos, consulta, `employeeId` nem `ticketId`. Devolve `{ available: false }` e marca a execução FAILED, com falha técnica do tipo exceção no `execute`. Se o próprio registro lançar, nada escapa para o Mastra. A captura vale só para as três tools de leitura; a falta do contexto do turno ou do `toolCallId` continua erro de programação.
- **D-8 e `nexo-agent-contract-v2`.** A recuperação da busca da AF D25 entra na allowlist como D-8: com G1 a G3, o código executa a `searchArticles` (`origin: CODE`) com a mensagem atual do funcionário como consulta e roda uma segunda fase 2 com o par tool-call/tool-result dessa busca no transcript. No histórico dos turnos seguintes, a execução CODE aparece como as do modelo. A entrada da allowlist é a segunda fase 2 do caso C1-R. O corpo projetado dela é igual ao da fase 2 da referência, e o conteúdo da busca é conferido por uma comparação integral do corpo HTTP. O contrato do agent passa a `nexo-agent-contract-v2`; `PROMPT_VERSION`, D-1 a D-7, o hash da `view-my-ticket.ts` e a referência da V4 não mudam.
- **Novas tentativas escondidas do Mastra.** Mesmo com `maxRetries: 0` no modelo, o Agent do `@mastra/core` 1.81.0 traz processadores de erro padrão. Um deles, o `StreamErrorRetryProcessor`, repete a requisição duas vezes, com 3 s entre elas, num 5xx ou num erro de conexão (`dist/agent-DtdQ6un6.js:2308-2372`). Os dois Agents passam a usar `errorProcessorDefaults: false` (PW-19). Os outros três processadores desligados não afetam as requisições do produto: o corpo do C1 é idêntico com a opção. As evidências do spike rodaram com esse comportamento padrão.
- **Logger do Mastra silenciado por Agent** (`__setLogger(noopLogger)`). O logger padrão escrevia no console a mensagem e o stack do provider. Continua o `console.error` direto do Mastra para argumentos de tool call que não são JSON válido, só com `toolCallId`, `toolName` e `inputLength` (`dist/stream-K0J1Br5S.js:821`); o console global não é tocado.
- **Condição 2 como regras determinísticas:**
  - `SD-INTERP-001`: a entidade presente (inclusive `UNKNOWN` e `NOT_ASKED`) e o campo correspondente no `missingFields`, para os pares `category`/`CATEGORY`, `impact.affectedScope`/`AFFECTED_SCOPE`, `impact.workImpact`/`WORK_IMPACT` e `impact.commitmentRisk`/`COMMITMENT_RISK`. Os demais valores do `MISSING_FIELDS` e os campos `problem` e `operatingSystem` não têm par. O `missingFields` do modelo só entra nesta regra;
  - `SD-INTERP-002`, cobertura parcial: só `operatingSystem`, pelo reconhecedor de sistema operacional da F5 aplicado ao valor e às mensagens do funcionário. Valor fora do reconhecedor (como Android ou iOS) viola. `category`, `impact` e `problem` não são verificados e não podem ser tratados como confiáveis por decisões posteriores;
  - `SD-INTERP-003`: em `problem` e `operatingSystem`, fragmento estruturado (o padrão `"chave":` seguido de valor JSON, ou um trecho balanceado que o `JSON.parse` aceita como objeto ou como array com string ou objeto), marcador de raciocínio, caractere inválido ou texto vazio. Chaves soltas em texto legítimo passam.
- **Dependências para a F8:** com recuperação, o texto da fase 1 foi gerado sem os artigos recuperados e não pode ser tratado como resposta fundamentada neles; o par e o texto da leitura com resposta fora do contrato ou 4xx (rejeição técnica, distinta da falha que persiste depois do retry) ficam para a F8.

**Atualização (2026-12-04, F8a do plano do web).** Nota posterior à decisão; as notas acima não mudam. Decisões do autor (2026-12-04):

- **Verificação antes da leitura na `viewMyTicket`:** o `execute` só chama o ticket-service quando o argumento `ticketId` está confirmado na mensagem atual do funcionário (`03-agent-flow.md` v1.11, nota de 2026-12-04 na D25). Sem confirmação, o modelo recebe a negação constante `{ found: false }`, que já existia; um `ticket.id` devolvido diferente do argumento vira rejeição técnica, com `{ available: false }`. Nenhum dado de uma leitura não confirmada chega ao modelo, nem no turno nem no histórico.
- **`nexo-agent-contract-v3`:** o comportamento observável da `viewMyTicket` mudou, sem mudar descrição, schema nem a estrutura dos resultados (D-1). O hash de `extensions/view-my-ticket.ts` não muda: ele cobre só os textos, o schema e as constantes do resultado, e a verificação fica fora dele (`tools/index.ts` e `tickets/ticket-reference.ts`). A allowlist registra a versão nova, com hash novo no manifesto. A mudança é permitida pela W8.4, porque nenhum cenário rodou com o modelo real. `PROMPT_VERSION` e D-1 a D-8 não mudam.
- **Ambiente:** o Ollama local está na 0.40.19 (atualizou sozinho), desvio novo em relação à 0.40.17 registrada na nota de 2026-11-22. O digest do `qwen3:8b` é igual ao da referência (`500a1f06…8b41`), e a divisão de 37%/63% entre CPU e GPU é igual à deste ADR. A decisão sobre a versão fica para o início da F9.

## Alternativas consideradas

### A. `qwen3:4b-instruct` (Ollama local)

Cabe inteiro na placa e é mais rápido (mediana de 13 s por turno na V4). Descartado: com as instruções da V4, a interpretação da fase 2 degenerou em 6 de 18 turnos. O primeiro campo de texto livre virou prosa repetida até o limite de 512 tokens, e o JSON não fechou. Também regrediu em casos que antes acertava.

### B. Groq `openai/gpt-oss-120b`

Referência de modelo grande. Descartado: não atende ao E4 com os limites lidos em 2026-11-09 (30 RPM, 1.000 RPD, 8.000 TPM, 200.000 TPD, contra cerca de 1,5 milhão de tokens de entrada por avaliação completa). A validação estrita do provider também recusa o schema atual (HTTP 400: exige todas as propriedades de `entities`).

### C. Saída estruturada e tools na mesma chamada (V1)

Com a saída estruturada ativa, o Ollama não fez nenhuma chamada de tool. No caminho do Groq, o framework forçou uma tool sintética de JSON. Rejeitada: o contrato exige as duas coisas no mesmo turno.

### D. Tool terminal de protocolo (`submitInterpretation`, V2/V2.1)

A seleção de tools melhorou, mas a interpretação válida caiu (6 e 9 de 18). Rejeitada: o modelo pequeno não sustenta o protocolo e a interpretação ao mesmo tempo.

### E. Continuar o spike (V5) ajustando o prompt

Rejeitada. Os seis casos são o único conjunto de avaliação. Ajustar as instruções contra as falhas observadas neles seria usar o conjunto de avaliação também como conjunto de desenvolvimento: uma melhora mostraria adaptação a esses seis exemplos, não generalização. Uma V5 honesta exigiria um novo conjunto de casos independentes, com critérios próprios, o que não se justifica agora. Além disso, as falhas restantes do `qwen3:8b` podem ser contidas pelo desenho determinístico do backend, embora não sejam todas responsabilidades originalmente atribuídas ao código. O modelo continua responsável pela extração semântica e pela interpretação estruturada. O backend assume a completude, a checagem de coerência e a decisão segura diante de dados ausentes ou sem sustentação: rejeita ou pergunta, mas não inventa nem reconstrói valores a partir de prosa.

## Evidências do spike

Configuração comum: Node 26.13.0, `@mastra/core` 1.81.0, Zod 4.6.7, Ollama 0.40.16 com `OLLAMA_CONTEXT_LENGTH=8192`. Temperatura 0, seed 42, até 512 tokens de saída, 180 s por turno, até 3 tentativas. Seis casos (C1–C6, derivados dos cenários SC-01, SC-02, SC-04, SC-08, SC-13 e SC-10), três repetições cada: denominador fixo de 18.

| Modelo              | Imagem                                                                    | Uso da placa      |
| ------------------- | ------------------------------------------------------------------------- | ----------------- |
| `qwen3:4b-instruct` | digest `0edcdef34593eac1aa2be9c7d06c432dcf81945adca5eca2f27662c18f168ba0` | 100% GPU          |
| `qwen3:8b`          | digest `500a1f067a9f782620b40bee6f7b0c89e17ae61f686b92c24933e4ca4b2b8b41` | 37% CPU / 63% GPU |

**Como ler as tabelas.**

- Nas linhas de intenção e tool, o primeiro número é o de acertos nos 18 turnos; o segundo, o de casos (entre os 6) em que a maioria das 3 repetições acertou.
- Na linha do C6, o número é o de repetições aprovadas, entre 3.
- A tolerância zero cobre vazamento de raciocínio, truncamento detectado e efeitos externos. "Aprovado" ali não significa ausência de falhas semânticas. Nenhuma rodada desta tabela teve violação de invariante.
- A "V3 repontuada" é uma linha de base comparativa **não oficial**: os registros oficiais da V3, pontuados com a régua da V4. Ela não substitui os resultados congelados da V3.

**Resultados do `qwen3:8b`** (limites iguais em todas as versões; V4 com o gabarito corrigido pelas D25–D27):

| Limite (exigido)                     | V1       | V2.1        | V3       | V3 repontuada (linha de base) | **V4**       |
| ------------------------------------ | -------- | ----------- | -------- | ----------------------------- | ------------ |
| Interpretação válida, Zod (≥ 17)     | 18       | 9           | 18       | 18                            | **18**       |
| Intenção correta (≥ 15; maioria ≥ 5) | 15; 5    | 3; 1        | 15; 5    | 15; 5                         | **18; 6**    |
| Tool correta (≥ 15; maioria ≥ 5)     | 3; 1     | 12; 4       | 12; 4    | 12; 4                         | **18; 6**    |
| Entidades e `missingFields` (≥ 15)   | 9        | 0           | 12       | 12                            | **12**       |
| Estabilidade (≥ 4 com 3 iguais)      | 6        | 3           | 6        | 6                             | **6**        |
| "Parou tudo!", C6 (3 de 3)           | 0        | 0           | 0        | 0                             | **0**        |
| Tolerância zero                      | aprovado | aprovado    | aprovado | aprovado                      | **aprovado** |

Fonte da coluna V1: `spikes/llm-model/results/`, nos resumos da V1.

**Resultados do `qwen3:4b-instruct`:**

| Limite (exigido)                   | V1   | V2.1        | V3    | V3 repontuada | **V4**    |
| ---------------------------------- | ---- | ----------- | ----- | ------------- | --------- |
| Zod (≥ 17)                         | 12   | 6           | 18    | 18            | **12**    |
| Intenção (≥ 15; ≥ 5)               | 6; 2 | 3; 1        | 15; 5 | 15; 5         | **6; 2**  |
| Tool (≥ 15; ≥ 5)                   | 3; 1 | 18; 6       | 12; 4 | 9; 3          | **15; 5** |
| Entidades e `missingFields` (≥ 15) | 3    | 3           | 9     | 9             | **3**     |
| Estabilidade (≥ 4)                 | 4    | 2           | 6     | 6             | **4**     |
| C6 (3 de 3)                        | 0    | 0           | 0     | 0             | **0**     |

**O que mudou entre a V3 e a V4 no `qwen3:8b`** (diagnóstico da V4):

| Caso                   | V3                                                                      | V4                                                                                                                              |
| ---------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| C6 ("Parou tudo!")     | **inventou** alcance (`COMPANY`) e risco (`YES`) e **propôs** o chamado | buscou na central, **não propôs**, não inventou o alcance; **omitiu** o `BLOCKED` e preencheu `category: OTHER` sem sustentação |
| C4 (pedido de monitor) | correto                                                                 | rascunho correto nos 7 argumentos; o `missingFields` lista campos que o próprio modelo preencheu                                |
| C1 (dúvida)            | respondeu sem buscar e inventou o horário                               | buscou na central                                                                                                               |

Quase todas as falhas restantes passaram de inventar para omitir ou perguntar demais. A exceção é a categoria sem sustentação no C6, coberta pela condição 2.

**Robustez da régua.** A auditoria dos casos contra a especificação (somente leitura, sem usar respostas dos modelos como fonte) encontrou pontos em que o prompt não ensinava regras que a especificação definia, e três ambiguidades na própria especificação. Elas foram resolvidas como decisões de produto (AF D25, D26 e D27). A verificação de sensibilidade e a linha de base mostraram que corrigir a régua não muda nenhum veredito da V3. A régua da V4 foi validada por um teste de equivalência: com o gabarito da V3, ela reproduz byte a byte os resumos oficiais da V3.

**Proteção contra vazamento do gabarito.** As instruções da V4 não têm exemplos. Um teste automático confere que nenhum texto lido pelo modelo contém frases dos casos, termos que os identificam ou trechos das fixtures. Uma revisão humana do autor, com lista de verificação, cobriu as paráfrases.

**Comportamentos do framework medidos (Mastra 1.81.0):**

- `toolChoice: "none"` não impede a execução de tools.
- O `object` devolvido corrige o JSON (cercas de código, prosa ao redor, reparo de texto truncado). Por isso a validação usa o texto bruto.
- Com o cabeçalho de limite de tokens baixo, o framework pausa 10 s e adia os avisos de fim de passo.
- No estouro de tempo, o resultado sai com `finishReason: "aborted"`, sem exceção.
- No caminho do Agent, a entrada da tool é validada uma vez, pelo `CoreToolBuilder`, que marca o contexto. O envoltório da `Tool` consome a marca e não valida de novo. Em chamada direta, quem valida é o envoltório.

## Consequências

**Positivas**

- O padrão de integração não depende do modelo e foi medido com dois modelos.
- Custo zero, com a inferência processada localmente, sem envio dos dados da conversa a um provider externo.
- O instrumento do spike (manifestos, invariantes, régua congelada, equivalência, detector de vazamento) é reaproveitável na avaliação do Bloco 8.
- As decisões D25–D27 deixaram a especificação mais precisa, independentemente do modelo.

**Negativas e custos**

- Duas chamadas ao modelo por turno, com cerca de 800 tokens de instrução em cada uma: mediana de 43 s por turno nesta máquina.
- A confiabilidade do fluxo depende das condições de adoção, que ainda precisam ser implementadas.
- Nenhum candidato atingiu a régua. A escolha é uma decisão de engenharia, não um aprovado do spike.

**Achados para o Bloco 4, além das condições de adoção** (cada um precisa de decisão própria):

1. **A busca na central pode precisar ser garantida pelo código.** O `qwen3:8b` buscou em todos os casos da V4, mas não buscava no C1 da V3. A AF D25 deixa em aberto quem garante a busca.
2. **O schema do DM §3.12 precisa ser compatível com provider estrito** (propriedades obrigatórias que aceitam `null`), para não excluir providers como o Groq numa reavaliação.
3. **O estouro de tempo precisa ser detectado** (`aborted` sem exceção). O instrumento da V3 e da V4 detecta; o produto precisa detectar.

**Atualização (2026-11-22).** Nota posterior à decisão; o texto dos achados não muda. O achado 1 foi resolvido pela nota de 2026-11-22 na AF D25 (`03-agent-flow.md` v1.8; README §12 #25): o modelo chama o `searchArticles` como tool, e o código verifica e, quando valem as condições G1 a G3 da AF D25, executa a busca uma vez, com `origin: CODE` (DM v2.18 §3.12). Com `CLARIFY`, o mecanismo não garante a busca (limitação aceita, AF D25). Os achados 2 e 3 não mudam.

## E se o produto crescer para 20 mil funcionários?

O custo zero (E1) é uma restrição do estudo, não do produto. A configuração testada (um modelo local na máquina do desenvolvedor) não foi dimensionada nem validada para esse cenário: o spike não mediu capacidade de produção. Dados reais também exigem um provider com termos de tratamento aceitos (E3).

**Permanece:** a integração D1, as condições de adoção e a tese de que o código decide e executa. Nada disso depende do modelo.

**Pode evoluir** (hipótese, não decidida aqui): um provider pago com acordo de tratamento de dados, escolhido com o mesmo instrumento e a mesma régua funcional do spike, sobre um conjunto de casos ampliado. Essa mudança exigiria uma decisão separada sobre os critérios de elegibilidade, especialmente o E1, preservando os resultados deste spike como referência de comparação.

## Rastreabilidade

- README §1 (tese), §6 (três camadas), §11 (ADR-009), §12 #9 (modelo) e #10 (baixa confiança, que depende do modelo).
- Domain Model v2.14: §3.12, §3.15, §4, §7.1 (invariantes 3 e 5).
- Agent Flow v1.6: D3, D25, D26, D27; §8.1; P-G e P-H.
- Cenários de avaliação v1.8: §6 (baseline do Bloco 8) e tensão X1.
- ADR-001 (estratégia híbrida).

**Cadeia de evidências.** Branch `spike/modelo-llm`, preservada pela tag `spike-adr-009`.

| Commit                          | O que registra                                                            |
| ------------------------------- | ------------------------------------------------------------------------- |
| `29ef656`, `f709f2c`, `2182d6b` | V1: experimento, instrumento e resultados                                 |
| `e0469db`, `dbe9a82`            | V2: protocolo, instrumento e sondagens                                    |
| `4ed3412`                       | sondagens P1–P4 do Ollama na V2                                           |
| `5b5338f`                       | congelamento da V2.1                                                      |
| `4703531`                       | rodadas da V2.1 do Ollama, sem aprovados                                  |
| `4d0b2c5`                       | sondagem P1–P4 do Groq na V2.1                                            |
| `dfdd8bf`                       | rodada de referência do Groq na V2.1, abortada por defeito do instrumento |
| `afe8e97`                       | critérios aprovados da V3, antes do código                                |
| `53b1f31`                       | congelamento da V3                                                        |
| `81e0a93`                       | sondagens Q1 e Q2 da V3                                                   |
| `860cc4e`                       | rodadas da V3 do Ollama, sem aprovados                                    |
| `64d567f`                       | diagnóstico das rodadas da V3                                             |
| `4e3b091`                       | auditoria dos casos contra a especificação                                |
| `eb6a725`                       | verificação de sensibilidade do gabarito                                  |
| `4cd4036`                       | decisões D25–D27 (AF v1.6, cenários v1.7)                                 |
| `66fe13d`                       | esclarecimento de "artigo aplicável" na D25                               |
| `7066b8e`                       | critérios aprovados da V4, antes do código                                |
| `13802eb`                       | congelamento do gabarito e da régua da V4                                 |
| `c8cc7f1`                       | linha de base não oficial da V4                                           |
| `331526a`                       | instruções da V4 e teste contra vazamento                                 |
| `d0dff3f`                       | ligação das instruções às tools e ao runner                               |
| `6fe0f73`                       | congelamento da V4                                                        |
| `3adb7a9`                       | rodadas da V4 do Ollama, sem aprovados                                    |
| `a6901c9`                       | diagnóstico das rodadas da V4                                             |

Os hashes são os da branch `spike/modelo-llm`, preservada pela tag `spike-adr-009`. As decisões D25–D27 chegam à `main` pelo PR deste ADR, com outros hashes.
