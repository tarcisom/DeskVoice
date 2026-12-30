import { open, type FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import { attendantRecordingCandidates } from "@deskvoice/core";
import { ApiError, failure, serverDeps } from "../../../../../../../../../../server/context";
import { parseByteRange } from "../../../../../../../../../../server/byte-range";
import { requireOrganizationId, requireServiceToken } from "../../../../../../../../../../server/service-auth";
import { requireCallId, requireVoiceOrganization } from "../../../../../../../../../../server/service-voice";

/**
 * O áudio da conversa com o atendente, para o Atendimento Único repassar a quem pode ouvir (quem decide é
 * ele). Serve o MP3 e, se a conversa ainda não foi convertida, o WAV; o tipo da resposta é o do arquivo.
 * Sai em fluxo do disco, com `Range`, que é o que deixa o tocador do navegador avançar. Fora do
 * `handleService` porque a resposta não é JSON; o segredo e os ids são conferidos do mesmo jeito.
 */
export async function GET(request: Request, context: { params: Promise<{ id: string; callId: string }> }): Promise<Response> {
  try {
    const deps = serverDeps();
    requireServiceToken(request, deps.serviceToken);
    const params = await context.params;
    const id = requireOrganizationId(params);
    const callId = requireCallId(params);
    await requireVoiceOrganization(deps.db, id, "call_not_found");
    // O caminho leva a organização: a chamada de outra empresa não está nesta pasta.
    let found: { file: FileHandle; contentType: string } | null = null;
    for (const candidate of attendantRecordingCandidates(deps.recordingsDir, id, callId)) {
      const opened = await open(candidate.file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (opened) {
        found = { file: opened, contentType: candidate.contentType };
        break;
      }
    }
    if (!found) throw new ApiError(404, "recording_not_found", "This call has no recording.");
    const { file, contentType } = found;
    try {
      const { size } = await file.stat();
      const range = parseByteRange(request.headers.get("range"), size);
      const headers = { "content-type": contentType, "accept-ranges": "bytes", "cache-control": "private, no-store" };
      if (range === "unsatisfiable") {
        await file.close();
        return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${size}` } });
      }
      const { start, end } = range ?? { start: 0, end: size - 1 };
      // O fluxo fecha o arquivo ao terminar, ou quando quem ouve desiste no meio.
      return new Response(Readable.toWeb(file.createReadStream({ start, end })) as ReadableStream<Uint8Array>, {
        status: range ? 206 : 200,
        headers: { ...headers, "content-length": String(end - start + 1), ...(range && { "content-range": `bytes ${start}-${end}/${size}` }) },
      });
    } catch (error) {
      await file.close();
      throw error;
    }
  } catch (error) {
    return failure(error);
  }
}
