# PCP unificado — design (aprovado por Marcelo em 26/11/2026)

## Intenção
Um sistema só, 100% automático (sem upload manual), que a estilista abre e sabe
**o que produzir, quanto, em que cor/tamanho** — e o que não repetir/liquidar.
Substitui as 5 telas atuais do PCP Dashboard + o painel "Performance" do repo `producao`.

## Fatos que guiam o desenho (verificados com dados reais)
- O campo `Colecao` do DAPIC é **sobrescrito** quando a peça é relançada (todas as OPs
  antigas passam a mostrar a coleção nova). Não serve para definir lançamento.
- `GET v1/movimentacoesestoques` (janela máx. 31 dias) traz toda movimentação por grade,
  com depósito de origem/destino e data. Depósitos: 1 Estoque Loja, 5 Estoque Produção,
  4 Bazar, 11 Lorena Vieira, 6 Lavagem, 7 Consertos, 10 Em Análise, 2 Matérias-primas.
- Transferência Produção(5) → Loja(1) = "T. Loja" (data em que a peça chegou na loja).
- Saídas da loja para cliente = movimentos no depósito 1 com TipoOrigem `Pdv`,
  `ProdutoVendaFaturamento`, `Consignado` (Saída soma, Entrada desconta). Consignado em
  aberto conta como vendido (decisão do Marcelo, 23/09/2026); se voltar, a Entrada desconta.
- `v1/armazenadores/produtos?IdArmazenador=N` dá real/comprometida/disponível por grade.
- `v1/ordensproducao/produtos` traz Status (`EmProducao`/`Finalizado`) por grade.
- Chave de produto: `IdProduto`/`IdGradeProduto` (a `Referencia` varia entre endpoints).

## Abordagens consideradas
1. **Sistema novo enxuto sobre a mesma base (escolhida)** — 3 telas, tabelas novas
   `pcp2_*` alimentadas por sync noturno, cálculo pesado em SQL. Remove upload, remove
   as métricas duplicadas.
2. Adicionar telas ao dashboard atual e manter as antigas — mantém a confusão de 3 "% vendido".
3. Ligar o Performance antigo na API — continua com 2 projetos e lista manual de coleção.

## Telas
1. **O que produzir** (início) — um veredito por peça: REPOR (qtd por cor/tamanho),
   AGUARDAR, AVALIAR (vendeu devagar), LIQUIDAR (parada), NOVO (lançamento < 14 dias).
   Mostra ritmo (peças/dia), disponível na loja, pronto na produção, em produção,
   dias até acabar, classe ABC.
2. **Lançamentos** — cada chegada na loja é um lançamento (nova chegada após
   ≥ 30 dias sem chegada da mesma peça = relançamento). Performance aos 7/15/30/60 dias:
   saídas ÷ (enviado à loja − bazar). Compara com o lançamento anterior da mesma peça.
3. **Alertas** — movimentação manual de estoque, disponível negativo, transferência para
   depósitos fora do fluxo (Lorena Vieira, Lavagem, Consertos), estoque parado.

## Regra de reposição (por grade)
- ritmo_produto = saídas últimos 30 dias ÷ min(30, dias desde início do lançamento atual)
- participação da grade = saídas da grade (90 dias) ÷ saídas do produto (90 dias)
- necessidade_grade = ritmo_produto × participação × (prazo + cobertura)
  − (disponível loja + estoque produção + em produção) da grade
- REPOR quando soma das necessidades positivas ≥ lote mínimo.
- Parâmetros editáveis (engrenagem, salvos em `pcp2_config`): prazo 60 dias
  (Marcelo: 45–60), cobertura 30 dias, lote mínimo 6, gap de relançamento 30 dias,
  performance mínima 40% aos 30 dias, parado = 0 saídas em 45 dias.

## Decisões do builder (Claude)
- Mesmo projeto Supabase e mesmo endereço GitHub Pages.
- Sync noturno + backfill desde 14/05/2025; telas leem só do banco (abrem rápido).
- Crons antigos de cache de estoque/ciclos são desligados depois que o novo estiver no ar
  (economiza a cota de 60 req/min da DAPIC).
- Telas antigas saem do menu e do site (ficam no histórico do git). O Performance antigo
  ganha um aviso apontando para o novo.
- Funciona no celular.

## Fora do escopo
- Escrita no DAPIC (o sistema só lê).
- Previsão sazonal/estatística avançada — fica para uma iteração depois de validar com a estilista.
