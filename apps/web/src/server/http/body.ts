// Leitura do corpo bruto com teto em bytes, antes do JSON.parse (F7c). O .length do JavaScript conta
// unidades UTF-16, não bytes UTF-8: o teto é medido nos bytes recebidos. O handler do Next roda enquanto
// o corpo ainda chega (o corpo é o stream da requisição), então o teto vale também para um corpo que
// passa do limite sem Content-Length.
export type BodyRead = { kind: "ok"; text: string } | { kind: "too_large" } | { kind: "invalid_utf8" };

export async function readBodyText(request: Request, maxBytes: number): Promise<BodyRead> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) return { kind: "too_large" };
  if (request.body === null) return { kind: "ok", text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return { kind: "too_large" };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { kind: "ok", text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { kind: "invalid_utf8" };
  }
}
