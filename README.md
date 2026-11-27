# PCP — Studio Lorena Vieira

Sistema de Planejamento e Controle da Produção, 100% automático a partir do DAPIC.
Feito para a estilista decidir **o que produzir, quanto e em que cor/tamanho**.

Endereço: https://studiolorenavieira.github.io/pcp-dashboard/

## Telas

| Arquivo | Para quê |
|---|---|
| `public/index.html` | **O que produzir** — um veredito por peça (Repor / Avaliar / Novo / Aguardar / Liquidar) com a quantidade por grade |
| `public/lancamentos.html` | **Lançamentos** — cada chegada na loja e quanto vendeu em 7/15/30/60 dias |
| `public/alertas.html` | **Alertas** — estoque parado, ajustes manuais/balanços, saídas fora do fluxo, saldo negativo |
| `public/antigo/` | Telas antigas (Sell-through, Produção, Sugestão PCP, Curva ABC, Ciclos) — mantidas só para consulta durante a transição |

Desenho e decisões: `docs/superpowers/specs/2026-11-26-pcp-unificado-design.md`.

## Como os números são calculados

- **Chegada na loja (lançamento)**: transferência do depósito Estoque Produção (5) para o Estoque Loja (1).
  Uma chegada depois de N dias sem chegadas da mesma peça (padrão 30) é um relançamento.
  Não usamos o campo "Coleção" do DAPIC porque ele é sobrescrito quando a peça é relançada.
- **Vendido (saída para cliente)**: movimentações do Estoque Loja de PDV, faturamento e consignado.
  Saída soma, entrada (devolução / retorno de consignado) desconta. Consignado em aberto conta como vendido.
- **Ritmo**: vendido nos últimos 30 dias ÷ dias (ou ÷ dias desde a chegada, se a peça chegou há menos de 30).
- **Repor (por grade)**: ritmo × participação da grade × (prazo + cobertura) − (loja + pronto na produção + em produção).
- **Performance do lançamento**: vendido ÷ (enviado à loja − enviado ao bazar).
- Parâmetros (prazo 35 — corte até costura de peça já desenvolvida, cobertura 30, lote mínimo 6, performance mínima 40%, parado 45 dias, relançamento 30 dias)
  ficam na engrenagem da tela "O que produzir".

## Arquitetura

- **Edge Function `pcp2`** (Supabase, projeto `lrtphrdqyeoblbwwnujv`, código em `supabase/functions/pcp2/index.ts`):
  - `?acao=sync-mov` — movimentações de estoque (janelas de 31 dias, incremental)
  - `?acao=sync-estoque&arm=1|5|4` — saldo por grade (Loja, Produção, Bazar)
  - `?acao=sync-ops` — ordens de produção dos últimos 180 dias
  - `?acao=dados` / `?acao=alertas` — leitura para as telas; `POST ?acao=config` salva parâmetros
- **Tabelas**: `pcp2_movimentos`, `pcp2_estoque`, `pcp2_ops`, `pcp2_config`.
- **Funções SQL** (`supabase/sql/pcp2_funcoes.sql`): `pcp2_grades()`, `pcp2_lancamentos(gap)`, `pcp2_alertas(dias)`.
- **Agendamentos (pg_cron)**: 3x ao dia (7h, 13h e 18h): movimentações, estoque da loja e da produção; OPs às 7h e 18h; bazar às 6h. Os crons antigos de cache foram desligados em 27/11/2026.
- **Regra de reposição** em `public/pcp-core.js` (pura), testada com `npm test`.
- **Frontend**: HTML/CSS/JS puro no GitHub Pages; publica sozinho a cada push na `main`.

Segredos da DAPIC (`DAPIC_IDENTIFICADOR`, `DAPIC_TOKEN`) ficam nos secrets das Edge Functions do Supabase.
