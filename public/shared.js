// shared.js — utilitários comuns às 3 telas do PCP (O que produzir, Lançamentos, Alertas).

const API_PCP2 = "https://lrtphrdqyeoblbwwnujv.supabase.co/functions/v1/pcp2";
const SUPABASE_ANON_KEY = "sb_publishable_3uUw6iqFiXqBwnU5Kj5k7Q_PEMLUHEe";
const HEADERS = { Authorization: `Bearer ${SUPABASE_ANON_KEY}`, apikey: SUPABASE_ANON_KEY };

const DEPOSITOS = {
  1: "Estoque Loja", 2: "Matérias-primas", 3: "Produtos com Marcação", 4: "Bazar", 5: "Estoque Produção",
  6: "Lavagem", 7: "Consertos", 8: "Estoque Site", 10: "Em Análise", 11: "Lorena Vieira",
};

const VEREDITOS = {
  REPOR: { rotulo: "Repor", classe: "good", explica: "Vende bem e o estoque (loja + produção) não cobre o prazo de produção." },
  AVALIAR: { rotulo: "Avaliar", classe: "warn", explica: "Precisaria repor, mas o lançamento vendeu abaixo da performance mínima nos primeiros 30 dias." },
  NOVO: { rotulo: "Novo", classe: "neutral", explica: "Chegou na loja há menos de 14 dias — ainda cedo para decidir." },
  AGUARDAR: { rotulo: "Aguardar", classe: "neutral", explica: "O estoque atual e o que está em produção cobrem a demanda." },
  LIQUIDAR: { rotulo: "Liquidar", classe: "danger", explica: "Tem estoque e não vende há mais tempo que o limite de peça parada." },
  FORA: { rotulo: "Fora de linha", classe: "neutral", explica: "Sem estoque, sem produção e sem venda nos últimos 90 dias." },
};

async function pcp2(acao, params = {}, opcoes = {}) {
  const url = new URL(API_PCP2);
  url.searchParams.set("acao", acao);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, { ...opcoes, headers: { ...HEADERS, ...(opcoes.headers || {}) } });
  const corpo = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(corpo.erro || `Erro ${res.status} ao consultar ${acao}`);
  return corpo;
}

async function salvarConfig(valores) {
  return pcp2("config", {}, { method: "POST", body: JSON.stringify(valores), headers: { "Content-Type": "application/json" } });
}

/* ------------------------------ Formatação ------------------------------ */

function fmtInt(v) { return Math.round(Number(v) || 0).toLocaleString("pt-BR"); }
function fmtDec(v, d = 1) { return (Number(v) || 0).toLocaleString("pt-BR", { minimumFractionDigits: d, maximumFractionDigits: d }); }
function fmtPct(v) { return v === null || v === undefined ? "—" : `${Math.round(v)}%`; }
function fmtBRL(v) { return (Number(v) || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 }); }
function fmtData(iso) {
  if (!iso) return "—";
  const [y, m, d] = String(iso).slice(0, 10).split("-");
  return `${d}/${m}/${y.slice(2)}`;
}
function fmtDataHora(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleDateString("pt-BR") + " " + d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
}
function escapeHTML(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function classePerf(p) { return p === null || p === undefined ? "neutral" : p >= 70 ? "good" : p >= 40 ? "warn" : "danger"; }
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
function normaliza(s) { return String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase(); }

/* ------------------------------ Menu lateral ------------------------------ */

const NAV_ITEMS = [
  { href: "index.html", icon: "✂", label: "O que produzir" },
  { href: "lancamentos.html", icon: "◆", label: "Lançamentos" },
  { href: "alertas.html", icon: "!", label: "Alertas" },
];

function renderSidebar(activeHref) {
  const root = document.getElementById("sidebar-root");
  if (!root) return;
  const links = NAV_ITEMS.map((i) => `
      <a href="${i.href}" class="${i.href === activeHref ? "active" : ""}">
        <span class="icon">${i.icon}</span><span>${i.label}</span>
      </a>`).join("");
  root.innerHTML = `
    <aside class="sidebar">
      <div class="sidebar-brand">
        <div class="logo">Studio Lorena Vieira</div>
        <div class="sub">PCP</div>
      </div>
      <nav class="nav">${links}</nav>
      <div class="sidebar-footer">
        <div class="status-row"><span class="status-dot loading" id="conn-dot"></span><span id="conn-label">carregando…</span></div>
        <div id="last-update">—</div>
      </div>
    </aside>`;
}

function setConnStatus(estado, texto) {
  const dot = document.getElementById("conn-dot");
  const lbl = document.getElementById("conn-label");
  if (dot) dot.className = "status-dot " + estado;
  if (lbl) lbl.textContent = texto;
}

function setAtualizacao(dados) {
  const el = document.getElementById("last-update");
  if (!el) return;
  el.innerHTML = `Vendas e transferências até ${fmtData(dados.movimentosAte)}<br>Estoque de ${fmtDataHora(dados.estoqueEm)}`;
}

/* -------------------------------- CSV -------------------------------- */

function exportCSV(nome, cabecalho, linhas) {
  const esc = (v) => { const s = String(v ?? ""); return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const texto = [cabecalho.join(";"), ...linhas.map((l) => l.map(esc).join(";"))].join("\n");
  const url = URL.createObjectURL(new Blob(["﻿" + texto], { type: "text/csv;charset=utf-8;" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: nome });
  document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
}
