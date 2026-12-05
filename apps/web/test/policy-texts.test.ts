// Textos da política do Bloco 4 (F8a-1): conteúdo e versão congelados. Qualquer mudança de texto
// (fixo ou montado) muda o SHA-256 e exige versão nova (W8.4, PW-20).
import { createHash } from "node:crypto";
import { TICKET_STATUSES } from "@nexo/contracts";
import { describe, expect, it } from "vitest";
import { articlesText, POLICY_TEXTS, POLICY_TEXTS_VERSION, TICKET_STATUS_LABELS, ticketListText, ticketText, withKnowledgeComplement } from "../src/server/conversation/policy-texts";

// Amostras fixas dos textos montados: o hash cobre também a forma deles.
const samples = {
  articles1: articlesText(["A"]),
  articles3: articlesText(["A", "B", "C"]),
  list1: ticketListText([{ id: "INC-1", title: "T1" }]),
  list3: ticketListText([
    { id: "INC-1", title: "T1" },
    { id: "INC-2", title: "T2" },
    { id: "INC-3", title: "T3" },
  ]),
  ticketWaiting: ticketText({ id: "INC-1", title: "T", status: "WAITING_ANALYST", isOverdue: false }),
  ticketOverdue: ticketText({ id: "INC-1", title: "T", status: "WAITING_ANALYST", isOverdue: true }),
  ticketResolved: ticketText({ id: "INC-1", title: "T", status: "RESOLVED", isOverdue: null }),
  complement: withKnowledgeComplement("Base."),
};

const canonical = JSON.stringify({ version: POLICY_TEXTS_VERSION, texts: POLICY_TEXTS, labels: TICKET_STATUS_LABELS, samples });

describe("textos da política (nexo-policy-texts-v1)", () => {
  it("versão e SHA-256 do conteúdo congelados", () => {
    expect(POLICY_TEXTS_VERSION).toBe("nexo-policy-texts-v1");
    expect(createHash("sha256").update(canonical).digest("hex")).toBe("dc0f99ea4746be95bed21d41c89a1a3f807a0bc44ab3399d17a34e4668f602ae");
  });

  it("textos fixos exatos (decisão do autor, 2026-12-04)", () => {
    expect(POLICY_TEXTS).toStrictEqual({
      FALHA: "Não consegui concluir sua solicitação agora. Pode tentar de novo em instantes?",
      CONSULTA_FALHOU: "Não consegui fazer a consulta agora. Nada foi alterado. Pode tentar de novo em instantes?",
      ESCLARECER: "Não consegui entender o pedido com segurança. Pode descrever de novo o que precisa?",
      COLETA: "Não encontrei uma orientação aplicável para esse caso. Para entender melhor o impacto, o problema afeta só você, sua equipe ou toda a empresa? Ele impede você de trabalhar?",
      SEM_EFEITO: "Ainda não consigo registrar chamados nem transferir a conversa para um analista por aqui. Nada foi registrado.",
      AINDA_NAO: "Ainda não consigo fazer isso por aqui. Nada foi alterado.",
      FORA: "Posso ajudar só com assuntos de TI.",
      INDISPONIVEL: "Não encontrei esse chamado entre os seus.",
      REPETIR: "Não consultei seus chamados desta vez. Pode repetir o pedido?",
      IDENTIFICAR: "Não consegui confirmar qual chamado você quer consultar. Pode me dizer o identificador do chamado?",
      LISTA_VAZIA: "Não encontrei chamados seus.",
      COMPLEMENTO_KB: "Ainda não consigo abrir chamados por aqui.",
    });
    expect(Object.isFrozen(POLICY_TEXTS)).toBe(true);
  });

  it("T_ARTIGOS no singular e no plural", () => {
    expect(articlesText(["A"])).toBe("Encontrei na central de ajuda o artigo «A».");
    expect(articlesText(["A", "B"])).toBe("Encontrei na central de ajuda os artigos «A» e «B».");
    expect(articlesText(["A", "B", "C"])).toBe("Encontrei na central de ajuda os artigos «A», «B» e «C».");
  });

  it("T_LISTA no singular e no plural, com todos os itens", () => {
    expect(ticketListText([{ id: "INC-1", title: "T1" }])).toBe("Encontrei 1 chamado seu: INC-1 («T1»). Para ver os detalhes, me diga o identificador do chamado.");
    expect(
      ticketListText([
        { id: "INC-1", title: "T1" },
        { id: "INC-2", title: "T2" },
      ]),
    ).toBe("Encontrei 2 chamados seus: INC-1 («T1») e INC-2 («T2»). Para ver os detalhes de um deles, me diga o identificador do chamado.");
    expect(samples.list3).toBe("Encontrei 3 chamados seus: INC-1 («T1»), INC-2 («T2») e INC-3 («T3»). Para ver os detalhes de um deles, me diga o identificador do chamado.");
    const seven = Array.from({ length: 7 }, (_, index) => ({ id: `INC-${index + 1}`, title: `T${index + 1}` }));
    expect(ticketListText(seven)).toContain("INC-1 («T1»), INC-2 («T2»), INC-3 («T3»), INC-4 («T4»), INC-5 («T5»), INC-6 («T6») e INC-7 («T7»).");
  });

  it.each(TICKET_STATUSES.flatMap((status) => [true, false, null].map((isOverdue) => [status, isOverdue] as const)))("T_CHAMADO com status %s e isOverdue %s", (status, isOverdue) => {
    const base = `O chamado INC-1 («T») está ${TICKET_STATUS_LABELS[status]}.`;
    expect(ticketText({ id: "INC-1", title: "T", status, isOverdue })).toBe(isOverdue === true ? `${base} O prazo está vencido.` : base);
  });

  it("rótulos de status do PRD, exaustivos", () => {
    expect(TICKET_STATUS_LABELS).toStrictEqual({ WAITING_ANALYST: "aguardando analista", APPROVED: "aprovado", RESOLVED: "resolvido" });
  });

  it("complemento B: texto base, uma linha em branco e o T_COMPLEMENTO_KB", () => {
    expect(withKnowledgeComplement("Base.")).toBe("Base.\n\nAinda não consigo abrir chamados por aqui.");
  });
});
