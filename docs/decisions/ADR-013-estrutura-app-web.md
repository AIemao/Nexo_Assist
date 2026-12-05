# ADR-013 — Estrutura do app web: App Router, Route Handlers como BFF e Mastra no mesmo processo

- **Status:** Aceito em 2026-11-21
- **Data:** 2026-11-21
- **Bloco:** 4 (parte web das fatias 1 e 2)

Como o app web se organiza no Next.js, onde roda o agent Mastra e o que o funcionário vê enquanto o turno é processado?

## Contexto

- **`apps/web` reúne UI, BFF, agent e conhecimento.** São duas aplicações executáveis: o web (Next.js) e o ticket-service (ADR-002; README §5).
- **O BFF são os Route Handlers.** O diagrama da visão geral põe "Route Handlers · Auth · Conversas · Estado" dentro do web (README §5).
- **O agent roda só no servidor.** Credenciais do provedor nunca chegam ao navegador (README §5, Princípios; ADR-002).
- **O LLM interpreta e propõe; o código decide e executa** (README §1; ADR-001). Pela integração D1, a interpretação sai de uma segunda chamada e só vale depois de validada pelo código (ADR-009, decisão 2 e condição 2).
- **O web usa Prisma e `better-sqlite3`** (ADR-011). Os riscos de empacotar o módulo nativo e o cliente gerado no servidor do Next.js estão registrados no ADR-011 ("Riscos a validar na implementação").
- As versões do Next.js, do React e do `@mastra/core` estão aprovadas (README §5, "Versões das dependências").

## Decisão

Decisão do autor (2026-11-21).

**Roteamento.** Next.js com **App Router**.

**BFF.** **Route Handlers**, como no diagrama do README §5.

**Agent.**

- O agent Mastra roda **no mesmo processo do Next.js**, num módulo só do servidor, chamado pelo Route Handler.
- **Sem servidor Mastra separado** (ADR-002: duas aplicações executáveis).

**Fronteira do servidor.** Módulos que importam Prisma, `better-sqlite3` ou Mastra **nunca** entram no grafo dos componentes do cliente.

**O que o funcionário vê durante o turno.**

- **Nenhum texto do modelo** chega ao funcionário antes da decisão do código (README §1; ADR-009, D1).
- **No Bloco 4**, a interface mostra só um indicador de processamento.
- **Um eventual streaming no Bloco 6** é só do conteúdo final já aprovado pela política, nunca dos tokens do modelo.

**Atualização (2026-11-22, F2 do plano do web).** Nota posterior à decisão; o texto acima não muda. Decisão do autor no plano do web (T2), implementada na F2:

- **Mecanismo da fronteira do servidor.**
  - **Proteção principal:** um teste (Vitest) percorre os arquivos com `"use client"` em `apps/web/src/`, segue os imports transitivos, resolvendo os caminhos relativos e os aliases do `tsconfig`, e falha se alcançar `src/server/**`, `src/generated/**`, `@prisma/*`, `prisma`, `better-sqlite3` ou `@mastra/*`. A leitura dos imports é textual, sem a API do compilador. Fixtures fora de `src/` provam que o teste acusa o import direto, por intermediário, por alias e de pacote, e aceita o componente limpo.
  - **Complemento:** o smoke do web procura `PrismaClient`, `better-sqlite3` e `@mastra` no bundle do cliente (`.next/static`) depois do `next build`.
  - Convenção: todo módulo que importa Prisma, `better-sqlite3`, Mastra ou o cliente gerado fica em `src/server/`.
- **Mastra no servidor do Next (R-W9).** O `@mastra/core` 1.81.0 carrega e constrói um `Agent` (modelo `ollama/qwen3:8b` pelo model router com `url`) dentro do servidor do Next.js 16.4.6 depois do `next build`, sem configuração extra e sem requisição ao Ollama. Evidência: o `GET /api/health` do smoke responde `agent: "loaded"`. Validado no Windows e na CI (`ubuntu-latest`), no PR da F2.

**Atualização (2026-11-30, F7c do plano do web).** Nota posterior à decisão; o texto acima não muda. Decisão do autor na F7c: contrato do `POST /api/messages`, o Route Handler do turno do funcionário (`apps/web/src/app/api/messages/route.ts`, `runtime` `nodejs`).

- **Pedido:** corpo JSON `{ "content": string }`, objeto estrito (campo extra é 400). Sessão pelo cookie do ADR-012.
- **Limites:**
  - `Content-Length` acima de 64 KiB → 413 sem ler o corpo; sem o cabeçalho, ou com ele subdeclarado, a leitura em stream conta os bytes e para no teto (413);
  - UTF-8 inválido (`TextDecoder` com `fatal`), JSON inválido ou formato fora do contrato → 400;
  - `content` vazio depois de `trim()` → 400; acima de 4000 code points → 400; o texto gravado é o original;
  - campo `attachments` → 400 "anexos ainda não são suportados".
- **Ordem e status:**
  - sessão inválida → 401;
  - turno em andamento para o mesmo funcionário → 409, antes de qualquer gravação (registro em memória do processo, separado do lock da Unit of Work);
  - conversa que não está `AI_ACTIVE` → 409, sem gravar a mensagem;
  - falha de persistência ou erro inesperado → 500; conexão do banco marcada como indisponível (ADR-011, nota de 2026-11-30) → 503;
  - 200: `{ conversationId, employeeMessage: { id, createdAt }, agentMessage: { id, content, createdAt } }`. O turno com falha também responde 200, com o texto fixo de falha.
  - Respostas de erro levam só `{ message }`. O registro de erro usa o contexto `messages` e leva só metadados (tipo do erro, passo e status), nunca conteúdo.
- **Transações:**
  - **UoW 1:** obter ou criar a conversa e anexar a mensagem do funcionário, na mesma transação; nova tentativa da UoW inteira só em P2002 (índice único);
  - **leitura do histórico** numa UoW própria;
  - **turno** sem nenhuma escrita, com o `request.signal`: o cancelamento (cliente desconectado) não grava nada depois, e a mensagem do funcionário fica abandonada;
  - **UoW 2:** `DecisionRecord` e mensagem do agent (com `decisionRecordId`) na mesma transação; no turno com falha, só a mensagem do agent com texto fixo. Roda sem o sinal da requisição. **A UoW 2 não altera a `Conversation` nesta fatia:** `flow`, `stage` e `ConversationTicket` entram na F8.
  - Sem nova tentativa em P1008 ou `SQLITE_BUSY`: falha limpa, 500.
- **Tempo do turno:** o `requestTimeout` do servidor HTTP do Node limita a recepção da requisição, não a execução do handler; um turno longo não é cortado pelo servidor. O risco de tempo fica no cliente e num eventual proxy (ADR-011, nota de 2026-11-30, correção do R-W4).

**Atualização (2026-12-04, F8a do plano do web).** Nota posterior à decisão; o texto acima não muda. Decisões do autor (2026-12-04) sobre o `POST /api/messages`:

- **Anexos na resposta:** `agentMessage` ganha `attachments: [{ kind, refId }]`, sempre presente (`[]` quando não há). Só acrescenta campos. Os anexos são referências, sem dado do chamado: `TICKET_SELECTOR` com o id do `DecisionRecord` do turno e `TICKET` com o `ticketId` (DM v2.21 §3.8).
- **UoW 2 altera a `Conversation`:** a partir da F8a, a UoW 2 grava o `DecisionRecord`, a mensagem com os anexos e o contexto da conversa na mesma transação, com uma atualização condicional (só com a conversa em `AI_ACTIVE`). Se a atualização não afetar a conversa esperada, nada é gravado e a rota responde **409** com `{ message }` ("Esta conversa não está mais com o assistente."), sem detalhes internos. Numa nova tentativa permitida (P2002), id, política, anexos e mensagem são recalculados do zero. O turno com falha continua só com a mensagem de texto fixo, sem tocar a conversa.

**Atualização (2026-12-05, F8a-2 do plano do web).** Nota posterior à decisão; as notas acima não mudam. Decisões do autor (2026-12-05):

- **`GET /api/ticket-selectors/{refId}`** (`apps/web/src/app/api/ticket-selectors/[refId]/route.ts`, `runtime` `nodejs`, `dynamic` `force-dynamic`): dados atuais dos chamados do anexo `TICKET_SELECTOR` (DM §3.8; PW-22).
  - **Entrada:** o `refId` (id do `DecisionRecord` do turno) no caminho. A identidade vem sempre da sessão; nenhum cabeçalho ou parâmetro do navegador muda o ator.
  - **Ordem:** valida a sessão; abre uma Unit of Work só de leitura; localiza e valida a mensagem, o `DecisionRecord`, a conversa e a allowlist; encerra a Unit of Work; chama o `listMyTickets` (retry da PW-12); filtra pela allowlist e responde. A transação do SQLite nunca fica aberta enquanto a rota espera o ticket-service.
  - **Verificação:** existe a mensagem do agent com `decisionRecordId` = `refId`, com um anexo `TICKET_SELECTOR` com esse `refId`; a conversa da mensagem é a do `DecisionRecord` e pertence ao funcionário da sessão, em qualquer status. Uma verificação que falha responde 404 sem chamar o ticket-service.
  - **Allowlist:** a `evidence` `TICKET` do `DecisionRecord`, na ordem gravada, única fonte dos itens. A saída segue essa ordem; um item da listagem fora dela nunca aparece; um chamado da allowlist que saiu da listagem é omitido. Seletor sem nenhuma `evidence` `TICKET` é inconsistência interna (500), sem buscar a listagem.
  - **Saída 200:** `{ tickets: [...] }`, só com os campos do resumo do contrato HTTP §8.2. Nenhuma escrita: não grava `VIEWED`, não associa chamado e não chama o modelo.
  - **Status**, com `{ message }` nas respostas de erro e `Cache-Control: private, no-store` em todas as respostas: 401 (sessão inválida); 404 idêntico, sem eco do `refId` (`refId` inexistente, de outra conversa, de outro funcionário, ou mensagem sem o seletor); 503 (ticket-service indisponível depois do retry); 500 (resposta rejeitada, fora do contrato ou inconsistência interna); 503 (banco indisponível). O registro de erro usa o contexto `selectors`, só com os campos permitidos.
- **Classificador do P2002 na UoW 2 do `POST /api/messages`** (complementa a política de nova tentativa da nota de 2026-11-30): a UoW 2 só repete a Unit of Work inteira, com o mesmo limite de tentativas, num P2002 com `modelName` `Message` e os campos da restrição exatamente `conversationId` e `position` (metadados do adapter: `meta.modelName` e `meta.driverAdapterError.cause.constraint.fields`). P2002 em `ConversationTicket`, `ConversationTicketInteraction`, `DecisionRecord` ou `Message.decisionRecordId` é defeito; metadados ausentes, desconhecidos ou reconhecidos só em parte também não justificam nova tentativa: 500 e registro. O instante do turno é calculado uma vez, antes das tentativas, e é o mesmo no `DecisionRecord`, na mensagem, no `linkedAt` e no `VIEWED`. A UoW 1 continua com a política da nota de 2026-11-30.

**Atualização (2026-12-05, F8b do plano do web).** Nota posterior à decisão; as notas acima não mudam. Decisões do autor (2026-12-05) sobre a interface do chat:

- **Página do chat** (`apps/web/src/app/page.tsx`, Server Component): a conversa é a não encerrada do funcionário da sessão (DM §3.5, invariante 17); a página nunca cria conversa. Sessão ausente ou inválida → `redirect("/login")`.
- **Leitura por Server Component, sem rota GET pública** (`apps/web/src/server/conversation/chat-view.ts`): uma Unit of Work só de leitura. Ao cliente vão só a projeção `MessageView` (`id`, tipo do autor, `content`, `createdAt` e `attachments` com `kind` e `refId`) e o `canSend` (`true` sem conversa ou com conversa `AI_ACTIVE`). Nada do `DecisionRecord`, do `conversationId`, do `decisionRecordId` nem do `employeeId`. A leitura nunca lança erro para a página: devolve `READY` ou `UNAVAILABLE` (falha do banco na sessão ou nas mensagens, registrada no contexto `messages`, passos `PAGE_SESSION` e `PAGE_READ`), sempre com um `snapshotId` novo, para o cliente saber que uma releitura chegou mesmo sem mudança nas mensagens. As mensagens `T_FALHA` e as abandonadas aparecem na tela e continuam fora do histórico do modelo (F7c).
- **Envio** (`apps/web/src/components/chat/`; lógica pura em `apps/web/src/domain/chat.ts`): `POST /api/messages` sem tempo limite próprio no cliente (o turno leva até cerca de 180 s) e sem nova tentativa automática. A mensagem do funcionário aparece na hora como pendente; o campo fica `readOnly` e o botão indisponível durante o envio; nenhum texto do agent antes da resposta; o indicador tem `role="status"` e o tempo decorrido fora da região viva. No 200, os registros definitivos entram sem releitura. 400 e 413 descartam a pendente; 401 volta ao login. A requisição é abortada quando o componente desmonta.
- **Reconciliação por releitura, sem heurística de conteúdo:** nos resultados incertos com resposta HTTP (os três 409, 500, 503 e o 200 ilegível), o cliente relê o Server Component (`router.refresh`). A pendente sai sempre, a lista relida é a fonte da verdade, o texto fica no campo, e o aviso mostra o `{ message }` do servidor com a linha "Confira no histórico se a mensagem foi registrada antes de enviar de novo.". Nada tenta descobrir se uma mensagem relida é a pendente: sem um identificador da requisição no contrato, nada prova a correspondência. Uma releitura `UNAVAILABLE` mantém a última lista e deixa o envio indisponível; a leitura boa seguinte tira do aviso só a linha de histórico não atualizado.
- **Falha de rede (sem resposta HTTP): sem releitura automática.** No Next 16.4.6, quando o fetch do payload RSC falha por rede, o `fetchServerResponse` devolve a URL (`client/components/router-reducer/fetch-server-response.js:199-230`) e o `router.refresh()` termina numa navegação de documento inteiro (`client/components/render-tree.js:1093-1101` e `:956-968`; o desvio offline só existe com `experimental.useOffline`, desligado por padrão). Com o servidor inacessível, isso recarregaria a página e perderia o texto digitado. Por isso, numa falha de rede, a pendente sai, o texto fica no campo, o envio volta conforme `canSend`, e o aviso tem duas linhas: "Não foi possível enviar agora. Verifique a conexão." e a linha de conferência. Uma guarda síncrona impede um segundo envio enquanto houver requisição em andamento.
- **Seletor lido pelo cliente, sob demanda:** o anexo `TICKET_SELECTOR` chama `GET /api/ticket-selectors/{refId}` (`cache: "no-store"`) só quando se aproxima da área visível (`IntersectionObserver`; sem ele, na hora), uma vez por montagem. A lista é só informativa, sem escolha pela interface (Bloco 6). O anexo `TICKET` mostra só a referência ("Chamado {refId}"), sem buscar dados.
- **`agentRules: false`** no `apps/web/next.config.ts` (Next 16.4.6): o `next dev` não gera nem mantém o `AGENTS.md`.
- **Testes sem dependência nova:** funções puras, o carregador com o banco de teste e a marcação inicial por `react-dom/server`; a interação real fica no roteiro manual (`docs/evaluation/roteiro-manual-f8b.md`).

## Alternativas consideradas

### A. Pages Router

O roteador anterior do Next.js, com API Routes no lugar dos Route Handlers. Rejeitada: os Route Handlers do diagrama do README §5 pertencem ao App Router, e adotar o Pages Router mudaria a peça que a arquitetura já nomeia como BFF.

### B. Servidor Mastra separado

O agent num processo próprio, chamado pelo web pela rede. Rejeitada: cria uma terceira aplicação executável, contra o ADR-002 (duas aplicações executáveis).

### C. Streaming dos tokens do modelo

Mostrar o texto do modelo enquanto ele é gerado. Rejeitada: o texto chegaria ao funcionário antes de o código validar a interpretação e aplicar a política (ADR-009, D1 e condição 2), contra a tese de que o código decide (README §1; ADR-001). Uma resposta depois recusada pela política já teria sido lida.

## Consequências

**Positivas**
- O BFF fica na peça que a arquitetura já descreve (README §5).
- Duas aplicações executáveis, como no ADR-002; nenhum salto de rede entre o BFF e o agent.
- Prisma, `better-sqlite3`, Mastra e as credenciais do provedor ficam fora do navegador.
- O funcionário só vê o que a política aprovou.

**Negativas e custos**
- Com a latência medida no spike (mediana de cerca de 43 s por turno, ADR-009, condição 5), o funcionário espera o turno inteiro vendo só o indicador de processamento.
- O agent divide o processo com o servidor do Next.js: uma falha ou um travamento no agent atinge o mesmo processo que atende a UI e o BFF.
- O mecanismo que impede os módulos do servidor de entrar no grafo do cliente não é decidido aqui e fica para o plano do web.
- Os riscos de empacotamento do ADR-011 (`better-sqlite3` e cliente Prisma no build do Next.js) continuam a validar.

## E se o produto crescer para 20 mil funcionários?

**Permanece:** nenhum texto do modelo antes da decisão do código; módulos do servidor fora do cliente; o BFF como única porta do web para o ticket-service.

**Pode evoluir** (hipótese futura, não decidida por este ADR): o processamento do agent com workers e filas, já registrado como hipótese no ADR-002. Nesse caso o agent sairia do processo do Next.js, e esta decisão seria revista.

## Rastreabilidade

- README §1 (tese), §5 (visão geral, princípios, stack e versões) e §8 (credenciais fora do navegador).
- ADR-001 (estratégia híbrida), ADR-002 (duas aplicações; hipótese de workers e filas), ADR-009 (integração D1; condições 2 e 5; versão do Mastra) e ADR-011 (persistência do web; riscos de empacotamento).
- ADR-012 (sessão) e Domain Model v2.20 §3.15 (pares do Bloco 4), na nota de 2026-11-30.
