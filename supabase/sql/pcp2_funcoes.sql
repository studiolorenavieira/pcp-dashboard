-- Funções de leitura do PCP unificado (aplicadas como migration "pcp2_funcoes").
-- Saída de cliente = movimento no Estoque Loja (1) com TipoOrigem Pdv, ProdutoVendaFaturamento
-- ou Consignado: Saída soma, Entrada (devolução/retorno) desconta.
-- Chegada na loja = TransferenciaEstoque Produção (5) -> Loja (1).

create or replace function pcp2_limpa_cor(c text) returns text language sql immutable as $$
  select nullif(trim(regexp_replace(coalesce(c, ''), '^\s*\d+\s*-\s*', '')), '')
$$;

create or replace function pcp2_saidas_cliente()
returns table(id_produto int, id_grade int, produto text, cor text, tamanho text, dia date, q numeric)
language sql stable as $$
  select m.id_produto, m.id_grade, m.produto, m.cor, m.tamanho, (m.data at time zone 'America/Sao_Paulo')::date,
         case when m.operacao = 'Saida' and m.arm_origem = 1 then m.quantidade
              when m.operacao = 'Entrada' and m.arm_destino = 1 then -m.quantidade
              else 0 end
  from pcp2_movimentos m
  where m.tipo_origem in ('Pdv', 'ProdutoVendaFaturamento', 'Consignado')
$$;

create or replace function pcp2_grades()
returns table(
  id_grade int, id_produto int, produto text, grupo text, cor text, tamanho text,
  disp_loja numeric, real_loja numeric, comp_loja numeric, est_producao numeric, est_bazar numeric,
  em_producao numeric, previsao_producao date, preco numeric, custo numeric,
  saidas_30 numeric, saidas_90 numeric, saidas_total numeric, ultima_saida date,
  chegou_total numeric, primeira_chegada date, ultima_chegada date)
language sql stable as $$
  with est as (
    select e.id_grade, max(e.id_produto) id_produto, max(e.produto) produto, max(e.grupo) grupo,
           max(pcp2_limpa_cor(e.cor)) cor, max(e.tamanho) tamanho,
           coalesce(sum(e.disponivel) filter (where e.id_armazenador = 1), 0) disp_loja,
           coalesce(sum(e.real) filter (where e.id_armazenador = 1), 0) real_loja,
           coalesce(sum(e.comprometida) filter (where e.id_armazenador = 1), 0) comp_loja,
           coalesce(sum(e.real) filter (where e.id_armazenador = 5), 0) est_producao,
           coalesce(sum(e.real) filter (where e.id_armazenador = 4), 0) est_bazar,
           max(e.preco) preco, max(e.custo) custo
    from pcp2_estoque e group by e.id_grade),
  sai as (
    select s.id_grade, max(s.id_produto) id_produto, max(s.produto) produto,
           max(pcp2_limpa_cor(s.cor)) cor, max(s.tamanho) tamanho,
           coalesce(sum(s.q) filter (where s.dia > current_date - 30), 0) s30,
           coalesce(sum(s.q) filter (where s.dia > current_date - 90), 0) s90,
           coalesce(sum(s.q), 0) stot,
           max(s.dia) filter (where s.q > 0) ultima
    from pcp2_saidas_cliente() s group by s.id_grade),
  che as (
    select m.id_grade, max(m.id_produto) id_produto, max(m.produto) produto,
           max(pcp2_limpa_cor(m.cor)) cor, max(m.tamanho) tamanho,
           sum(m.quantidade) total,
           min((m.data at time zone 'America/Sao_Paulo')::date) primeira,
           max((m.data at time zone 'America/Sao_Paulo')::date) ultima
    from pcp2_movimentos m
    where m.tipo_origem = 'TransferenciaEstoque' and m.operacao = 'Transferencia'
      and m.arm_origem = 5 and m.arm_destino = 1
    group by m.id_grade),
  ops as (
    select o.id_grade, max(o.id_produto) id_produto, max(o.produto) produto, max(o.grupo) grupo,
           max(pcp2_limpa_cor(o.cor)) cor, max(o.tamanho) tamanho,
           coalesce(sum(o.quantidade) filter (where o.status <> 'Finalizado' and o.status not ilike '%cancel%'), 0) em_prod,
           min(o.data_prevista) filter (where o.status <> 'Finalizado' and o.status not ilike '%cancel%') prev
    from pcp2_ops o group by o.id_grade)
  select g.id_grade,
         coalesce(est.id_produto, sai.id_produto, che.id_produto, ops.id_produto),
         coalesce(sai.produto, che.produto, ops.produto, est.produto),
         coalesce(est.grupo, ops.grupo),
         coalesce(est.cor, sai.cor, che.cor, ops.cor),
         coalesce(est.tamanho, sai.tamanho, che.tamanho, ops.tamanho),
         coalesce(est.disp_loja, 0), coalesce(est.real_loja, 0), coalesce(est.comp_loja, 0),
         coalesce(est.est_producao, 0), coalesce(est.est_bazar, 0),
         coalesce(ops.em_prod, 0), ops.prev,
         coalesce(est.preco, 0), coalesce(est.custo, 0),
         coalesce(sai.s30, 0), coalesce(sai.s90, 0), coalesce(sai.stot, 0), sai.ultima,
         coalesce(che.total, 0), che.primeira, che.ultima
  from (select est.id_grade from est union select sai.id_grade from sai
        union select che.id_grade from che union select ops.id_grade from ops) g
  left join est on est.id_grade = g.id_grade
  left join sai on sai.id_grade = g.id_grade
  left join che on che.id_grade = g.id_grade
  left join ops on ops.id_grade = g.id_grade
  where g.id_grade is not null
    -- só o que interessa: tem estoque, vendeu no último ano, chegou na loja ou está em produção
    and (coalesce(est.real_loja, 0) <> 0 or coalesce(est.est_producao, 0) <> 0 or coalesce(ops.em_prod, 0) > 0
         or sai.ultima > current_date - 365 or che.ultima > current_date - 365)
$$;

create or replace function pcp2_lancamentos(gap int default 30)
returns table(
  id_produto int, produto text, n int, inicio date, fim date, dias int, enviado numeric, bazar numeric,
  saidas_7 numeric, saidas_15 numeric, saidas_30 numeric, saidas_60 numeric, saidas_total numeric, atual boolean)
language sql stable as $$
  with che as (
    select m.id_produto, max(m.produto) produto, (m.data at time zone 'America/Sao_Paulo')::date dia, sum(m.quantidade) q
    from pcp2_movimentos m
    where m.tipo_origem = 'TransferenciaEstoque' and m.operacao = 'Transferencia' and m.arm_origem = 5 and m.arm_destino = 1
    group by 1, 3),
  marcado as (
    select che.*, case when lag(dia) over w is null or dia - lag(dia) over w >= gap then 1 else 0 end novo
    from che window w as (partition by id_produto order by dia)),
  numerado as (
    select marcado.*, sum(novo) over (partition by id_produto order by dia)::int n from marcado),
  lanc as (
    select id_produto, n, max(produto) produto, min(dia) inicio, sum(q) enviado from numerado group by 1, 2),
  lanc2 as (
    select lanc.*, coalesce(lead(inicio) over (partition by id_produto order by n) - 1, current_date) fim,
           lead(inicio) over (partition by id_produto order by n) is null atual
    from lanc),
  sai as (select s.id_produto, s.dia, sum(s.q) q from pcp2_saidas_cliente() s group by 1, 2),
  baz as (
    select m.id_produto, (m.data at time zone 'America/Sao_Paulo')::date dia, sum(m.quantidade) q
    from pcp2_movimentos m
    where m.tipo_origem = 'TransferenciaEstoque' and m.operacao = 'Transferencia' and m.arm_destino = 4
    group by 1, 2)
  select l.id_produto, l.produto, l.n, l.inicio, l.fim, (l.fim - l.inicio + 1)::int, l.enviado,
         coalesce((select sum(b.q) from baz b where b.id_produto = l.id_produto and b.dia between l.inicio and l.fim), 0),
         coalesce(sum(s.q) filter (where s.dia <= least(l.fim, l.inicio + 6)), 0),
         coalesce(sum(s.q) filter (where s.dia <= least(l.fim, l.inicio + 14)), 0),
         coalesce(sum(s.q) filter (where s.dia <= least(l.fim, l.inicio + 29)), 0),
         coalesce(sum(s.q) filter (where s.dia <= least(l.fim, l.inicio + 59)), 0),
         coalesce(sum(s.q), 0),
         l.atual
  from lanc2 l
  left join sai s on s.id_produto = l.id_produto and s.dia between l.inicio and l.fim
  group by l.id_produto, l.produto, l.n, l.inicio, l.fim, l.enviado, l.atual
$$;

create or replace function pcp2_alertas(dias int default 60)
returns json language sql stable as $$
  select json_build_object(
    'manuais', coalesce((
      select json_agg(x order by x.data desc) from (
        select (m.data at time zone 'America/Sao_Paulo') data, m.tipo_origem tipo, m.produto, pcp2_limpa_cor(m.cor) cor, m.tamanho,
               m.operacao, coalesce(m.arm_destino, m.arm_origem) deposito, m.quantidade, m.observacao
        from pcp2_movimentos m
        where m.tipo_origem in ('MovimentacaoEstoque', 'Balanco') and m.data > now() - make_interval(days => dias)) x), '[]'::json),
    'fora_do_fluxo', coalesce((
      select json_agg(x order by x.data desc) from (
        select (m.data at time zone 'America/Sao_Paulo') data, m.produto, pcp2_limpa_cor(m.cor) cor, m.tamanho,
               m.arm_origem, m.arm_destino, m.quantidade, m.observacao
        from pcp2_movimentos m
        where m.tipo_origem = 'TransferenciaEstoque' and m.operacao = 'Transferencia'
          and m.arm_origem = 1 and m.arm_destino in (5, 6, 7, 10, 11)
          and m.data > now() - make_interval(days => dias)) x), '[]'::json),
    'negativos', coalesce((
      select json_agg(x) from (
        select e.produto, pcp2_limpa_cor(e.cor) cor, e.tamanho, e.real, e.comprometida, e.disponivel
        from pcp2_estoque e where e.id_armazenador = 1 and (e.disponivel < 0 or e.real < 0)) x), '[]'::json)
  )
$$;

revoke all on function pcp2_grades(), pcp2_lancamentos(int), pcp2_alertas(int), pcp2_saidas_cliente() from public, anon, authenticated;
