import { AFFECTED_SCOPES, COMMITMENT_RISKS, TICKET_CATEGORIES, TICKET_TYPES, WORK_IMPACTS } from "@nexo/contracts";
import { z } from "zod";
import { MESSAGE_ATTACHMENT_KINDS } from "../../domain/conversation";
import { APPLIED_RULE_IDS, EVIDENCE_TYPES, isBlock4Pair, POLICY_OUTCOMES, POLICY_REASON_CODES } from "../../domain/policy";

// Colunas JSON do web, validadas por Zod na gravação e na leitura (plano T4): o Prisma não valida
// o conteúdo de uma coluna Json (lição do ADR-008 sobre escrita fora do Prisma).

// DM §3.5, InteractionContext.collectedData.
export const collectedDataSchema = z.strictObject({
  title: z.string().optional(),
  description: z.string().optional(),
  type: z.enum(TICKET_TYPES).optional(),
  category: z.enum(TICKET_CATEGORIES).optional(),
  impactAssessment: z
    .strictObject({
      affectedScope: z.enum(AFFECTED_SCOPES).optional(),
      workImpact: z.enum(WORK_IMPACTS).optional(),
      commitmentRisk: z.enum(COMMITMENT_RISKS).optional(),
    })
    .optional(),
  additionalInformation: z.string().optional(),
  reason: z.string().optional(),
});

// DM §3.8, Message.attachments: ordem preservada. Regras por tipo do Bloco 4 (DM v2.21; F8a-1): no máximo
// um TICKET e um TICKET_SELECTOR por mensagem, nunca os dois juntos; só a referência, nenhum dado do
// chamado. O refId do TICKET_SELECTOR é conferido contra o decisionRecordId no repositório.
const countOf = (attachments: readonly { kind: string }[], kind: string) => attachments.filter((attachment) => attachment.kind === kind).length;
const attachmentItemsSchema = z.array(
  z.strictObject({
    kind: z.enum(MESSAGE_ATTACHMENT_KINDS),
    refId: z.string().min(1),
  }),
);
export const attachmentsSchema = attachmentItemsSchema
  .refine((attachments) => countOf(attachments, "TICKET") <= 1, { message: "mais de um anexo TICKET" })
  .refine((attachments) => countOf(attachments, "TICKET_SELECTOR") <= 1, { message: "mais de um anexo TICKET_SELECTOR" })
  .refine((attachments) => countOf(attachments, "TICKET") === 0 || countOf(attachments, "TICKET_SELECTOR") === 0, { message: "TICKET e TICKET_SELECTOR juntos" });

// DM §3.12, DecisionRecord: documentos Json validados na gravação e na leitura (plano T4; F7c).
// interpretation: o mesmo schema estrito da fase 2 (src/domain/interpretation.ts), com o intent dentro.
export { interpretationSchema as interpretationDocumentSchema } from "../../domain/interpretation";

// policy: só os pares do Bloco 4 (DM §3.15, v2.20) e IDs do catálogo de appliedRules, sem repetição.
export const policyDocumentSchema = z
  .strictObject({
    outcome: z.enum(POLICY_OUTCOMES),
    reasonCode: z.enum(POLICY_REASON_CODES),
    appliedRules: z.array(z.enum(APPLIED_RULE_IDS)),
  })
  .refine((policy) => isBlock4Pair(policy.outcome, policy.reasonCode), { message: "par fora dos pares do Bloco 4 (DM §3.15)" })
  .refine((policy) => new Set(policy.appliedRules).size === policy.appliedRules.length, { message: "appliedRules repetidos" });

export const evidenceDocumentSchema = z.array(z.strictObject({ type: z.enum(EVIDENCE_TYPES), referenceId: z.string().min(1) }));

// toolExecutions (DM §3.12, PW-21): a forma exata do registro da F7a e da F7b.
export const toolExecutionsDocumentSchema = z.array(
  z.strictObject({
    sequence: z.number().int().min(0),
    stepIndex: z.number().int().min(0),
    name: z.string().min(1),
    status: z.enum(["SUCCESS", "FAILED"]),
    durationMs: z.number().min(0),
    origin: z.enum(["MODEL", "CODE"]),
    args: z.json(),
    result: z.json().optional(),
  }),
);
