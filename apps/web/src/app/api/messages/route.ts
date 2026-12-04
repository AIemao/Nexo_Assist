import { productionPostMessageDeps } from "../../../server/conversation/deps";
import { handlePostMessage } from "../../../server/conversation/post-message";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
  return handlePostMessage(request, productionPostMessageDeps());
}
