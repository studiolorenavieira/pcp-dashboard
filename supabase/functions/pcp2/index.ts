// supabase/functions/pcp2/index.ts
//
// Backend do PCP unificado (ver docs/superpowers/specs/2026-11-26-pcp-unificado-design.md).
// Sincroniza do DAPIC para tabelas pcp2_* e serve os dados já agregados às telas.
//
// Endpoints (GET ?acao=...):
//   sync-mov            movimentações de estoque (janelas de 31 dias, cursor em pcp_ciclos_sync_estado/fonte=pcp2_mov)
//   sync-estoque&arm=N  saldo por grade do depósito N (1 Loja, 5 Produção, 4 Bazar)
//   sync-ops            produtos das ordens de produção dos últimos 180 dias (todos os status)
//   dados               grades + lançamentos + config + estado do sync
//   alertas             movimentos manuais, transferências fora do fluxo, disponível negativo
// POST ?acao=config  {chave: valor, ...}  salva parâmetros da regra de reposição

import { createClient } from "jsr:@supabase/supabase-js@2";

const DAPIC = "https://api.dapic.app";
const POR_PAGINA = 200;
const INTERVALO_MS = 1100; // ~54 req/min, abaixo do limite de 60/min da DAPIC
const BACKFILL_INICIO = "2025-05-14";
const OVERLAP_DIAS = 2;
const ORCAMENTO_MS = 100_000;
const CONFIG_CHAVES = ["prazo_dias", "cobertura_dias", "lote_minimo", "gap_lancamento_dias", "perf_minima", "parado_dias"];

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...CORS } });

const db = () =>
  createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isoDia = (d: Date) => d.toISOString().slice(0, 10);
const somaDias = (iso: string, n: number) => {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return isoDia(d);
};

/* ------------------------------ DAPIC ------------------------------ */

async function login(): Promise<string> {
  const res = await fetch(`${DAPIC}/autenticacao/v1/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ Empresa: Deno.env.get("DAPIC_IDENTIFICADOR"), TokenIntegracao: Deno.env.get("DAPIC_TOKEN") }),
  });
  if (!res.ok) throw new Error(`Login DAPIC falhou (${res.status}): ${await res.text()}`);
  const d = await res.json();
  const token = d.access_token || d.Token || d.token;
  if (!token) throw new Error("Login DAPIC sem token");
  const expira = d.expires_in ? Date.now() + Number(d.expires_in) * 1000 : Date.now() + 5 * 60_000;
  await db().from("pcp_dapic_token").upsert({
    id: 1, token, expira_em: new Date(expira - 60_000).toISOString(), atualizado_em: new Date().toISOString(),
  });
  return token;
}

async function getToken(forcar = false): Promise<string> {
  if (!forcar) {
    const { data } = await db().from("pcp_dapic_token").select("token, expira_em").eq("id", 1).maybeSingle();
    if (data && new Date(data.expira_em).getTime() > Date.now()) return data.token;
  }
  return login();
}

let ultimaChamada = 0;
async function dapicGet(path: string, params: Record<string, string | number>, intervalo = INTERVALO_MS): Promise<any> {
  let token = await getToken();
  for (let tentativa = 0; tentativa < 4; tentativa++) {
    const espera = intervalo - (Date.now() - ultimaChamada);
    if (espera > 0) await sleep(espera);
    ultimaChamada = Date.now();
    const url = new URL(`${DAPIC}/${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 401) { token = await getToken(true); continue; }
    if (res.status === 429) {
      let ms = 61_000;
      try {
        const lib = JSON.parse(await res.text())?.Dados?.DataLiberacao;
        const alvo = Date.parse(String(lib));
        if (!Number.isNaN(alvo)) ms = Math.max(1000, Math.min(65_000, alvo - Date.now() + 500));
      } catch { /* fallback 61s */ }
      await sleep(ms);
      continue;
    }
    if (!res.ok) throw new Error(`DAPIC ${path} (${res.status}): ${await res.text()}`);
    return await res.json();
  }
  throw new Error(`DAPIC ${path}: muitas tentativas`);
}

// Percorre todas as páginas; devolve a lista de Dados.
async function dapicTodas(path: string, params: Record<string, string | number>, intervalo = INTERVALO_MS): Promise<any[]> {
  const todas: any[] = [];
  for (let pagina = 1; pagina <= 400; pagina++) {
    const r = await dapicGet(path, { ...params, Pagina: pagina, RegistrosPorPagina: POR_PAGINA }, intervalo);
    const dados = Array.isArray(r?.Dados) ? r.Dados : [];
    todas.push(...dados);
    const total = Number(r?.TotalPaginas) || 0;
    if (dados.length < POR_PAGINA || (total && pagina >= total)) break;
  }
  return todas;
}

async function upsertLotes(tabela: string, linhas: any[], onConflict: string) {
  const c = db();
  for (let i = 0; i < linhas.length; i += 500) {
    const { error } = await c.from(tabela).upsert(linhas.slice(i, i + 500), { onConflict });
    if (error) throw new Error(`${tabela}: ${error.message}`);
  }
}

const num = (v: unknown) => (v === "" || v === null || v === undefined ? 0 : Number(v) || 0);
const int = (v: unknown) => (v === "" || v === null || v === undefined ? null : Number(v));

/* --------------------------- sync-mov ----------------------------- */

function linhaMov(m: any) {
  return {
    chave: `${m.TipoOrigem}|${m.Operacao}|${m.Id}`,
    id: int(m.Id),
    data: m.Data,
    tipo_origem: m.TipoOrigem,
    operacao: m.Operacao,
    id_produto: int(m.IdProduto),
    id_grade: int(m.IdGradeProduto),
    referencia: m.Referencia ?? null,
    produto: m.Produto ?? null,
    cor: m.Cor ?? null,
    tamanho: m.Tamanho ?? null,
    arm_origem: int(m.IdArmazenadorOrigem),
    arm_destino: int(m.IdArmazenadorDestino),
    quantidade: num(m.Quantidade),
    observacao: m.Observacao ?? null,
  };
}

// Transferências aparecem 3x (Saída, Entrada, Transferência); guardamos só a linha "Transferencia",
// que já tem origem e destino.
const guardarMov = (m: any) => !(m.TipoOrigem === "TransferenciaEstoque" && m.Operacao !== "Transferencia");

async function syncMov() {
  const inicio = Date.now();
  const c = db();
  const { data: est } = await c.from("pcp_ciclos_sync_estado").select("ultima_data_sincronizada").eq("fonte", "pcp2_mov").maybeSingle();
  const hoje = isoDia(new Date());
  let de = est?.ultima_data_sincronizada ? somaDias(String(est.ultima_data_sincronizada), -OVERLAP_DIAS) : BACKFILL_INICIO;
  let janelas = 0;
  let linhas = 0;
  while (de <= hoje && Date.now() - inicio < ORCAMENTO_MS) {
    const ate = somaDias(de, 30) < hoje ? somaDias(de, 30) : hoje;
    const consultas = [
      { IdArmazenador: 1 },
      { IdArmazenador: 4 },
      { IdArmazenador: 5, TipoOrigem: "MovimentacaoEstoque" },
    ];
    const mapa = new Map<string, any>();
    for (const q of consultas) {
      const dados = await dapicTodas("v1/movimentacoesestoques", { DataInicial: de, DataFinal: ate, ...q });
      for (const m of dados) if (guardarMov(m)) { const l = linhaMov(m); mapa.set(l.chave, l); }
    }
    await upsertLotes("pcp2_movimentos", [...mapa.values()], "chave");
    await c.from("pcp_ciclos_sync_estado").upsert({ fonte: "pcp2_mov", ultima_data_sincronizada: ate, atualizado_em: new Date().toISOString() });
    janelas++;
    linhas += mapa.size;
    if (ate === hoje) return { concluido: true, ate, janelas, linhas };
    de = somaDias(ate, 1);
  }
  return { concluido: false, ate: somaDias(de, -1), janelas, linhas };
}

/* ------------------------- sync-estoque --------------------------- */

const nomeProduto = (p: string | null) => (p ? String(p).replace(/^.*?\s-\s/, "").trim() : null);

async function syncEstoque(arm: number) {
  // Este endpoint aceita no máximo 30 req/min — ritmo de ~2s entre páginas.
  const dados = await dapicTodas("v1/armazenadores/produtos", { IdArmazenador: arm, IdTabelaPrecos: 1 }, 2100);
  const agora = new Date().toISOString();
  const linhas = dados
    .filter((e) => e.IdGradeProduto != null && e.IdGradeProduto !== "")
    .map((e) => {
      const real = num(e.QuantidadeReal);
      const comprometida = num(e.QuantidadeComprometida);
      return {
        id_grade: int(e.IdGradeProduto), id_armazenador: arm, id_produto: int(e.IdProduto),
        produto: nomeProduto(e.Produto), cor: e.Cor ?? null, tamanho: e.Tamanho ?? null, grupo: e.Grupo ?? null,
        real, comprometida, disponivel: real - comprometida,
        custo: num(e.ValorCusto), preco: num(e.Valor), atualizado_em: agora,
      };
    });
  await upsertLotes("pcp2_estoque", linhas, "id_grade,id_armazenador");
  // Grades que sumiram da listagem (produto desativado) ficam com saldo zerado.
  await db().from("pcp2_estoque").update({ real: 0, comprometida: 0, disponivel: 0 })
    .eq("id_armazenador", arm).lt("atualizado_em", agora);
  return { arm, linhas: linhas.length };
}

/* --------------------------- sync-ops ----------------------------- */

async function syncOps() {
  const hoje = isoDia(new Date());
  const dados = await dapicTodas("v1/ordensproducao/produtos", { DataInicial: somaDias(hoje, -180), DataFinal: hoje });
  const agora = new Date().toISOString();
  const linhas = dados
    .filter((o) => o.IdProdutoOrdemProducao != null)
    .map((o) => {
      const prevs = (Array.isArray(o.ProgramacoesProducao) ? o.ProgramacoesProducao : [])
        .map((p: any) => p.DataPrevista).filter(Boolean).sort();
      return {
        id: int(o.IdProdutoOrdemProducao), ordem: o.OrdemProducao ?? null, id_produto: int(o.IdProduto),
        id_grade: int(o.IdGradeProduto), referencia: o.Referencia ?? null, produto: o.Produto ?? null,
        cor: o.Cor ?? null, tamanho: o.Tamanho ?? null, grupo: o.Grupo ?? null,
        quantidade: num(o.Quantidade), status: o.Status ?? null,
        data_finalizacao: o.DataFinalizacaoProducao || null,
        data_prevista: prevs.length ? String(prevs[prevs.length - 1]).slice(0, 10) : null,
        celula: o.CelulaAtual ?? null, atualizado_em: agora,
      };
    });
  await upsertLotes("pcp2_ops", linhas, "id");
  return { linhas: linhas.length };
}

/* ----------------------------- leitura ----------------------------- */

async function rpc(nome: string, args: Record<string, unknown> = {}) {
  const { data, error } = await db().rpc(nome, args);
  if (error) throw new Error(`${nome}: ${error.message}`);
  return data;
}

// O PostgREST devolve no máximo 1000 linhas por chamada: pagina até acabar.
async function rpcTudo(nome: string, args: Record<string, unknown>, ordem: string[]) {
  const todas: any[] = [];
  for (let de = 0; de < 100_000; de += 1000) {
    let q: any = db().rpc(nome, args);
    for (const col of ordem) q = q.order(col);
    const { data, error } = await q.range(de, de + 999);
    if (error) throw new Error(`${nome}: ${error.message}`);
    todas.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return todas;
}

async function lerConfig() {
  const { data } = await db().from("pcp2_config").select("chave, valor");
  return Object.fromEntries((data || []).map((r: any) => [r.chave, Number(r.valor)]));
}

async function dados() {
  const config = await lerConfig();
  const [grades, lancamentos, sync] = await Promise.all([
    rpcTudo("pcp2_grades", {}, ["id_grade"]),
    rpcTudo("pcp2_lancamentos", { gap: config.gap_lancamento_dias ?? 30 }, ["id_produto", "n"]),
    db().from("pcp_ciclos_sync_estado").select("*").eq("fonte", "pcp2_mov").maybeSingle().then((r: any) => r.data),
  ]);
  const { data: est } = await db().from("pcp2_estoque").select("atualizado_em").order("atualizado_em", { ascending: false }).limit(1);
  return { grades, lancamentos, config, movimentosAte: sync?.ultima_data_sincronizada ?? null, estoqueEm: est?.[0]?.atualizado_em ?? null };
}

async function salvarConfig(body: Record<string, unknown>) {
  const linhas = Object.entries(body || {})
    .filter(([k, v]) => CONFIG_CHAVES.includes(k) && Number.isFinite(Number(v)) && Number(v) > 0 && Number(v) <= 1000)
    .map(([chave, v]) => ({ chave, valor: Number(v) }));
  if (!linhas.length) throw new Error("Nenhum parâmetro válido.");
  await upsertLotes("pcp2_config", linhas, "chave");
  return lerConfig();
}

/* ----------------------------- handler ----------------------------- */

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const qs = new URL(req.url).searchParams;
  const acao = qs.get("acao");
  try {
    if (req.method === "POST" && acao === "config") return json(200, await salvarConfig(await req.json()));
    if (req.method !== "GET") return json(405, { erro: "Método não permitido." });
    switch (acao) {
      case "sync-mov": return json(200, await syncMov());
      case "sync-estoque": return json(200, await syncEstoque(Number(qs.get("arm")) || 1));
      case "sync-ops": return json(200, await syncOps());
      case "dados": return json(200, await dados());
      case "alertas": return json(200, await rpc("pcp2_alertas", { dias: Number(qs.get("dias")) || 60 }));
      default: return json(400, { erro: "acao inválida", acoes: ["sync-mov", "sync-estoque", "sync-ops", "dados", "alertas", "config (POST)"] });
    }
  } catch (e) {
    return json(502, { erro: (e as Error).message });
  }
});
