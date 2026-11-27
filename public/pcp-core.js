// pcp-core.js — regra de reposição do PCP unificado (pura, sem DOM; testada em tests/pcp-core.test.js).
// Entrada: linhas de pcp2_grades() e pcp2_lancamentos() + parâmetros de pcp2_config.
// Saída: um objeto por produto com veredito, ritmo, necessidade por grade e curva ABC.
(function (raiz) {
  const DIA_MS = 86400000;
  const isoLocal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const diasEntre = (isoA, isoB) => Math.round((Date.parse(isoB + "T00:00:00Z") - Date.parse(isoA + "T00:00:00Z")) / DIA_MS);
  const n = (v) => Number(v) || 0;

  function participacoes(grades) {
    const pos = (v) => Math.max(0, n(v));
    const s90 = grades.reduce((s, g) => s + pos(g.saidas_90), 0);
    if (s90 >= 5) return grades.map((g) => pos(g.saidas_90) / s90);
    const tot = grades.reduce((s, g) => s + pos(g.saidas_total), 0);
    if (tot > 0) return grades.map((g) => pos(g.saidas_total) / tot);
    return grades.map(() => 1 / grades.length);
  }

  function perf30(l) {
    if (!l) return null;
    const base = n(l.enviado) - n(l.bazar);
    return base > 0 ? (n(l.saidas_30) / base) * 100 : null;
  }

  function agruparProdutos(grades, lancamentos, config, hoje = new Date()) {
    const hojeIso = isoLocal(hoje);
    const prazo = n(config.prazo_dias) || 60;
    const cobertura = n(config.cobertura_dias) || 30;
    const lote = n(config.lote_minimo) || 6;
    const perfMin = n(config.perf_minima) || 40;
    const parado = n(config.parado_dias) || 45;
    const horizonte = prazo + cobertura;

    const porProduto = new Map();
    for (const g of grades) {
      if (g.id_produto == null) continue;
      if (!porProduto.has(g.id_produto)) porProduto.set(g.id_produto, []);
      porProduto.get(g.id_produto).push(g);
    }
    const lancPorProduto = new Map();
    for (const l of lancamentos) {
      if (!lancPorProduto.has(l.id_produto)) lancPorProduto.set(l.id_produto, []);
      lancPorProduto.get(l.id_produto).push(l);
    }

    const produtos = [];
    for (const [idProduto, gs] of porProduto) {
      const lancs = (lancPorProduto.get(idProduto) || []).slice().sort((a, b) => a.n - b.n);
      const lancAtual = lancs.find((l) => l.atual) || null;
      const lancAnterior = lancAtual ? lancs.find((l) => l.n === lancAtual.n - 1) || null : null;
      const idade = lancAtual ? diasEntre(lancAtual.inicio, hojeIso) : null;
      // Só o primeiro lançamento da peça encurta a janela do ritmo (antes disso ela não existia na loja).
      // Relançamento de peça conhecida usa os 30 dias cheios.
      const primeiro = !!lancAtual && lancAtual.n === 1;
      let diasRitmo = primeiro ? Math.min(30, Math.max(1, idade + 1)) : 30;

      const soma = (k) => gs.reduce((s, g) => s + n(g[k]), 0);
      const saidas30 = soma("saidas_30");
      const dispLoja = soma("disp_loja");
      const estProducao = soma("est_producao");
      const emProducao = soma("em_producao");
      const ultimaSaida = gs.map((g) => g.ultima_saida).filter(Boolean).sort().pop() || null;
      // Esgotou recentemente (última venda há até 15 dias): os dias depois da última venda não contam,
      // porque não tinha o que vender. Janela mínima de 10 dias para não inflar o ritmo de quem vende pouco.
      if (dispLoja + estProducao <= 0 && ultimaSaida) {
        const parada = diasEntre(ultimaSaida, hojeIso);
        if (parada <= 15) diasRitmo = Math.max(10, diasRitmo - parada);
      }
      const ritmo = Math.max(0, saidas30) / diasRitmo;

      const parts = participacoes(gs);
      const gradesOut = gs.map((g, i) => {
        const cobre = Math.max(0, n(g.disp_loja)) + n(g.est_producao) + n(g.em_producao);
        const falta = Math.round(ritmo * parts[i] * horizonte - cobre);
        return {
          idGrade: g.id_grade, cor: g.cor || "—", tamanho: g.tamanho || "—", participacao: parts[i],
          dispLoja: n(g.disp_loja), estProducao: n(g.est_producao), emProducao: n(g.em_producao),
          estBazar: n(g.est_bazar), saidas30: n(g.saidas_30), saidas90: n(g.saidas_90),
          previsao: g.previsao_producao || null, necessidade: Math.max(0, falta),
        };
      });
      const necessidade = gradesOut.reduce((s, g) => s + g.necessidade, 0);
      const pAtual = lancAtual && idade >= 29 ? perf30(lancAtual) : null;
      const pAnterior = perf30(lancAnterior);
      // A performance só decide no 1º lançamento: nos relançamentos a sobra do lote anterior dilui o número,
      // e o ritmo de venda já diz se a peça é boa.
      const perfRef = primeiro ? pAtual : null;

      const temEstoque = dispLoja + estProducao > 0;
      let veredito;
      const semCategoria = !gs.some((g) => g.grupo);
      const nuncaVendeuNemChegou = soma("saidas_total") <= 0 && soma("chegou_total") <= 0;
      if (!temEstoque && emProducao <= 0 && soma("saidas_90") <= 0) veredito = "FORA";
      else if (semCategoria && nuncaVendeuNemChegou) veredito = "FORA"; // tags, insumos
      else if (primeiro && idade < 14) veredito = "NOVO";
      else if (temEstoque && (!ultimaSaida || diasEntre(ultimaSaida, hojeIso) > parado) && (idade === null || idade >= parado)) veredito = "LIQUIDAR";
      else if (necessidade >= lote) veredito = perfRef !== null && perfRef < perfMin ? "AVALIAR" : "REPOR";
      else veredito = "AGUARDAR";

      const preco = Math.max(...gs.map((g) => n(g.preco)), 0);
      produtos.push({
        idProduto, produto: gs.find((g) => g.produto)?.produto || "Produto sem nome",
        grupo: gs.find((g) => g.grupo)?.grupo || "—",
        veredito, ritmo, necessidade, dispLoja, estProducao, emProducao,
        estBazar: soma("est_bazar"), saidas30, saidas90: soma("saidas_90"), ultimaSaida,
        diasParado: ultimaSaida ? diasEntre(ultimaSaida, hojeIso) : null,
        diasAteAcabar: ritmo > 0 ? Math.round(Math.max(0, dispLoja + estProducao) / ritmo) : null,
        lancAtual, lancAnterior, idadeLancamento: idade, perf30: pAtual, perfAnterior: pAnterior,
        preco, faturamento90: Math.max(0, soma("saidas_90")) * preco,
        grades: gradesOut.sort((a, b) => a.cor.localeCompare(b.cor) || ordemTamanho(a.tamanho) - ordemTamanho(b.tamanho)),
      });
    }

    // Curva ABC pelo faturamento estimado dos últimos 90 dias.
    const total = produtos.reduce((s, p) => s + p.faturamento90, 0);
    let acumulado = 0;
    for (const p of [...produtos].sort((a, b) => b.faturamento90 - a.faturamento90)) {
      const antes = total > 0 ? (acumulado / total) * 100 : 100;
      p.abc = p.faturamento90 <= 0 ? "C" : antes < 80 ? "A" : antes < 95 ? "B" : "C";
      acumulado += p.faturamento90;
    }
    return produtos;
  }

  const TAMANHOS = ["PP", "P", "M", "G", "GG", "XG", "U", "34", "36", "38", "40", "42", "44", "46", "48"];
  function ordemTamanho(t) {
    const i = TAMANHOS.indexOf(String(t).toUpperCase());
    return i === -1 ? 99 : i;
  }

  const api = { agruparProdutos, ordemTamanho };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else raiz.PCPCore = api;
})(typeof window !== "undefined" ? window : globalThis);
