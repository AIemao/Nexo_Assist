# Roteiro manual da interface do chat (F8b)

**Data:** 2026-12-05 · **Bloco:** 4 (F8b do plano do web) · **Quem roda:** o autor, antes do PR da F8b

Verificação manual do que os testes automáticos não cobrem: a interação real no navegador (digitar, clicar, foco, anúncios do leitor de tela), o `router.refresh` do Next, o carregamento sob demanda do seletor, o cancelamento por navegação e o tempo do navegador. Os testes automáticos cobrem a máquina de estados, a interpretação das respostas, o estado do seletor, o carregador do Server Component e a marcação inicial (ADR-013, nota de 2026-12-05).

Não é um cenário de avaliação (§4 de `01-evaluation-scenarios.md`): não alimenta métricas e não substitui as execuções da F9.

## Preparação

- Ticket-service com o seed (`TKT-A1`, `TKT-A2` e `TKT-B1`; cenários §2.1) e o web com o modelo real (`qwen3:8b`, ADR-009).
- Banco do web novo, sem conversa de `EMP-A`.
- Navegador com o DevTools aberto na aba Network.
- Para conferir o banco: qualquer leitor de SQLite no `WEB_DATABASE_URL` do web, só leitura.

## Passos

| # | Passos | Resultado esperado |
| --- | --- | --- |
| 1 | Entrar com `EMP-A` (`ana@nexo.example`), sem conversa aberta | Chat vazio, campo "Mensagem" editável; nenhuma `Conversation` criada no banco |
| 2 | Escrever "Qual é o horário de atendimento do service desk?" e clicar em "Enviar" | A mensagem aparece na hora, marcada "Enviando…"; o botão fica indisponível e o campo só leitura; o indicador mostra "Processando sua mensagem…" com o tempo em segundos; nenhum texto do agent antes da resposta. Na resposta: o texto do agent com o complemento "Ainda não consigo abrir chamados por aqui."; campo limpo e foco de volta nele |
| 3 | Recarregar a página | O histórico volta igual, na mesma ordem |
| 4 | Enviar "Qual o status do meu chamado?" | Resposta "Encontrei 2 chamados seus: …"; a lista do seletor carrega quando aparece na tela (DevTools: um `GET /api/ticket-selectors/…`), com `TKT-A1` e `TKT-A2`, sem botão, link ou ação ao clicar |
| 5 | Enviar "Qual o status do chamado {id de TKT-A1}?" | Resposta "O chamado {id} («…») está aguardando analista." e a linha "Chamado {id}", sem link |
| 6 | Abrir uma segunda aba logada e enviar nas duas ao mesmo tempo | Uma aba recebe o aviso "Ainda estou respondendo a mensagem anterior." e a linha "Confira no histórico se a mensagem foi registrada antes de enviar de novo."; o texto continua no campo; a lista é relida (o histórico mostra o que a outra aba gravou) |
| 7 | Durante um turno, recarregar a página (navegação de documento) | DevTools: o `POST /api/messages` aparece como "(canceled)"; banco: a mensagem do funcionário sem resposta e sem `DecisionRecord`; ao voltar, ela aparece sem resposta, e um envio novo funciona |
| 8 | Parar o ticket-service e pedir "Qual o status do meu chamado?" | A resposta do agent é a de instabilidade ("Não consegui fazer a consulta agora. …"), sem seletor. Com o ticket-service parado depois de uma listagem já respondida, recarregar a página: o seletor mostra "Não foi possível consultar seus chamados agora. Tente novamente em instantes." |
| 9 | Sair noutra aba (logout) e enviar nesta | A página vai para `/login` |
| 10 | Primeiro turno depois de carregar o modelo (cerca de 100 s; ADR-011, medição do R-W4) | Nenhum corte do navegador; a resposta chega normalmente |
| 11 | Leitor de tela (NVDA ou VoiceOver) durante um envio | "Processando sua mensagem…" é anunciado uma vez (o tempo decorrido não é lido a cada segundo); a resposta do agent é anunciada quando chega |
| 12 | Rodar `npm run dev -w apps/web` (com `agentRules: false`) | O log do Next não mostra "Generated AGENTS.md…", e nenhum `apps/web/AGENTS.md` é criado |
| 13 | Depois de alguns turnos com listagem, rolar o histórico até o topo e recarregar a página | DevTools: só os seletores visíveis (e os próximos da área visível) chamam a rota; rolar até os outros dispara as requisições deles, uma vez cada |
| 14 | Enviar uma mensagem e, durante o turno, parar o servidor do web. Depois, religar o servidor e recarregar a página | O aviso de rede de duas linhas ("Não foi possível enviar agora. Verifique a conexão." e "Confira no histórico se a mensagem foi registrada antes de enviar de novo."); a página continua aberta, sem navegação nem página de erro do navegador; o texto continua no campo; nenhum reenvio automático. Depois de religar e recarregar, o histórico mostra o que ficou gravado: a mensagem do funcionário, se a UoW 1 tiver terminado, sem resposta |

## Registro

Para cada passo: aprovado ou reprovado, com observação. Anexe ao PR da F8b os prints relevantes do DevTools (passos 4, 7 e 13).
