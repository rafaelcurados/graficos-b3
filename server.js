// Gráficos B3 — servidor simples, sem dependências (Node 18+)
// Serve a página e busca cotações no Yahoo Finance (dados com atraso).
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 10000;
const PUBLIC = path.join(__dirname, 'public');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const cache = new Map(); // chave -> { t, data }
const TTL = 60 * 1000;

const INTERVALOS = {
  '1m': { interval: '1m', range: '5d' },
  '5m': { interval: '5m', range: '1mo' },
  '15m': { interval: '15m', range: '1mo' },
  '60m': { interval: '60m', range: '6mo' },
  '1d': { interval: '1d', range: '5y' },
  '1wk': { interval: '1wk', range: '10y' },
  '1mo': { interval: '1mo', range: 'max' },
  '3mo': { interval: '1mo', range: 'max', trimestral: true },
};

function normalizaTicker(t) {
  t = String(t || '').trim().toUpperCase().replace(/[^A-Z0-9.^=\-]/g, '');
  if (!t) return '';
  // Ações/FIIs/BDRs da B3: PETR4, VALE3, HGLG11, AAPL34 -> .SA
  if (/^[A-Z]{4}\d{1,2}F?$/.test(t)) return t + '.SA';
  if (t === 'IBOV' || t === 'IBOVESPA') return '^BVSP';
  if (/^(BTC|ETH|SOL|XRP|ADA|DOGE|BNB|LTC)(USD|BRL)$/.test(t)) return t.slice(0, -3) + '-' + t.slice(-3);
  return t;
}

async function yahoo(url) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < TTL) return hit.data;
  let ultimoErro;
  for (const host of ['query1', 'query2']) {
    try {
      const r = await fetch(url.replace('{host}', host), { headers: { 'User-Agent': UA, Accept: 'application/json' } });
      if (!r.ok) { ultimoErro = new Error('Yahoo respondeu ' + r.status); continue; }
      const data = await r.json();
      cache.set(url, { t: Date.now(), data });
      if (cache.size > 500) cache.delete(cache.keys().next().value);
      return data;
    } catch (e) { ultimoErro = e; }
  }
  throw ultimoErro;
}

async function cotacoes(ticker, tf) {
  const simbolo = normalizaTicker(ticker);
  if (!simbolo) throw Object.assign(new Error('Informe um código, ex.: PETR4'), { status: 400 });
  const cfg = INTERVALOS[tf] || INTERVALOS['1d'];
  const url = `https://{host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(simbolo)}?interval=${cfg.interval}&range=${cfg.range}&includePrePost=false&events=div%2Csplits`;
  const j = await yahoo(url);
  const res = j && j.chart && j.chart.result && j.chart.result[0];
  if (!res || !res.timestamp) throw Object.assign(new Error(`Não encontrei dados para ${simbolo}`), { status: 404 });
  const q = res.indicators.quote[0];
  const adj = res.indicators.adjclose && res.indicators.adjclose[0] && res.indicators.adjclose[0].adjclose;
  const intraday = cfg.interval.endsWith('m');
  const offset = res.meta.gmtoffset || 0; // mostra no horário da bolsa
  const candles = [];
  for (let i = 0; i < res.timestamp.length; i++) {
    const o = q.open[i], h = q.high[i], l = q.low[i], c = q.close[i];
    if ([o, h, l, c].some(v => v == null)) continue;
    // fator de ajuste por proventos (apenas diário/semanal/mensal)
    const f = !intraday && adj && adj[i] != null && c ? adj[i] / c : 1;
    candles.push({
      time: intraday ? res.timestamp[i] + offset : res.timestamp[i] + offset,
      open: +(o * f).toFixed(4), high: +(h * f).toFixed(4), low: +(l * f).toFixed(4), close: +(c * f).toFixed(4),
      volume: q.volume[i] || 0,
    });
  }
  // remove horários duplicados
  const uniq = [];
  for (const c of candles) {
    if (uniq.length && uniq[uniq.length - 1].time >= c.time) uniq[uniq.length - 1] = c; else uniq.push(c);
  }
  // trimestral: junta os candles mensais em trimestres (jan-mar, abr-jun, jul-set, out-dez)
  let saida = uniq;
  if (cfg.trimestral) {
    const tri = []; let mesAnt = null;
    for (const c of uniq) {
      const d = new Date(c.time * 1000), chave = d.getUTCFullYear() * 10 + Math.floor(d.getUTCMonth() / 3);
      const mes = d.getUTCFullYear() * 100 + d.getUTCMonth(), repetido = mes === mesAnt; mesAnt = mes; // o Yahoo às vezes repete o mês atual
      const ult = tri[tri.length - 1];
      if (ult && ult._k === chave) { ult.high = Math.max(ult.high, c.high); ult.low = Math.min(ult.low, c.low); ult.close = c.close; if (!repetido) ult.volume += c.volume; }
      else tri.push({ _k: chave, time: Date.UTC(d.getUTCFullYear(), Math.floor(d.getUTCMonth() / 3) * 3, 1) / 1000 + 13 * 3600 + offset, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume });
    }
    saida = tri.map(({ _k, ...c }) => c);
  }
  return {
    simbolo,
    nome: res.meta.longName || res.meta.shortName || simbolo,
    moeda: res.meta.currency,
    bolsa: res.meta.fullExchangeName || res.meta.exchangeName || '',
    preco: res.meta.regularMarketPrice,
    anterior: res.meta.chartPreviousClose,
    intraday,
    candles: saida,
  };
}

async function busca(q) {
  q = String(q || '').trim();
  if (q.length < 2) return [];
  const url = `https://{host}.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=10&newsCount=0&region=BR&lang=pt-BR`;
  const j = await yahoo(url);
  return (j.quotes || [])
    .filter(x => x.symbol)
    .map(x => ({ simbolo: x.symbol.replace(/\.SA$/, ''), nome: x.shortname || x.longname || '', bolsa: x.exchDisp || x.exchange || '' }));
}

async function resumo(lista) {
  const tickers = String(lista || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 30);
  const out = await Promise.all(tickers.map(async t => {
    try {
      const simbolo = normalizaTicker(t);
      const j = await yahoo(`https://{host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(simbolo)}?interval=1d&range=5d`);
      const m = j.chart.result[0].meta;
      const closes = (j.chart.result[0].indicators.quote[0].close || []).filter(v => v != null);
      const ant = closes.length > 1 ? closes[closes.length - 2] : m.chartPreviousClose;
      const preco = m.regularMarketPrice;
      return { ticker: t, preco, ant, var: ant ? preco - ant : null, variacao: ant ? (preco / ant - 1) * 100 : null, nome: m.shortName || m.longName || '' };
    } catch { return { ticker: t, preco: null, variacao: null }; }
  }));
  return out;
}

async function detalhe(ticker) {
  const simbolo = normalizaTicker(ticker);
  const j = await yahoo(`https://{host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(simbolo)}?interval=1d&range=3mo`);
  const r = j.chart.result[0], m = r.meta, q = r.indicators.quote[0];
  const closes = (q.close || []).filter(v => v != null);
  const vols = (q.volume || []).filter(v => v != null);
  const ult30 = vols.slice(-30);
  const ant = closes.length > 1 ? closes[closes.length - 2] : m.chartPreviousClose;
  return {
    ticker, simbolo, nome: m.longName || m.shortName || simbolo, bolsa: m.fullExchangeName || m.exchangeName || '',
    moeda: m.currency, preco: m.regularMarketPrice, ant,
    var: ant ? m.regularMarketPrice - ant : null, variacao: ant ? (m.regularMarketPrice / ant - 1) * 100 : null,
    hora: m.regularMarketTime, volume: m.regularMarketVolume || vols[vols.length - 1] || 0,
    volMedio: ult30.length ? ult30.reduce((a, b) => a + b, 0) / ult30.length : 0,
    max52: m.fiftyTwoWeekHigh, min52: m.fiftyTwoWeekLow, maxDia: m.regularMarketDayHigh, minDia: m.regularMarketDayLow,
  };
}

const TIPOS = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };

function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (u.pathname === '/saude') return json(res, 200, { ok: true });
    if (u.pathname === '/api/cotacoes') return json(res, 200, await cotacoes(u.searchParams.get('ticker'), u.searchParams.get('tf')));
    if (u.pathname === '/api/resumo') return json(res, 200, await resumo(u.searchParams.get('tickers')));
    if (u.pathname === '/api/detalhe') return json(res, 200, await detalhe(u.searchParams.get('ticker')));
    if (u.pathname === '/api/busca') return json(res, 200, await busca(u.searchParams.get('q')));
    let arq = u.pathname === '/' ? '/index.html' : u.pathname;
    const full = path.normalize(path.join(PUBLIC, arq));
    if (!full.startsWith(PUBLIC) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404); return res.end('Não encontrado');
    }
    res.writeHead(200, { 'Content-Type': TIPOS[path.extname(full)] || 'application/octet-stream' });
    fs.createReadStream(full).pipe(res);
  } catch (e) {
    json(res, e.status || 502, { erro: e.message || 'Falha ao buscar dados' });
  }
}).listen(PORT, () => console.log('Gráficos B3 na porta ' + PORT));
