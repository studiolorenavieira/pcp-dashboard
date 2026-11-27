const test = require("node:test");
const assert = require("node:assert/strict");
const { agruparProdutos } = require("../public/pcp-core.js");

const CONFIG = { prazo_dias: 60, cobertura_dias: 30, lote_minimo: 6, gap_lancamento_dias: 30, perf_minima: 40, parado_dias: 45 };
const HOJE = new Date("2026-11-26T12:00:00");
const diasAtras = (n) => { const d = new Date(HOJE); d.setDate(d.getDate() - n); return d.toISOString().slice(0, 10); };

function grade(over) {
  return {
    id_grade: 1, id_produto: 10, produto: "Vestido Teste", grupo: "Vestido", cor: "Preto", tamanho: "M",
    disp_loja: 0, real_loja: 0, comp_loja: 0, est_producao: 0, est_bazar: 0, em_producao: 0, previsao_producao: null,
    preco: 300, custo: 100, saidas_30: 0, saidas_90: 0, saidas_total: 0, ultima_saida: null,
    chegou_total: 0, primeira_chegada: null, ultima_chegada: null, ...over,
  };
}
function lanc(over) {
  return { id_produto: 10, produto: "Vestido Teste", n: 1, inicio: diasAtras(100), fim: diasAtras(0), dias: 101,
    enviado: 40, bazar: 0, saidas_7: 5, saidas_15: 10, saidas_30: 20, saidas_60: 30, saidas_total: 35, atual: true, ...over };
}
const um = (grades, lancs = [lanc()]) => agruparProdutos(grades, lancs, CONFIG, HOJE).find((p) => p.idProduto === 10);

test("REPOR com quantidade dividida pela participação de cada grade", () => {
  // ritmo = 30 saídas / 30 dias = 1/dia; horizonte 90 dias -> 90 peças de demanda
  const p = um([
    grade({ id_grade: 1, tamanho: "P", saidas_30: 20, saidas_90: 60, disp_loja: 10, ultima_saida: diasAtras(1) }),
    grade({ id_grade: 2, tamanho: "M", saidas_30: 10, saidas_90: 30, disp_loja: 0, em_producao: 5, ultima_saida: diasAtras(2) }),
  ]);
  assert.equal(p.veredito, "REPOR");
  assert.equal(p.ritmo, 1);
  const P = p.grades.find((g) => g.tamanho === "P");
  const M = p.grades.find((g) => g.tamanho === "M");
  assert.equal(P.necessidade, 50); // 90 * 2/3 = 60 - 10
  assert.equal(M.necessidade, 25); // 90 * 1/3 = 30 - 5
  assert.equal(p.necessidade, 75);
  assert.equal(p.diasAteAcabar, 10); // 10 disponíveis / 1 por dia
});

test("NOVO quando o lançamento atual tem menos de 14 dias", () => {
  const p = um([grade({ saidas_30: 8, saidas_90: 8, disp_loja: 2, ultima_saida: diasAtras(1) })], [lanc({ inicio: diasAtras(5) })]);
  assert.equal(p.veredito, "NOVO");
  assert.equal(p.ritmo, 8 / 6); // 6 dias contando o dia da chegada
});

test("LIQUIDAR quando tem estoque e nenhuma saída no período de parado", () => {
  const p = um([grade({ disp_loja: 20, real_loja: 20, saidas_90: 0, ultima_saida: diasAtras(80) })]);
  assert.equal(p.veredito, "LIQUIDAR");
});

test("AVALIAR quando precisaria repor mas o lançamento vendeu abaixo da performance mínima", () => {
  const p = um(
    [grade({ saidas_30: 10, saidas_90: 10, disp_loja: 0, ultima_saida: diasAtras(1) })],
    [lanc({ inicio: diasAtras(40), enviado: 100, saidas_30: 10 })],
  );
  assert.equal(p.perf30, 10);
  assert.equal(p.veredito, "AVALIAR");
});

test("AGUARDAR quando o estoque cobre o horizonte", () => {
  const p = um([grade({ saidas_30: 3, saidas_90: 9, disp_loja: 50, real_loja: 50, ultima_saida: diasAtras(3) })]);
  assert.equal(p.veredito, "AGUARDAR");
  assert.equal(p.necessidade, 0);
});

test("ritmo nunca negativo quando devolução supera venda", () => {
  const p = um([grade({ saidas_30: -3, saidas_90: 2, disp_loja: 5, ultima_saida: diasAtras(40) })]);
  assert.equal(p.ritmo, 0);
  assert.ok(p.necessidade >= 0);
});

test("grade sem saída em 90 dias herda participação do histórico total", () => {
  const p = um([
    grade({ id_grade: 1, tamanho: "P", saidas_30: 2, saidas_90: 2, saidas_total: 30, ultima_saida: diasAtras(5) }),
    grade({ id_grade: 2, tamanho: "M", saidas_30: 1, saidas_90: 1, saidas_total: 10, ultima_saida: diasAtras(5) }),
  ]);
  const P = p.grades.find((g) => g.tamanho === "P");
  assert.equal(P.participacao, 0.75);
});

test("sem nenhuma chegada registrada usa 30 dias no ritmo", () => {
  const p = um([grade({ saidas_30: 15, saidas_90: 40, disp_loja: 1, ultima_saida: diasAtras(1) })], []);
  assert.equal(p.ritmo, 0.5);
  assert.equal(p.veredito, "REPOR");
});

test("FORA quando não tem estoque, produção nem saída recente", () => {
  const p = um([grade({ saidas_90: 0, saidas_total: 12, ultima_saida: diasAtras(200) })], []);
  assert.equal(p.veredito, "FORA");
});

test("curva ABC por faturamento estimado dos últimos 90 dias", () => {
  const grades = [
    grade({ id_produto: 1, id_grade: 1, saidas_90: 80, preco: 100, disp_loja: 1, ultima_saida: diasAtras(1) }),
    grade({ id_produto: 2, id_grade: 2, saidas_90: 15, preco: 100, disp_loja: 1, ultima_saida: diasAtras(1) }),
    grade({ id_produto: 3, id_grade: 3, saidas_90: 5, preco: 100, disp_loja: 1, ultima_saida: diasAtras(1) }),
  ];
  const ps = agruparProdutos(grades, [], CONFIG, HOJE);
  const abc = Object.fromEntries(ps.map((p) => [p.idProduto, p.abc]));
  assert.deepEqual(abc, { 1: "A", 2: "B", 3: "C" });
});

test("peça esgotada: ritmo conta só os dias em que ainda tinha estoque", () => {
  // vendeu 20 nos últimos 30 dias, mas a última venda foi há 10 dias e o estoque zerou -> 20 em 20 dias = 1/dia
  const p = um([grade({ saidas_30: 20, saidas_90: 50, disp_loja: 0, ultima_saida: diasAtras(10) })]);
  assert.equal(p.ritmo, 1);
});

test("peça esgotada há muito tempo não infla o ritmo", () => {
  // 1 venda nos últimos 30 dias, a última há 29 dias, sem estoque -> continua 1 em 30 dias
  const p = um([grade({ saidas_30: 1, saidas_90: 3, disp_loja: 0, ultima_saida: diasAtras(29) })]);
  assert.equal(p.ritmo, 1 / 30);
});

test("item sem categoria e sem nenhuma venda ou chegada (ex.: tags, insumos) fica FORA", () => {
  const p = um([grade({ grupo: null, produto: "Tag", est_producao: 1000, saidas_total: 0, ultima_saida: null })], []);
  assert.equal(p.veredito, "FORA");
});

test("relançamento recente não vira NOVO e usa a janela cheia de 30 dias", () => {
  const p = um(
    [grade({ saidas_30: 30, saidas_90: 90, disp_loja: 10, ultima_saida: diasAtras(1) })],
    [lanc({ n: 1, inicio: diasAtras(120), fim: diasAtras(5), atual: false }), lanc({ n: 2, inicio: diasAtras(4), atual: true, enviado: 20, saidas_30: 3 })],
  );
  assert.notEqual(p.veredito, "NOVO");
  assert.equal(p.ritmo, 1);
});

test("peça com relançamentos não cai em AVALIAR pela performance diluída do lançamento anterior", () => {
  const p = um(
    [grade({ saidas_30: 30, saidas_90: 90, disp_loja: 10, ultima_saida: diasAtras(1) })],
    [lanc({ n: 1, inicio: diasAtras(120), fim: diasAtras(5), atual: false, enviado: 100, saidas_30: 20 }), lanc({ n: 2, inicio: diasAtras(4), atual: true, enviado: 20, saidas_30: 3 })],
  );
  assert.equal(p.veredito, "REPOR");
});
