import type { Context, Config } from "@netlify/functions";
import { json, ipDe, hashDado, origemPermitida, verificarTurnstile, sb, cpfValido, emailValido } from "../lib/comum.mts";

// POST /api/dg/acesso
// Body: { cpf, telefone, email, turnstile, xq_ref }
// Registra quem preencheu o formulário do digimais.acordoaqui.com.br (tabela contatos, origem = 'digimais').
// Não valida contra base nenhuma: é só o registro do contato. A data de nascimento NÃO é gravada.

const LIMITE_IP_HORA = 20;

export default async (req: Request, ctx: Context) => {
  if (req.method !== "POST") return json({ erro: "metodo" }, 405);
  if (!origemPermitida(req)) return json({ erro: "origem" }, 403);

  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return json({ erro: "dados" }, 400); }

  if (typeof b.xq_ref === "string" && b.xq_ref.trim() !== "") { console.error("dg-acesso: isca preenchida"); return json({ ok: true }, 200); } // robô: finge sucesso

  const ip = ipDe(req, ctx);
  if (!(await verificarTurnstile(typeof b.turnstile === "string" ? b.turnstile : undefined, ip))) return json({ erro: "verificacao" }, 400);

  const cpf = String(b.cpf ?? "").replace(/\D/g, "");
  const tel = String(b.telefone ?? "").replace(/\D/g, "");
  const email = String(b.email ?? "").trim().toLowerCase();
  if (!cpfValido(cpf) || !(tel.length === 10 || tel.length === 11) || !emailValido(email)) return json({ erro: "dados" }, 400);

  try {
    // limite simples por IP: evita encher a tabela
    const ipH = await hashDado(ip); // só o hash do IP é guardado
    const desde = new Date(Date.now() - 3600000).toISOString();
    const rl = await sb(`tentativas_consulta?ip=eq.${encodeURIComponent(ipH)}&criado_em=gte.${encodeURIComponent(desde)}&select=id&limit=${LIMITE_IP_HORA + 1}`);
    if (rl.ok && (await rl.json()).length > LIMITE_IP_HORA) return json({ erro: "limite" }, 429);
    await sb("tentativas_consulta", { method: "POST", headers: { prefer: "return=minimal" }, body: JSON.stringify({ ip: ipH, cpf_hash: null, ok: true }) });

    // carteira "digimais" (se existir); senão grava sem carteira
    let carteiraId: string | null = null;
    const c = await sb("carteiras?slug=eq.digimais&select=id&limit=1");
    if (c.ok) { const l = await c.json(); carteiraId = l[0]?.id ?? null; }

    const r = await sb("contatos", {
      method: "POST", headers: { prefer: "return=minimal" },
      body: JSON.stringify({ carteira_id: carteiraId, cpf, telefone: tel, email, autoriza_contato: true, autorizacao_em: new Date().toISOString(), origem: "digimais" }),
    });
    if (!r.ok) { console.error("dg-acesso: falha ao gravar", r.status); return json({ erro: "interno" }, 500); }
    return json({ ok: true }, 200);
  } catch (e) {
    console.error("dg-acesso: erro", e instanceof Error ? e.message : e);
    return json({ erro: "interno" }, 500);
  }
};

export const config: Config = { path: "/api/dg/acesso" };
