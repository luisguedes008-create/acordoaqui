import type { Context, Config } from "@netlify/functions";
import { env, json, sb, asaas, sleep, hojeBrasilia } from "../lib/comum.mts";

// POST /api/dda/emitir  — emite, em partes pequenas, os boletos de um lote da tabela lotes_dda (cobrança em massa para o DDA).
// GET  /api/dda/emitir?lote=...  — resumo do lote por status.
// Uso interno: exige o cabeçalho x-admin-token igual à variável DDA_ADMIN_TOKEN (mín. 32 caracteres). Sem a variável, recusa tudo.
// Cada boleto leva externalReference "dda:<id do contrato>", que é o que separa estes boletos dos acordos feitos no portal.

const MAX_POR_CHAMADA = 20;
// a função da Netlify é encerrada em ~10 s: pára de começar boletos novos depois de 6 s e devolve o resto para a fila
const TEMPO_MAX_MS = 6000;

function iguais(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const dataBr = (iso: string) => iso.split("-").reverse().join("/");

export default async (req: Request, _ctx: Context) => {
  const esperado = (env("DDA_ADMIN_TOKEN") ?? "").trim();
  const recebido = (req.headers.get("x-admin-token") ?? "").trim();
  if (esperado.length < 32 || !iguais(recebido, esperado)) return new Response("Unauthorized", { status: 401 });

  try {
    const url = new URL(req.url);

    // ---------- resumo ----------
    if (req.method === "GET") {
      const lote = url.searchParams.get("lote") ?? "";
      if (!/^[A-Za-z0-9_-]{3,60}$/.test(lote)) return json({ erro: "lote inválido" }, 400);
      const r = await sb(`lotes_dda?lote=eq.${encodeURIComponent(lote)}&select=status,valor_boleto&limit=20000`);
      if (!r.ok) return json({ erro: "falha ao ler lote" }, 500);
      const linhas = (await r.json()) as any[];
      const resumo: Record<string, { n: number; valor: number }> = {};
      for (const l of linhas) {
        const s = (resumo[l.status] ??= { n: 0, valor: 0 });
        s.n++; s.valor = Math.round((s.valor + Number(l.valor_boleto)) * 100) / 100;
      }
      return json({ lote, total: linhas.length, resumo });
    }

    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

    let corpo: any = {};
    try { corpo = await req.json(); } catch { /* corpo vazio */ }
    const lote = String(corpo?.lote ?? "");
    if (!/^[A-Za-z0-9_-]{3,60}$/.test(lote)) return json({ erro: "lote inválido" }, 400);
    const limite = Math.min(Math.max(parseInt(corpo?.limite ?? "10", 10) || 10, 1), MAX_POR_CHAMADA);

    // produção: nunca emitir boleto real apontando para o sandbox por esquecimento
    const base = env("ASAAS_API_URL") ?? "";
    if (!base || base.includes("sandbox")) return json({ erro: "ASAAS_API_URL não aponta para produção" }, 409);

    // linhas "emitindo" há mais de 2 min ficaram presas (função encerrada no meio): voltam para a fila.
    // Não há risco de duplicar: antes de criar o boleto, a função procura no Asaas um já criado com a mesma referência.
    const preso = new Date(Date.now() - 2 * 60000).toISOString();
    await sb(`lotes_dda?lote=eq.${encodeURIComponent(lote)}&status=eq.emitindo&atualizado_em=lt.${encodeURIComponent(preso)}`, {
      method: "PATCH", headers: { prefer: "return=minimal" }, body: JSON.stringify({ status: "preparado" }),
    });

    // separa as próximas linhas do lote e "reserva" (preparado -> emitindo) de forma atômica, para duas chamadas simultâneas não emitirem o mesmo boleto
    const sel = await sb(`lotes_dda?lote=eq.${encodeURIComponent(lote)}&status=eq.preparado&select=id&order=criado_em.asc,id.asc&limit=${limite}`);
    if (!sel.ok) return json({ erro: "falha ao ler lote" }, 500);
    const ids = ((await sel.json()) as any[]).map((x) => x.id);
    if (ids.length === 0) return json({ emitidos: 0, erros: 0, ignorados: 0, restantes: 0 });

    const res = await sb(`lotes_dda?id=in.(${ids.join(",")})&status=eq.preparado`, {
      method: "PATCH", headers: { prefer: "return=representation" },
      body: JSON.stringify({ status: "emitindo", atualizado_em: new Date().toISOString() }),
    });
    if (!res.ok) return json({ erro: "falha ao reservar linhas" }, 500);
    const linhas = (await res.json()) as any[];

    const inicio = Date.now();
    let emitidos = 0, erros = 0, ignorados = 0;
    const falhas: { id: string; erro: string }[] = [];
    const marcar = (id: string, campos: Record<string, unknown>) =>
      sb(`lotes_dda?id=eq.${id}`, { method: "PATCH", headers: { prefer: "return=minimal" }, body: JSON.stringify({ ...campos, atualizado_em: new Date().toISOString() }) });

    for (const l of linhas) {
      // sem tempo: devolve a linha para a fila
      if (Date.now() - inicio > TEMPO_MAX_MS) { await marcar(l.id, { status: "preparado" }); continue; }
      try {
        // o contrato precisa continuar pendente e sem pagamento no portal
        const ct = await (await sb(`contratos?id=eq.${l.contrato_id}&select=status`)).json();
        const pg = await (await sb(`cobrancas_asaas?negociacao_id=eq.${l.contrato_id}&status=in.(RECEIVED,CONFIRMED)&select=id&limit=1`)).json();
        if (ct?.[0]?.status !== "pendente" || pg?.length) { await marcar(l.id, { status: "ignorado", erro: "contrato não está mais pendente" }); ignorados++; continue; }
        if (l.vencimento < hojeBrasilia()) { await marcar(l.id, { status: "ignorado", erro: "vencimento já passou" }); ignorados++; continue; }

        // cliente no Asaas (reaproveita pelo CPF); notificações do Asaas desligadas: o aviso é só o DDA
        const b = await (await asaas(`/customers?cpfCnpj=${l.cpf}`)).json();
        let customerId: string | undefined = b?.data?.[0]?.id;
        if (!customerId) {
          const cr = await asaas("/customers", { method: "POST", body: JSON.stringify({ name: l.cliente_nome, cpfCnpj: l.cpf, email: l.email || undefined, notificationDisabled: true }) });
          const c = await cr.json();
          if (!cr.ok) throw new Error("cliente: " + JSON.stringify((c?.errors ?? []).map((e: any) => e.code)));
          customerId = c.id;
        }

        // idempotência: se o boleto desta referência já existe no Asaas (criado antes de a função ser encerrada), reaproveita
        const ja = await (await asaas(`/payments?externalReference=${encodeURIComponent(l.external_reference)}&limit=5`)).json();
        const existente = (ja?.data ?? []).find((x: any) => x.externalReference === l.external_reference && !x.deleted && x.status !== "REFUNDED");
        if (existente) {
          await marcar(l.id, { status: "emitido", asaas_payment_id: existente.id, invoice_url: existente.bankSlipUrl ?? existente.invoiceUrl ?? null, erro: null });
          emitidos++; continue;
        }

        const pr = await asaas("/payments", {
          method: "POST",
          body: JSON.stringify({
            customer: customerId, billingType: "BOLETO", value: Number(l.valor_boleto), dueDate: l.vencimento,
            externalReference: l.external_reference, description: `Quitacao ${String(l.contrato_numero ?? "").slice(-4)} - venc ${dataBr(l.vencimento)} (${lote})`,
          }),
        });
        const p = await pr.json();
        if (!pr.ok) throw new Error("cobrança: " + JSON.stringify((p?.errors ?? []).map((e: any) => e.code)));

        await marcar(l.id, { status: "emitido", asaas_payment_id: p.id, invoice_url: p.bankSlipUrl ?? p.invoiceUrl ?? null, erro: null });
        emitidos++;
      } catch (e) {
        erros++;
        const msg = (e instanceof Error ? e.message : String(e)).slice(0, 200);
        falhas.push({ id: l.id, erro: msg });
        await marcar(l.id, { status: "erro", erro: msg });
      }
      await sleep(150);
    }

    const rest = await sb(`lotes_dda?lote=eq.${encodeURIComponent(lote)}&status=eq.preparado&select=id&limit=20000`);
    const restantes = rest.ok ? ((await rest.json()) as any[]).length : null;
    return json({ emitidos, erros, ignorados, restantes, falhas });
  } catch (e) {
    console.error("dda-emitir: erro", e instanceof Error ? e.message : e);
    return json({ erro: "interno" }, 500);
  }
};

export const config: Config = { path: "/api/dda/emitir" };
