import { AFFECTED_SCOPES, COMMITMENT_RISKS, MISSING_FIELDS, TICKET_CATEGORIES, WORK_IMPACTS } from "@nexo/contracts";
import { z } from "zod";

// Catálogos da interpretação do turno (DM v2.19 §3.12, DecisionRecord.interpretation). Valores e ordem
// dos tipos do DM e do response_format da fase 2 na referência da V4 (test/baseline/v4/projection.json).
// O intent fica dentro do documento interpretation do DecisionRecord (F7c), sem coluna nem enum do
// Prisma: o Zod valida o documento na gravação e na leitura.

// DM §3.12, `type Intent`.
export const INTENTS = [
  "ANSWER_KB",
  "LIST_MY_TICKETS",
  "VIEW_TICKET",
  "CREATE_TICKET",
  "UPDATE_TICKET",
  "REOPEN_TICKET",
  "HANDOFF",
  "CLOSE_CONVERSATION",
  "OUT_OF_SCOPE",
  "CLARIFY",
] as const;
export type Intent = (typeof INTENTS)[number];

// DM §3.12, `interpretation.confidence`: sinal auxiliar, não probabilidade.
export const CONFIDENCES = ["LOW", "MEDIUM", "HIGH"] as const;
export type Confidence = (typeof CONFIDENCES)[number];

// Saída estruturada da fase 2 (DM §3.12, interpretation): a estrutura do response_format da referência,
// com os catálogos do @nexo/contracts e do web. A F7b valida a fase 2 com ele; a F7c, o documento
// interpretation gravado.
export const interpretationSchema = z.strictObject({
  intent: z.enum(INTENTS),
  confidence: z.enum(CONFIDENCES),
  entities: z.strictObject({
    problem: z.string().optional(),
    category: z.enum(TICKET_CATEGORIES).optional(),
    operatingSystem: z.string().optional(),
    impact: z
      .strictObject({
        affectedScope: z.enum(AFFECTED_SCOPES).optional(),
        workImpact: z.enum(WORK_IMPACTS).optional(),
        commitmentRisk: z.enum(COMMITMENT_RISKS).optional(),
      })
      .optional(),
  }),
  missingFields: z.array(z.enum(MISSING_FIELDS)),
});

export type Interpretation = z.infer<typeof interpretationSchema>;
