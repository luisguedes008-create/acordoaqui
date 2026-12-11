import type { Context, Config } from "@netlify/functions";
import { json, ipDe, origemPermitida, slugDaCarteira, verificarTurnstile, sb, cpfValido, emailValido } from "../lib/comum.mts";

// POST /api/ajuda
// Body: { cpf, telefone, email, turnstile, xq_ref }
// O cliente não conseguiu confirmar o cadastro e pediu que a equipe entre em contato.
// Grava em contatos (origem = 'ajuda_acesso') com a autorização dada ao tocar no botão.
// Não valida contra a base: é só o pedido de contato. Quem trata é a equipe.


export default async (req: Request, ctx: Context) => {
  if (req.method !== "POST") return json({ erro: "metodo" }, 405);
  if (!origemPermitida(req)) return json({ erro: "origem" }, 403);

  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return json({ erro: "dados" }, 400); }

  if (typeof b.xq_ref === "string" && b.xq_ref.trim() !== "") { console.error("ajuda: isca preenchida"); return json({ ok: true }, 200); }

  const ip = ipDe(req, ctx);
  if (!(await verificarTurnstile(typeof b.turnstile === "string" ? b.turnstile : undefined, ip))) {
    return json({ erro: "verificacao", mensagem: "Aguarde a verificação de segurança terminar e toque de novo." }, 400);
  }

  const cpf = String(b.cpf ?? "").replace(/\D/g, "");
  const tel = String(b.telefone ?? "").replace(/\D/g, "");
  const email = String(b.email ?? "").trim().toLowerCase();
  if (!cpfValido(cpf) || !(tel.length === 10 || tel.length === 11) || !emailValido(email)) return json({ erro: "dados" }, 400);

  try {
    // limite por IP (evita encher a tabela)
    const desde = new Date(Date.now() - 3600000).toISOString();
    const rl = await sb(`contatos?origem=eq.ajuda_acesso&criado_em=gte.${encodeURIComponent(desde)}&select=id&limit=500`);
    if (rl.ok && (await rl.json()).length >= 200) return json({ erro: "limite" }, 429);

    // mesma pessoa pedindo de novo nas últimas 24h: não duplica
    const dia = new Date(Date.now() - 86400000).toISOString();
    const dup = await sb(`contatos?origem=eq.ajuda_acesso&cpf=eq.${cpf}&criado_em=gte.${encodeURIComponent(dia)}&select=id&limit=1`);
    if (dup.ok && (await dup.json()).length > 0) return json({ ok: true }, 200);

    let carteiraId: string | null = null;
    const c = await sb(`carteiras?slug=eq.${encodeURIComponent(slugDaCarteira(req))}&select=id&limit=1`);
    if (c.ok) { const l = await c.json(); carteiraId = l[0]?.id ?? null; }

    const r = await sb("contatos", {
      method: "POST", headers: { prefer: "return=minimal" },
      body: JSON.stringify({ carteira_id: carteiraId, cpf, telefone: tel, email, autoriza_contato: true, autorizacao_em: new Date().toISOString(), origem: "ajuda_acesso" }),
    });
    if (!r.ok) { console.error("ajuda: falha ao gravar", r.status); return json({ erro: "interno" }, 500); }
    return json({ ok: true }, 200);
  } catch (e) {
    console.error("ajuda: erro", e instanceof Error ? e.message : e);
    return json({ erro: "interno" }, 500);
  }
};

export const config: Config = { path: "/api/ajuda" };
