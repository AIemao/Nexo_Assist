import { productionTicketSelectorDeps } from "../../../../server/conversation/deps";
import { handleTicketSelector } from "../../../../server/conversation/ticket-selector";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Leitura do seletor (F8a-2; ADR-013, nota de 2026-12-05). O refId é o id do DecisionRecord do turno.
export async function GET(request: Request, context: { params: Promise<{ refId: string }> }): Promise<Response> {
  const { refId } = await context.params;
  return handleTicketSelector(request, refId, productionTicketSelectorDeps());
}
