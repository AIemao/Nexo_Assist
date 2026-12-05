// Condições 1 e 3 do ADR-009 no Bloco 4 (F8a-1): contrato como tipos, verificado pelo typecheck
// (npm run typecheck inclui test/**). As linhas com @ts-expect-error falham na checagem se o tipo
// passar a aceitar o valor. Nenhum teste é pulado.
import { describe, expect, expectTypeOf, it } from "vitest";
import type { AcceptDeclaredImpact, CompletenessInput, ComputeCompleteness, DeclaredImpact } from "../src/domain/adoption-conditions";
import type { Interpretation } from "../src/domain/interpretation";

describe("condição 1: completude calculada pelo código", () => {
  it("a entrada não tem missingFields e não aceita a interpretação do modelo", () => {
    expectTypeOf<CompletenessInput>().not.toHaveProperty("missingFields");
    expectTypeOf<Interpretation>().not.toMatchTypeOf<CompletenessInput>();
    expectTypeOf<Parameters<ComputeCompleteness>[0]>().toEqualTypeOf<CompletenessInput>();
    expectTypeOf<string>().not.toMatchTypeOf<CompletenessInput>();
    const check = (_compute: ComputeCompleteness, interpretation: Interpretation) => {
      // @ts-expect-error a interpretação do modelo não é entrada da completude.
      _compute(interpretation);
      // @ts-expect-error o missingFields do modelo não é entrada da completude.
      _compute({ flow: "CREATE_TICKET", collected: {}, missingFields: interpretation.missingFields });
    };
    expect(typeof check).toBe("function");
  });
});

describe("condição 3: impacto só de valor estruturado, tipo nominal", () => {
  it("não aceita string livre, a Interpretation nem um objeto literal com origin INTERPRETATION_STRUCTURED", () => {
    expectTypeOf<string>().not.toMatchTypeOf<DeclaredImpact>();
    expectTypeOf<Interpretation>().not.toMatchTypeOf<DeclaredImpact>();
    expectTypeOf<{ origin: "INTERPRETATION_STRUCTURED"; affectedScope: "SELF" }>().not.toMatchTypeOf<DeclaredImpact>();
    expectTypeOf<Parameters<AcceptDeclaredImpact>[0]>().toEqualTypeOf<DeclaredImpact>();
    const check = (accept: AcceptDeclaredImpact, interpretation: Interpretation) => {
      // @ts-expect-error prosa do modelo não vira impacto.
      accept("o problema afeta só a mim");
      // @ts-expect-error a interpretação inteira não é o valor de impacto.
      accept(interpretation);
      // @ts-expect-error objeto literal não construído pelo caminho nominal do Bloco 5.
      accept({ origin: "INTERPRETATION_STRUCTURED", affectedScope: "SELF" });
    };
    expect(typeof check).toBe("function");
  });
});
