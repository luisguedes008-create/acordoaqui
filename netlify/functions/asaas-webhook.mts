import type { Context, Config } from "@netlify/functions";
import { env, sb, asaas } from "../lib/comum.mts";

// POST /api/asaas/webhook  — eventos de cobrança do Asaas.
// Configure em Asaas > Integrações > Webhooks, com o MESMO token de ASAAS_WEBHOOK_TOKEN.
// Regras: token obrigatório (sem token configurado, recusa tudo), eventos repetidos são ignorados,
// e só damos baixa em cobranças que nós mesmos criamos.

const PAGOS = new Set(["PAYMENT_RECEIVED", "PAYMENT_CONFIRMED"]);
const STATUS_PAGOS = ["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"];
// eventos que podem tirar uma cobrança do estado "paga" (estorno, chargeback): só estes podem rebaixar o status
const REVERSOES = new Set(["PAYMENT_REFUNDED", "PAYMENT_CHARGEBACK_REQUESTED", "PAYMENT_REFUND_IN_PROGRESS"]);

function iguais(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export default async (req: Request, _ctx: Context) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  // trim nos dois lados: espaço ou quebra de linha colados junto com o token não podem derrubar o webhook
  const esperado = (env("ASAAS_WEBHOOK_TOKEN") ?? "").trim();
  const recebido = (req.headers.get("asaas-access-token") ?? "").trim();
  if (!esperado || !iguais(recebido, esperado)) {
    // só os tamanhos (nunca os valores): ajuda a achar token vazio, cortado ou com caractere a mais
    console.error("webhook 401: tamanho recebido", recebido.length, "esperado", esperado.length);
    return new Response("Unauthorized", { status: 401 });
  }

  let evento: any;
  try { evento = await req.json(); } catch { return new Response("Bad request", { status: 400 }); }
  const pay = evento?.payment;
  if (!evento?.id || !evento?.event || !pay?.id) return new Response("Bad request", { status: 400 });

  try {
    // idempotência: se o id do evento já foi registrado, não processa de novo
    const reg = await sb("webhook_eventos", {
      method: "POST",
      headers: { prefer: "return=minimal" },
      body: JSON.stringify({ evento_id: evento.id, tipo: evento.event, payment_id: pay.id }),
    });
    if (reg.status === 409) return new Response("OK", { status: 200 });
    if (!reg.ok) throw new Error("falha ao registrar evento");

    // boletos do lote DDA (emitidos em massa por /api/dda/emitir): referência "dda:<contrato>", tabela lotes_dda
    if (String(pay.externalReference ?? "").startsWith("dda:")) {
      const lr = await sb(`lotes_dda?asaas_payment_id=eq.${encodeURIComponent(pay.id)}&select=id,contrato_id,external_reference,status&limit=1`);
      const lin = (await lr.json())?.[0];
      if (!lin) return new Response("OK", { status: 200 });
      const agora = new Date().toISOString();
      const patchLote = (id: string, campos: Record<string, unknown>, filtro = "") =>
        sb(`lotes_dda?id=eq.${id}${filtro}`, { method: "PATCH", headers: { prefer: "return=minimal" }, body: JSON.stringify({ ...campos, atualizado_em: agora }) });

      if (PAGOS.has(evento.event)) {
        const vr = await asaas(`/payments/${encodeURIComponent(pay.id)}`);
        if (!vr.ok) throw new Error("não foi possível confirmar o pagamento no Asaas");
        const real: any = await vr.json();
        if (!STATUS_PAGOS.includes(real?.status) || String(real?.externalReference ?? "") !== String(lin.external_reference)) {
          console.error("webhook dda: pagamento não confirmado pelo Asaas", pay.id, real?.status);
          return new Response("OK", { status: 200 });
        }
        const up = await patchLote(lin.id, { status: "pago" });
        if (!up.ok) throw new Error("falha ao atualizar lote");
        const ct = await sb(`contratos?id=eq.${lin.contrato_id}`, { method: "PATCH", headers: { prefer: "return=minimal" }, body: JSON.stringify({ status: "pago" }) });
        if (!ct.ok) throw new Error("falha ao dar baixa no contrato");
        // cancela o que ainda estiver aberto para o mesmo contrato: acordos do portal e outros boletos do lote
        try {
          const portal = (await (await sb(`cobrancas_asaas?negociacao_id=eq.${lin.contrato_id}&status=in.(PENDING,OVERDUE)&select=id,asaas_payment_id`)).json()) as any[];
          for (const o of portal ?? []) {
            const d = await asaas(`/payments/${encodeURIComponent(o.asaas_payment_id)}`, { method: "DELETE" });
            if (d.ok) await sb(`cobrancas_asaas?id=eq.${o.id}`, { method: "PATCH", headers: { prefer: "return=minimal" }, body: JSON.stringify({ status: "CANCELED", atualizado_em: agora }) });
          }
          const outros = (await (await sb(`lotes_dda?contrato_id=eq.${lin.contrato_id}&id=neq.${lin.id}&status=eq.emitido&select=id,asaas_payment_id`)).json()) as any[];
          for (const o of outros ?? []) {
            const d = await asaas(`/payments/${encodeURIComponent(o.asaas_payment_id)}`, { method: "DELETE" });
            if (d.ok) await patchLote(o.id, { status: "cancelado" });
          }
        } catch (e) { console.error("webhook dda: não cancelou cobranças irmãs", e instanceof Error ? e.message : e); }
      } else if (evento.event === "PAYMENT_OVERDUE") {
        await patchLote(lin.id, { status: "vencido" }, "&status=eq.emitido");
      } else if (evento.event === "PAYMENT_DELETED") {
        await patchLote(lin.id, { status: "cancelado" }, "&status=in.(emitido,vencido)");
      } else if (REVERSOES.has(evento.event)) {
        console.error("webhook dda: estorno/chargeback no lote", pay.id, evento.event); // revisão manual
      }
      return new Response("OK", { status: 200 });
    }

    // só cobranças criadas por nós
    const cr = await sb(`cobrancas_asaas?asaas_payment_id=eq.${encodeURIComponent(pay.id)}&select=id,negociacao_id&limit=1`);
    const cobranca = (await cr.json())?.[0];
    if (!cobranca) return new Response("OK", { status: 200 });

    let statusFinal: string = String(pay.status ?? "");
    let dataPag: string | null = pay.paymentDate ?? null;
    if (PAGOS.has(evento.event)) {
      // não confiamos só no corpo do webhook: o status real vem do próprio Asaas, e a cobrança tem que ser deste contrato
      const vr = await asaas(`/payments/${encodeURIComponent(pay.id)}`);
      if (!vr.ok) throw new Error("não foi possível confirmar o pagamento no Asaas"); // 500: o Asaas reenvia depois
      const real: any = await vr.json();
      const refOk = !real?.externalReference || String(real.externalReference) === String(cobranca.negociacao_id);
      if (!STATUS_PAGOS.includes(real?.status) || !refOk) {
        console.error("webhook: evento de pagamento não confirmado pelo Asaas", pay.id, real?.status);
        return new Response("OK", { status: 200 });
      }
      statusFinal = real.status;
      dataPag = real.paymentDate ?? real.confirmedDate ?? dataPag;
    }

    // uma cobrança já paga não volta a "vencida"/"pendente" por evento atrasado; só estorno/chargeback mudam isso
    const protegePago = !PAGOS.has(evento.event) && !REVERSOES.has(evento.event) ? "&status=not.in.(RECEIVED,CONFIRMED,RECEIVED_IN_CASH)" : "";
    const up = await sb(`cobrancas_asaas?id=eq.${cobranca.id}${protegePago}`, {
      method: "PATCH", headers: { prefer: "return=minimal" },
      body: JSON.stringify({ status: statusFinal, evento_tipo: evento.event, atualizado_em: new Date().toISOString(), data_pagamento: dataPag }),
    });
    if (!up.ok) throw new Error("falha ao atualizar cobrança");

    if (PAGOS.has(evento.event)) {
      const ct = await sb(`contratos?id=eq.${cobranca.negociacao_id}`, {
        method: "PATCH", headers: { prefer: "return=minimal" }, body: JSON.stringify({ status: "pago" }),
      });
      if (!ct.ok) throw new Error("falha ao dar baixa no contrato");

      // cancela as outras cobranças em aberto do mesmo contrato (evita o cliente pagar Pix e boleto em duplicidade)
      try {
        const out = await sb(`cobrancas_asaas?negociacao_id=eq.${cobranca.negociacao_id}&id=neq.${cobranca.id}&status=in.(PENDING,OVERDUE)&select=id,asaas_payment_id`);
        for (const o of ((await out.json()) ?? []) as any[]) {
          const d = await asaas(`/payments/${encodeURIComponent(o.asaas_payment_id)}`, { method: "DELETE" });
          if (d.ok) await sb(`cobrancas_asaas?id=eq.${o.id}`, { method: "PATCH", headers: { prefer: "return=minimal" }, body: JSON.stringify({ status: "CANCELED", atualizado_em: new Date().toISOString() }) });
        }
        // e o boleto do lote DDA, se este contrato tiver um em aberto
        const dda = await sb(`lotes_dda?contrato_id=eq.${cobranca.negociacao_id}&status=in.(emitido,vencido)&select=id,asaas_payment_id`);
        for (const o of ((await dda.json()) ?? []) as any[]) {
          const d = await asaas(`/payments/${encodeURIComponent(o.asaas_payment_id)}`, { method: "DELETE" });
          if (d.ok) await sb(`lotes_dda?id=eq.${o.id}`, { method: "PATCH", headers: { prefer: "return=minimal" }, body: JSON.stringify({ status: "cancelado", atualizado_em: new Date().toISOString() }) });
        }
      } catch (e) { console.error("webhook: não cancelou cobranças irmãs", e instanceof Error ? e.message : e); }
    }
    return new Response("OK", { status: 200 });
  } catch (e) {
    console.error("webhook: erro", e instanceof Error ? e.message : e);
    // libera o id do evento para o Asaas poder reenviar
    try { await sb(`webhook_eventos?evento_id=eq.${encodeURIComponent(evento.id)}`, { method: "DELETE" }); } catch { /* ignora */ }
    return new Response("Erro", { status: 500 });
  }
};

export const config: Config = { path: "/api/asaas/webhook" };
