// Contrato das condições 1 e 3 do ADR-009 no Bloco 4 (AF D25, nota de 2026-11-22; F8a-1): só tipos e
// assinaturas, sem implementação. O Bloco 5 implementa e valida as duas junto com a coleta. Verificado
// por teste de tipo (test/adoption-conditions.test.ts), sem teste pulado.
import type { MissingField } from "@nexo/contracts";
import type { ImpactAssessmentDraftShape } from "./contracts";
import type { CollectedData, InteractionFlow } from "./conversation";

// Condição 1 (ADR-009 :42): a completude é calculada pelo código, a partir dos dados coletados e
// validados. A entrada não tem missingFields nem nada da interpretação do modelo.
export interface CompletenessInput {
  flow: Extract<InteractionFlow, "CREATE_TICKET" | "UPDATE_TICKET" | "REOPEN_TICKET">;
  collected: Readonly<CollectedData>;
}
export type CompletenessResult = { complete: true } | { complete: false; missing: readonly MissingField[] };
export type ComputeCompleteness = (input: CompletenessInput) => CompletenessResult;

// Condição 3 (ADR-009 :44): o impacto só é usado como valor estruturado de origem compatível com a AF
// D26, nunca reconstruído da prosa do modelo. DeclaredImpact é nominal (branded): só o caminho de
// construção do Bloco 5 o produz; um objeto literal com os mesmos campos não é aceito.
declare const declaredImpactBrand: unique symbol;
export type DeclaredImpact = Readonly<ImpactAssessmentDraftShape> & {
  readonly origin: "INTERPRETATION_STRUCTURED";
  readonly [declaredImpactBrand]: true;
};
export type AcceptDeclaredImpact = (declared: DeclaredImpact) => ImpactAssessmentDraftShape;
