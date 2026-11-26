# PCP unificado Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Substituir as 5 telas do PCP Dashboard + o Performance por 3 telas automáticas (O que produzir, Lançamentos, Alertas).

**Architecture:** Edge Function `pcp-dapic` ganha endpoints `pcp2-*` que sincronizam movimentações, estoque e OPs do DAPIC para tabelas `pcp2_*`; funções SQL agregam por grade e por lançamento; o front (HTML/JS puro, GitHub Pages) lê um endpoint `pcp2-dados` e aplica a regra de reposição em `pcp-core.js` (puro, testado com `node --test`).

**Tech Stack:** Supabase (Postgres, Edge Functions Deno, pg_cron + pg_net), HTML/CSS/JS sem build.

**Spec:** `docs/superpowers/specs/2026-11-26-pcp-unificado-design.md`

## Global Constraints
- Projeto Supabase `lrtphrdqyeoblbwwnujv`; chave pública `sb_publishable_3uUw6iqFiXqBwnU5Kj5k7Q_PEMLUHEe`.
- DAPIC: 60 req/60 s por empresa; `movimentacoesestoques` e `armazenadores/produtos` máx. 3 simultâneas; janela de movimentação ≤ 31 dias; 200 registros/página.
- Backfill a partir de `2025-05-14`.
- Depósitos: LOJA=1, PRODUCAO=5, BAZAR=4.
- Defaults: prazo 60, cobertura 30, lote mínimo 6, gap de relançamento 30, performance mínima 40 (%), parado 45 dias sem saída, NOVO < 14 dias.
- Chaves: `id_produto` / `id_grade`, nunca `Referencia`.
- Textos de tela em português do Brasil.

## Review Focus
- Produto com estoque mas sem nenhuma chegada registrada desde 14/05/2025 (lançamento antigo) → ritmo usa 30 dias, não divide por zero.
- Grade nova sem saída nos últimos 90 dias → participação herdada do histórico do produto inteiro; se nenhuma, distribui igual entre grades com estoque ou em produção.
- Saídas negativas (mais devolução que venda no período) → ritmo nunca < 0.
- Sync interrompido no meio de uma janela → reexecutar é idempotente (upsert por `id`).
- Movimento manual absurdo (ex.: 96 milhões de unidades) → aparece em Alertas e não entra em saídas de cliente.

---

### Task 1: Esquema `pcp2_*`
**Files:** migration `pcp2_schema` (via Supabase MCP `apply_migration`)
**Produces:**
- `pcp2_mov(id bigint pk, data timestamptz, tipo_origem text, operacao text, id_produto int, id_grade int, referencia text, produto text, cor text, tamanho text, arm_origem int, arm_destino int, quantidade numeric, observacao text)` + índices (id_produto, data), (tipo_origem, data)
- `pcp2_estoque(id_grade int, id_armazenador int, id_produto int, produto text, cor text, tamanho text, grupo text, real numeric, comprometida numeric, disponivel numeric, custo numeric, preco numeric, atualizado_em timestamptz, pk(id_grade,id_armazenador))`
- `pcp2_ops(id bigint pk, ordem text, id_produto int, id_grade int, referencia text, produto text, cor text, tamanho text, grupo text, quantidade numeric, status text, data_finalizacao timestamptz, data_prevista date, celula text, atualizado_em timestamptz)`
- `pcp2_config(chave text pk, valor numeric)` preenchida com os defaults.
- RLS ligado; sem políticas públicas (só a Edge Function, com service role, lê/escreve).
- [ ] Aplicar migration; `select count(*) from pcp2_config` = 6.

### Task 2: Sync na Edge Function
**Files:** `supabase/functions/pcp-dapic/index.ts` (versão 12 + endpoints novos; salvar cópia no repo)
**Produces endpoints (GET):**
- `pcp2-sync-mov` — a partir do cursor `pcp_ciclos_sync_estado.fonte='pcp2_mov'` (default 2025-05-14, overlap 2 dias), percorre janelas de 31 dias com 3 consultas por janela: `IdArmazenador=1`, `IdArmazenador=4`, `IdArmazenador=5&TipoOrigem=MovimentacaoEstoque`; descarta `TipoOrigem=TransferenciaEstoque` com `Operacao`≠`Transferencia`; upsert por id; avança cursor janela a janela; para em 110 s. Retorna `{ate, concluido}`.
- `pcp2-sync-estoque&arm=N` — pagina `v1/armazenadores/produtos?IdArmazenador=N`, upsert; retorna `{arm, linhas}`.
- `pcp2-sync-ops` — `v1/ordensproducao/produtos` últimos 180 dias, upsert por `IdProdutoOrdemProducao`; `data_prevista` = maior `ProgramacoesProducao[].DataPrevista`.
- [ ] Deploy (`deploy_edge_function`), rodar backfill até `concluido=true`; conferir `select min(data), max(data), count(*) from pcp2_mov`.

### Task 3: Agregação SQL + leitura
**Produces:**
- `pcp2_grades() returns table(...)` — por grade: produto, cor, tamanho, grupo, disp_loja, real_loja, comprometida, estoque_producao, estoque_bazar, em_producao, saidas_30, saidas_90, saidas_total, ultima_saida, primeira_chegada, chegada_atual (início do lançamento vigente do produto), faturamento_90 (R$ de `pcp_ciclos_vendas` não existe por id → usar `preco`×saidas_90).
- `pcp2_lancamentos(gap int)` — por produto e lançamento: inicio, fim (início do próximo − 1 dia ou hoje), enviado, bazar, saidas_7/15/30/60 (dentro de [inicio, fim]), saidas_total, dias.
- `pcp2_alertas(dias int)` — movimentos `MovimentacaoEstoque` nos depósitos 1/4/5, transferências da loja para 11/6/7/10, grades com disponível < 0.
- Endpoints `pcp2-dados` (`{grades, lancamentos, config, sincronizado}`), `pcp2-alertas`, `pcp2-config` (salva chaves conhecidas, valores numéricos > 0).
- [ ] Validar com um produto: saidas_total da Calça Monique bate com soma de vendas + consignado pendente do mesmo período.

### Task 4: Regra de reposição pura
**Files:** Create `public/pcp-core.js` (UMD: `window.PCPCore` e `module.exports`), Test `tests/pcp-core.test.js`
**Produces:** `agruparProdutos(grades, lancamentos, config) -> Produto[]` com `{idProduto, produto, grupo, veredito, ritmo, diasAteAcabar, necessidade, grades:[{cor,tamanho,necessidade,...}], abc, lancamentoAtual, perf30}`; vereditos `REPOR|AGUARDAR|AVALIAR|LIQUIDAR|NOVO|FORA`.
- [ ] Testes: REPOR com split por grade; NOVO (< 14 dias); LIQUIDAR (estoque > 0, 0 saídas em 45 dias); AVALIAR (necessidade ≥ lote e perf30 < 40); ritmo nunca negativo; grade sem histórico recebe participação do histórico total; sem chegada usa 30 dias.
- [ ] `node --test tests/` passa.

### Task 5: Telas
**Files:** Rewrite `public/index.html` (O que produzir), Create `public/lancamentos.html`, `public/alertas.html`, Modify `public/shared.js` (NAV_ITEMS, `apiGetRaw` reaproveitado), `public/shared.css` (responsivo < 760px: sidebar vira barra superior).
- [ ] index: filtros por veredito/grupo/busca, card por produto expandindo grades, engrenagem salvando `pcp2-config`, exportar CSV da lista REPOR.
- [ ] lançamentos: tabela por lançamento com barras 7/15/30/60, comparação com o anterior, alerta "+Ant." quando perf > 100%.
- [ ] alertas: listas agrupadas por tipo.
- [ ] Conferir no navegador: carrega < 5 s, sem erro no console.

### Task 6: Corte
- [ ] Remover `ciclos.html`, `pcp.html`, `producao.html`, `produtos.html`; README novo.
- [ ] Crons: desligar jobs 15–26; agendar `pcp2-sync-mov` (03:10), `pcp2-sync-ops` (03:30), `pcp2-sync-estoque` arm 1/5/4 (de hora em hora, minutos 5/15/25, 07–22h).
- [ ] Aviso no `producao/performance/index.html` apontando para o novo endereço.
- [ ] Commit + push; conferir deploy no ar.
