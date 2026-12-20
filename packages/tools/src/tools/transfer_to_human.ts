import { recordEvent } from "@deskvoice/core";
import { z } from "zod";
import { defineTool } from "../define-tool";
import { TEXT_MAX, tooLong } from "../text-limits";
import { notifyHumans, withCallerContext } from "../notify";

/** O `transfer_target` que manda a ligação para os atendentes do AU, e o `to` gravado em `transfer_started`. */
export const ATTENDANTS_TARGET = "attendants";

const REFUSED_NO_TRANSFER = {
  ok: false,
  message:
    "Nesta ligação não há como transferir para uma pessoa, então a ligação NÃO foi transferida. Diga isso à pessoa com calma e ofereça deixar um recado para a equipe retornar (use notify_human).",
} as const;

const STARTED = { ok: true, message: "Transferência iniciada; o atendente recebeu o seu resumo. Não diga mais nada: a pessoa já está sendo conectada." } as const;

export default defineTool({
  name: "transfer_to_human",
  description:
    "Transfere a ligação para um atendente humano, que recebe o seu resumo e continua de onde você parou. Use quando a pessoa pedir para falar com alguém, quando o assunto fugir do que você pode resolver, ou quando ela estiver irritada ou em situação delicada. NÃO use para tirar uma dúvida sua com a equipe (para isso existe request_approval) nem para deixar um recado (notify_human). Avise a pessoa de que vai transferir ANTES de chamar.",
  inputSchema: z.object({
    reason: z.string().min(1).max(TEXT_MAX.transferReason, tooLong(TEXT_MAX.transferReason)).describe(`Por que a transferência é necessária, em uma frase, com até ${TEXT_MAX.transferReason} caracteres.`),
    summary: z
      .string()
      .min(1)
      .max(TEXT_MAX.transferSummary, tooLong(TEXT_MAX.transferSummary))
      .describe(
        `Resumo para o humano que vai atender: quem é a pessoa, o que ela quer e o que já foi feito ou combinado. Ele não ouviu a conversa. Até ${TEXT_MAX.transferSummary} caracteres.`,
      ),
  }),
  effect: "outside",
  async run(input, ctx) {
    // Sem `transfer_started`: registrar uma transferência que não aconteceu seria falso.
    if (!ctx.telephony.canTransfer) return { ...REFUSED_NO_TRANSFER };
    const agent = await ctx.q.one<{ transfer_to_e164: string | null; transfer_target: string }>("select transfer_to_e164, transfer_target from agents where id = $1", [ctx.agentId]);
    if (agent?.transfer_target === ATTENDANTS_TARGET) {
      // Só a telefonia do Asterisk tem a sala de espera; nos outros canais é como não ter para onde transferir.
      if (!ctx.telephony.transferToAttendants) return { ...REFUSED_NO_TRANSFER };
      await recordEvent(ctx.q, ctx.callId, "transfer_started", { to: ATTENDANTS_TARGET, reason: input.reason, summary: input.summary }, ctx.clock.now());
      const body = await withCallerContext(ctx, `Ligação transferida para os atendentes do Atendimento Único. Motivo: ${input.reason}\n\n${input.summary}`);
      await notifyHumans(ctx, body.panel, { whatsapp: false });
      await ctx.telephony.transferToAttendants();
      return { ...STARTED };
    }
    const to = agent?.transfer_to_e164;
    if (!to) {
      return {
        ok: false,
        message:
          "Não há número de transferência configurado para este agente, então a ligação NÃO foi transferida. Diga à pessoa que não consegue transferir agora e ofereça deixar um recado para a equipe retornar (use notify_human).",
      };
    }
    await recordEvent(ctx.q, ctx.callId, "transfer_started", { to, reason: input.reason, summary: input.summary }, ctx.clock.now());
    // Quem recebe a transferência lê no aviso que o número já ligou. O aviso da transferência é só de painel.
    const body = await withCallerContext(ctx, `Ligação transferida para ${to}. Motivo: ${input.reason}\n\n${input.summary}`);
    await notifyHumans(ctx, body.panel, { whatsapp: false });
    await ctx.telephony.transfer(to);
    return { ...STARTED };
  },
});
