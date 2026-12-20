// Visitas Livres — medidor de visitas gratuito e de código aberto.
// Roda inteiro na Cloudflare gratuita: um Worker + um banco D1.
// Sem cookie e sem identificar a pessoa: o IP nunca é guardado; para contar
// visitantes únicos do dia usamos um código (hash) que muda todo dia.

const APP_PADRAO = 'Visitas Livres';
const FUSO = 'America/Sao_Paulo';

// ---------------------------------------------------------------- utilidades

function json(dados, status = 200, extra = {}) {
  return new Response(JSON.stringify(dados), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

function hex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256(texto) {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texto)));
}

function aleatorio(n = 32) {
  return hex(crypto.getRandomValues(new Uint8Array(n)));
}

// Data/hora no fuso de São Paulo, para o "hoje" do painel bater com o dia real.
export function partesSP(agora = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', hourCycle: 'h23',
  });
  const p = {};
  for (const parte of fmt.formatToParts(agora)) p[parte.type] = parte.value;
  return { dia: p.year + '-' + p.month + '-' + p.day, hora: Number(p.hour) % 24 };
}

// Início do dia (00:00 em São Paulo) em milissegundos. São Paulo é UTC-3
// o ano todo desde 2019 (sem horário de verão).
export function inicioDoDiaSP(diaISO) {
  const [a, m, d] = diaISO.split('-').map(Number);
  return Date.UTC(a, m - 1, d, 3, 0, 0);
}

export function analisarUA(ua = '') {
  const u = ua.toLowerCase();
  const robo = /bot|crawler|spider|headless|lighthouse|pingdom|uptime|preview|facebookexternalhit|whatsapp|telegram/.test(u);
  let aparelho = 'Computador';
  if (/ipad|tablet|kindle|silk/.test(u) || (/android/.test(u) && !/mobile/.test(u))) aparelho = 'Tablet';
  else if (/mobi|iphone|ipod|android|windows phone/.test(u)) aparelho = 'Celular';
  let navegador = 'Outro';
  if (/edg\//.test(u)) navegador = 'Edge';
  else if (/opr\/|opera/.test(u)) navegador = 'Opera';
  else if (/samsungbrowser/.test(u)) navegador = 'Samsung Internet';
  else if (/firefox|fxios/.test(u)) navegador = 'Firefox';
  else if (/crios|chrome|chromium/.test(u)) navegador = 'Chrome';
  else if (/safari/.test(u)) navegador = 'Safari';
  let sistema = 'Outro';
  if (/android/.test(u)) sistema = 'Android';
  else if (/iphone|ipad|ipod/.test(u)) sistema = 'iOS';
  else if (/windows/.test(u)) sistema = 'Windows';
  else if (/mac os|macintosh/.test(u)) sistema = 'macOS';
  else if (/linux/.test(u)) sistema = 'Linux';
  return { robo, aparelho, navegador, sistema };
}

export function dominioDe(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------- banco (D1)

let bancoPronto = false;
async function prepararBanco(env) {
  if (bancoPronto) return;
  const comandos = [
    `CREATE TABLE IF NOT EXISTS configuracao (chave TEXT PRIMARY KEY, valor TEXT)`,
    `CREATE TABLE IF NOT EXISTS usuario (id INTEGER PRIMARY KEY CHECK (id = 1), email TEXT NOT NULL, senha_hash TEXT NOT NULL, senha_sal TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS sessao (token_hash TEXT PRIMARY KEY, expira INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS redefinicao (token_hash TEXT PRIMARY KEY, expira INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS site (id TEXT PRIMARY KEY, nome TEXT NOT NULL, dominio TEXT NOT NULL, criado INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS visita (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       site_id TEXT NOT NULL, ts INTEGER NOT NULL, dia TEXT NOT NULL, hora INTEGER NOT NULL,
       pagina TEXT NOT NULL, origem TEXT NOT NULL, aparelho TEXT NOT NULL,
       navegador TEXT NOT NULL, sistema TEXT NOT NULL, pais TEXT NOT NULL,
       visitante TEXT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_visita_site_ts ON visita (site_id, ts)`,
    `CREATE INDEX IF NOT EXISTS idx_visita_ts ON visita (ts)`,
  ];
  for (const sql of comandos) await env.DB.prepare(sql).run();
  const sal = await env.DB.prepare(`SELECT valor FROM configuracao WHERE chave = 'sal_visitante'`).first();
  if (!sal) {
    await env.DB.prepare(`INSERT INTO configuracao (chave, valor) VALUES ('sal_visitante', ?)`).bind(aleatorio(24)).run();
  }
  bancoPronto = true;
}

async function salVisitante(env) {
  const linha = await env.DB.prepare(`SELECT valor FROM configuracao WHERE chave = 'sal_visitante'`).first();
  return linha ? linha.valor : 'visitas-livres';
}

// ---------------------------------------------------------------- senha/login

async function derivarSenha(senha, salHex) {
  const sal = Uint8Array.from(salHex.match(/.{2}/g).map((h) => parseInt(h, 16)));
  const chave = await crypto.subtle.importKey('raw', new TextEncoder().encode(senha), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: sal, iterations: 100000, hash: 'SHA-256' }, chave, 256);
  return hex(bits);
}

function comparacaoSegura(a, b) {
  if (a.length !== b.length) return false;
  let dif = 0;
  for (let i = 0; i < a.length; i++) dif |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return dif === 0;
}

async function criarSessao(env) {
  const token = aleatorio(32);
  const expira = Date.now() + 30 * 24 * 60 * 60 * 1000;
  await env.DB.prepare(`INSERT INTO sessao (token_hash, expira) VALUES (?, ?)`).bind(await sha256(token), expira).run();
  return token;
}

function cookieSessao(token, maxAge = 30 * 24 * 60 * 60) {
  return 'vl_sessao=' + token + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + maxAge;
}

async function logado(env, req) {
  const cookie = req.headers.get('cookie') || '';
  const m = cookie.match(/vl_sessao=([a-f0-9]+)/);
  if (!m) return false;
  const linha = await env.DB.prepare(`SELECT expira FROM sessao WHERE token_hash = ?`).bind(await sha256(m[1])).first();
  return Boolean(linha && linha.expira > Date.now());
}

async function lerCorpo(req) {
  try {
    return JSON.parse(await req.text());
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------- coleta

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

async function coletar(env, req) {
  const dados = await lerCorpo(req);
  const siteId = String(dados.site || '').slice(0, 64);
  if (!siteId) return json({ erro: 'site ausente' }, 400, CORS);
  const site = await env.DB.prepare(`SELECT id, dominio FROM site WHERE id = ?`).bind(siteId).first();
  if (!site) return json({ erro: 'site não cadastrado' }, 404, CORS);

  // Só aceita visita vinda do domínio cadastrado (ou de teste local).
  const origemReq = req.headers.get('origin') || '';
  if (origemReq) {
    const host = dominioDe(origemReq);
    const dominioSite = site.dominio.replace(/^www\./, '').toLowerCase();
    const local = host === 'localhost' || host === '127.0.0.1';
    if (!local && host !== dominioSite && !host.endsWith('.' + dominioSite)) {
      return json({ erro: 'origem não autorizada' }, 403, CORS);
    }
  }

  const ua = req.headers.get('user-agent') || '';
  const info = analisarUA(ua);
  if (info.robo) return new Response(null, { status: 204, headers: CORS });

  let pagina = String(dados.pagina || '/').slice(0, 300);
  try { pagina = new URL(pagina, 'https://exemplo.com').pathname; } catch { pagina = '/'; }

  const refHost = dominioDe(String(dados.origem || ''));
  const dominioSite = site.dominio.replace(/^www\./, '').toLowerCase();
  const origem = !refHost || refHost === dominioSite || refHost.endsWith('.' + dominioSite) ? 'Direto' : refHost;

  const agora = new Date();
  const { dia, hora } = partesSP(agora);
  const ip = req.headers.get('cf-connecting-ip') || '';
  // Código do visitante: muda todo dia, não guarda IP nem identifica a pessoa.
  const visitante = await sha256((await salVisitante(env)) + '|' + dia + '|' + siteId + '|' + ip + '|' + ua);
  const pais = (req.cf && req.cf.country) || '??';

  // Evita duplicar o mesmo carregamento (clique duplo, recarregar rápido).
  const recente = await env.DB.prepare(
    `SELECT id FROM visita WHERE site_id = ? AND visitante = ? AND pagina = ? AND ts > ? LIMIT 1`
  ).bind(siteId, visitante, pagina, Date.now() - 2000).first();
  if (recente) return new Response(null, { status: 204, headers: CORS });

  await env.DB.prepare(
    `INSERT INTO visita (site_id, ts, dia, hora, pagina, origem, aparelho, navegador, sistema, pais, visitante)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(siteId, Date.now(), dia, hora, pagina, origem, info.aparelho, info.navegador, info.sistema, pais, visitante).run();
  return new Response(null, { status: 204, headers: CORS });
}

// ---------------------------------------------------------------- conta

async function usuarioAtual(env) {
  return env.DB.prepare(`SELECT email FROM usuario WHERE id = 1`).first();
}

async function primeiroAcesso(env, req) {
  if (await usuarioAtual(env)) return json({ erro: 'A conta já foi criada. Faça login.' }, 409);
  const { email, senha } = await lerCorpo(req);
  const emailLimpo = String(email || '').trim().toLowerCase();
  const autorizado = String(env.ADMIN_EMAIL || '').trim().toLowerCase();
  if (autorizado && emailLimpo !== autorizado) {
    return json({ erro: 'Use o e-mail autorizado na instalação (' + autorizado + ').' }, 403);
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailLimpo)) return json({ erro: 'E-mail inválido.' }, 400);
  if (String(senha || '').length < 8) return json({ erro: 'A senha precisa de pelo menos 8 caracteres.' }, 400);
  const sal = aleatorio(16);
  const hash = await derivarSenha(String(senha), sal);
  await env.DB.prepare(`INSERT INTO usuario (id, email, senha_hash, senha_sal) VALUES (1, ?, ?, ?)`)
    .bind(emailLimpo, hash, sal).run();
  const token = await criarSessao(env);
  return json({ ok: true }, 200, { 'set-cookie': cookieSessao(token) });
}

async function login(env, req) {
  const { email, senha } = await lerCorpo(req);
  const u = await env.DB.prepare(`SELECT email, senha_hash, senha_sal FROM usuario WHERE id = 1`).first();
  if (!u) return json({ erro: 'Conta ainda não criada.' }, 404);
  const hash = await derivarSenha(String(senha || ''), u.senha_sal);
  if (String(email || '').trim().toLowerCase() !== u.email || !comparacaoSegura(hash, u.senha_hash)) {
    return json({ erro: 'E-mail ou senha incorretos.' }, 401);
  }
  const token = await criarSessao(env);
  return json({ ok: true }, 200, { 'set-cookie': cookieSessao(token) });
}

async function esqueciSenha(env, req, url) {
  const { email } = await lerCorpo(req);
  const u = await usuarioAtual(env);
  const generico = { ok: true, mensagem: 'Se o e-mail estiver certo, o link de redefinição chega em instantes.' };
  if (!u || String(email || '').trim().toLowerCase() !== u.email) return json(generico);
  if (!env.RESEND_API_KEY) {
    return json({ erro: 'A recuperação por e-mail ainda não foi ativada nesta instalação (falta a chave do Resend).' }, 503);
  }
  const token = aleatorio(32);
  await env.DB.prepare(`INSERT INTO redefinicao (token_hash, expira) VALUES (?, ?)`)
    .bind(await sha256(token), Date.now() + 60 * 60 * 1000).run();
  const link = url.origin + '/?redefinir=' + token;
  const remetente = env.RESEND_FROM || 'Visitas Livres <onboarding@resend.dev>';
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + env.RESEND_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({
      from: remetente, to: [u.email],
      subject: 'Redefinir a senha do Visitas Livres',
      text: 'Para criar uma senha nova no seu medidor de visitas, abra este link (vale por 1 hora):\n\n' + link + '\n\nSe não foi você que pediu, ignore este e-mail.',
    }),
  });
  if (!r.ok) return json({ erro: 'Não foi possível enviar o e-mail agora. Tente de novo em alguns minutos.' }, 502);
  return json(generico);
}

async function redefinirSenha(env, req) {
  const { token, senha } = await lerCorpo(req);
  if (String(senha || '').length < 8) return json({ erro: 'A senha precisa de pelo menos 8 caracteres.' }, 400);
  const hashToken = await sha256(String(token || ''));
  const linha = await env.DB.prepare(`SELECT expira FROM redefinicao WHERE token_hash = ?`).bind(hashToken).first();
  if (!linha || linha.expira < Date.now()) return json({ erro: 'Link vencido ou já usado. Peça um novo.' }, 400);
  const sal = aleatorio(16);
  const hash = await derivarSenha(String(senha), sal);
  await env.DB.prepare(`UPDATE usuario SET senha_hash = ?, senha_sal = ? WHERE id = 1`).bind(hash, sal).run();
  await env.DB.prepare(`DELETE FROM redefinicao WHERE token_hash = ?`).bind(hashToken).run();
  await env.DB.prepare(`DELETE FROM sessao`).run();
  return json({ ok: true });
}

// ---------------------------------------------------------------- sites

async function listarSites(env) {
  const { results } = await env.DB.prepare(
    `SELECT s.id, s.nome, s.dominio, s.criado,
            (SELECT COUNT(*) FROM visita v WHERE v.site_id = s.id) AS visitas
     FROM site s ORDER BY s.criado`
  ).all();
  return json({ sites: results });
}

async function criarSite(env, req) {
  const { nome, dominio } = await lerCorpo(req);
  const nomeLimpo = String(nome || '').trim().slice(0, 80);
  const dominioLimpo = dominioDe('https://' + String(dominio || '').trim().replace(/^https?:\/\//, ''));
  if (!nomeLimpo) return json({ erro: 'Informe o nome do site.' }, 400);
  if (!dominioLimpo || !dominioLimpo.includes('.')) return json({ erro: 'Informe o domínio do site, ex.: meusite.com.br' }, 400);
  const id = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO site (id, nome, dominio, criado) VALUES (?, ?, ?, ?)`)
    .bind(id, nomeLimpo, dominioLimpo, Date.now()).run();
  return json({ ok: true, site: { id, nome: nomeLimpo, dominio: dominioLimpo } });
}

async function apagarSite(env, id) {
  await env.DB.prepare(`DELETE FROM visita WHERE site_id = ?`).bind(id).run();
  await env.DB.prepare(`DELETE FROM site WHERE id = ?`).bind(id).run();
  return json({ ok: true });
}

// ---------------------------------------------------------------- estatísticas

async function estatisticas(env, url) {
  const dias = [1, 7, 30, 90].includes(Number(url.searchParams.get('dias')))
    ? Number(url.searchParams.get('dias')) : 30;
  const site = url.searchParams.get('site') || 'todos';
  const { dia: hoje } = partesSP();
  const inicio = inicioDoDiaSP(hoje) - (dias - 1) * 24 * 60 * 60 * 1000;
  const filtroSite = site !== 'todos' ? ' AND site_id = ?' : '';
  const binds = site !== 'todos' ? [inicio, site] : [inicio];
  const q = (sql) => env.DB.prepare(sql).bind(...binds);

  const totais = await q(
    `SELECT COUNT(*) AS visitas, COUNT(DISTINCT visitante || '|' || dia) AS visitantes
     FROM visita WHERE ts >= ?` + filtroSite
  ).first();

  let serie;
  if (dias === 1) {
    const { results } = await q(
      `SELECT hora AS rotulo, COUNT(*) AS visitas FROM visita WHERE ts >= ?` + filtroSite + ` GROUP BY hora`
    ).all();
    const porHora = new Map(results.map((r) => [r.rotulo, r.visitas]));
    serie = Array.from({ length: 24 }, (_, h) => ({ rotulo: h + 'h', visitas: porHora.get(h) || 0 }));
  } else {
    const { results } = await q(
      `SELECT dia AS rotulo, COUNT(*) AS visitas, COUNT(DISTINCT visitante) AS visitantes
       FROM visita WHERE ts >= ?` + filtroSite + ` GROUP BY dia ORDER BY dia`
    ).all();
    const porDia = new Map(results.map((r) => [r.rotulo, r]));
    serie = [];
    for (let i = dias - 1; i >= 0; i--) {
      const d = new Date(inicioDoDiaSP(hoje) - i * 24 * 60 * 60 * 1000 + 12 * 60 * 60 * 1000);
      const rotulo = partesSP(d).dia;
      const linha = porDia.get(rotulo);
      serie.push({ rotulo, visitas: linha ? linha.visitas : 0, visitantes: linha ? linha.visitantes : 0 });
    }
  }

  const lista = async (coluna, limite = 10) => {
    const { results } = await q(
      `SELECT ${coluna} AS nome, COUNT(*) AS visitas FROM visita WHERE ts >= ?` + filtroSite +
      ` GROUP BY ${coluna} ORDER BY visitas DESC LIMIT ${limite}`
    ).all();
    return results;
  };

  const agora30 = Date.now() - 30 * 60 * 1000;
  const recentesBinds = site !== 'todos' ? [agora30, site] : [agora30];
  const recentes = await env.DB.prepare(
    `SELECT COUNT(*) AS visitas, COUNT(DISTINCT visitante) AS visitantes FROM visita WHERE ts >= ?` + filtroSite
  ).bind(...recentesBinds).first();

  return json({
    dias, site,
    visitas: totais.visitas, visitantes: totais.visitantes,
    serie,
    paginas: await lista('pagina'),
    origens: await lista('origem'),
    aparelhos: await lista('aparelho'),
    navegadores: await lista('navegador'),
    sistemas: await lista('sistema'),
    paises: await lista('pais'),
    ultimos30min: recentes,
  });
}

// ---------------------------------------------------------------- script

function scriptMedicao(url) {
  const corpo = `(function () {
  var script = document.currentScript;
  var site = script && script.getAttribute('data-site');
  if (!site) return;
  if (navigator.doNotTrack === '1') return;
  var base = new URL(script.src).origin;
  var ultima = '';
  function enviar() {
    var pagina = location.pathname;
    if (pagina === ultima) return;
    ultima = pagina;
    var dados = JSON.stringify({ site: site, pagina: pagina, origem: document.referrer || '' });
    if (navigator.sendBeacon) {
      navigator.sendBeacon(base + '/api/coletar', new Blob([dados], { type: 'text/plain' }));
    } else {
      fetch(base + '/api/coletar', { method: 'POST', body: dados, keepalive: true }).catch(function () {});
    }
  }
  enviar();
  // Sites de página única (SPA): registra a troca de endereço sem recarregar.
  var push = history.pushState;
  history.pushState = function () { push.apply(this, arguments); setTimeout(enviar, 50); };
  addEventListener('popstate', function () { setTimeout(enviar, 50); });
})();`;
  return new Response(corpo, {
    headers: {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'public, max-age=3600',
    },
  });
}

// ---------------------------------------------------------------- painel

function painel(env) {
  const app = env.APP_NAME || APP_PADRAO;
  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${app} — visitas dos seus sites</title>
<meta name="description" content="Medidor de visitas gratuito e de código aberto, sem cookie e sem identificar a pessoa.">
<meta name="robots" content="noindex, nofollow">
<style>
  :root { --verde:#0a5c64; --verde-escuro:#073f45; --dourado:#c9a227; --fundo:#f4f6f6; --cartao:#fff; --texto:#1c2b2d; --suave:#5c6f72; --borda:#dde5e6; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; background:var(--fundo); color:var(--texto); }
  header { background:linear-gradient(135deg,var(--verde-escuro),var(--verde)); color:#fff; padding:1rem; }
  .wrap { max-width:1080px; margin:0 auto; padding:0 1rem; }
  header .wrap { display:flex; align-items:center; justify-content:space-between; gap:1rem; flex-wrap:wrap; padding:0; }
  h1 { font-size:1.35rem; margin:0; } h1 small { display:block; font-size:.8rem; font-weight:400; opacity:.85; }
  h2 { font-size:1.05rem; margin:0 0 .75rem; }
  main { padding:1.25rem 0 3rem; }
  .cartao { background:var(--cartao); border:1px solid var(--borda); border-radius:14px; padding:1rem; margin-bottom:1rem; }
  .grade { display:grid; grid-template-columns:repeat(auto-fit,minmax(240px,1fr)); gap:1rem; }
  .numeros { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:1rem; }
  .numero { font-size:2rem; font-weight:700; color:var(--verde-escuro); line-height:1.1; }
  .rotulo { color:var(--suave); font-size:.85rem; }
  label { display:block; font-size:.85rem; color:var(--suave); margin:.6rem 0 .25rem; }
  input, select { width:100%; padding:.6rem .7rem; border:1px solid var(--borda); border-radius:9px; font-size:1rem; background:#fff; }
  button { background:var(--verde); color:#fff; border:0; border-radius:9px; padding:.6rem 1rem; font-size:.95rem; cursor:pointer; }
  button:hover { background:var(--verde-escuro); }
  button.secundario { background:#fff; color:var(--verde-escuro); border:1px solid var(--borda); }
  button.perigo { background:#fff; color:#b3261e; border:1px solid #ecc9c7; padding:.35rem .6rem; font-size:.8rem; }
  .linha { display:flex; gap:.75rem; flex-wrap:wrap; align-items:end; }
  .linha > div { flex:1; min-width:160px; }
  .filtros { display:flex; gap:.75rem; flex-wrap:wrap; align-items:end; }
  .filtros > div { min-width:180px; }
  .periodos button { background:#fff; color:var(--verde-escuro); border:1px solid var(--borda); }
  .periodos button.ativo { background:var(--verde); color:#fff; border-color:var(--verde); }
  .grafico { display:flex; align-items:flex-end; gap:3px; height:150px; margin-top:.5rem; }
  .barra { flex:1; min-width:4px; background:var(--verde); border-radius:4px 4px 0 0; position:relative; }
  .barra:hover { background:var(--dourado); }
  .eixo { display:flex; justify-content:space-between; color:var(--suave); font-size:.75rem; margin-top:.35rem; }
  ul.lista { list-style:none; margin:0; padding:0; }
  ul.lista li { display:flex; justify-content:space-between; gap:1rem; padding:.4rem 0; border-bottom:1px solid var(--borda); font-size:.92rem; }
  ul.lista li:last-child { border-bottom:0; }
  ul.lista .nome { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  ul.lista .valor { font-weight:600; }
  .vazio { color:var(--suave); font-size:.92rem; }
  .erro { background:#fdecea; color:#8c1d18; border-radius:9px; padding:.6rem .8rem; margin:.75rem 0; display:none; }
  .ok { background:#e6f4ea; color:#14532d; border-radius:9px; padding:.6rem .8rem; margin:.75rem 0; display:none; }
  code.codigo { display:block; background:#0d2225; color:#d7f0f2; padding:.8rem; border-radius:9px; font-size:.8rem; overflow-x:auto; white-space:pre; margin:.5rem 0; }
  .site-item { border:1px solid var(--borda); border-radius:11px; padding:.8rem; margin-bottom:.75rem; }
  .site-topo { display:flex; justify-content:space-between; align-items:center; gap:1rem; flex-wrap:wrap; }
  .oculto { display:none !important; }
  .centro { max-width:420px; margin:2.5rem auto; }
  a { color:var(--verde); }
  footer { color:var(--suave); font-size:.82rem; text-align:center; padding:1rem; }
</style>
</head>
<body>
<header><div class="wrap">
  <h1>${app}<small>Visitas dos seus sites, sem cookie e sem identificar a pessoa</small></h1>
  <button id="sair" class="secundario oculto">Sair</button>
</div></header>
<main class="wrap">
  <section id="tela-conta" class="cartao centro oculto">
    <h2 id="conta-titulo">Entrar</h2>
    <p class="vazio" id="conta-texto"></p>
    <div class="erro" id="conta-erro"></div>
    <div class="ok" id="conta-ok"></div>
    <form id="form-conta">
      <label for="email">E-mail</label>
      <input id="email" type="email" autocomplete="username" required>
      <label for="senha">Senha</label>
      <input id="senha" type="password" autocomplete="current-password" required>
      <p><button type="submit" id="conta-botao" style="width:100%">Entrar</button></p>
    </form>
    <p class="vazio"><a href="#" id="esqueci">Esqueci minha senha</a></p>
  </section>

  <section id="tela-redefinir" class="cartao centro oculto">
    <h2>Criar senha nova</h2>
    <div class="erro" id="redefinir-erro"></div>
    <form id="form-redefinir">
      <label for="nova-senha">Senha nova (mínimo 8 caracteres)</label>
      <input id="nova-senha" type="password" autocomplete="new-password" required>
      <p><button type="submit" style="width:100%">Salvar senha nova</button></p>
    </form>
  </section>

  <section id="tela-painel" class="oculto">
    <div class="cartao">
      <div class="filtros">
        <div><label for="filtro-site">Site</label><select id="filtro-site"><option value="todos">Todos os sites</option></select></div>
        <div><label>Período</label>
          <div class="periodos" id="periodos">
            <button data-dias="1">Hoje</button>
            <button data-dias="7">7 dias</button>
            <button data-dias="30" class="ativo">30 dias</button>
            <button data-dias="90">90 dias</button>
          </div>
        </div>
      </div>
    </div>

    <div class="numeros" style="margin-bottom:1rem">
      <div class="cartao"><div class="numero" id="num-visitas">–</div><div class="rotulo">Visitas (páginas vistas)</div></div>
      <div class="cartao"><div class="numero" id="num-visitantes">–</div><div class="rotulo">Visitantes (por dia, somados)</div></div>
      <div class="cartao"><div class="numero" id="num-agora">–</div><div class="rotulo">Visitas nos últimos 30 minutos</div></div>
    </div>

    <div class="cartao">
      <h2>Visitas no período</h2>
      <div class="grafico" id="grafico"></div>
      <div class="eixo"><span id="eixo-inicio"></span><span id="eixo-fim"></span></div>
    </div>

    <div class="grade">
      <div class="cartao"><h2>Páginas mais vistas</h2><ul class="lista" id="lista-paginas"></ul></div>
      <div class="cartao"><h2>De onde vieram</h2><ul class="lista" id="lista-origens"></ul></div>
      <div class="cartao"><h2>Aparelhos</h2><ul class="lista" id="lista-aparelhos"></ul></div>
      <div class="cartao"><h2>Navegadores</h2><ul class="lista" id="lista-navegadores"></ul></div>
      <div class="cartao"><h2>Sistemas</h2><ul class="lista" id="lista-sistemas"></ul></div>
      <div class="cartao"><h2>Países</h2><ul class="lista" id="lista-paises"></ul></div>
    </div>

    <div class="cartao">
      <h2>Meus sites</h2>
      <div id="sites"></div>
      <h2 style="margin-top:1.25rem">Adicionar um site</h2>
      <div class="erro" id="site-erro"></div>
      <form id="form-site" class="linha">
        <div><label for="site-nome">Nome do site</label><input id="site-nome" placeholder="Ex.: Imobiliária em Santos" required></div>
        <div><label for="site-dominio">Domínio</label><input id="site-dominio" placeholder="Ex.: imobiliariaemsantos.com.br" required></div>
        <button type="submit">Adicionar site</button>
      </form>
      <p class="vazio">Depois de adicionar, copie o código que aparece e cole no site, antes do fechamento da página. Sem limite de sites.</p>
    </div>
  </section>
</main>
<footer>${app} — gratuito e de código aberto (MIT). Sem cookie, sem guardar IP, sem identificar a pessoa.</footer>
<script>
var estado = { dias: 30, site: 'todos', contaCriada: false };
function $(id) { return document.getElementById(id); }
function esc(t) { return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
function mostrar(el, texto) { el.textContent = texto; el.style.display = texto ? 'block' : 'none'; }
async function api(caminho, opcoes) {
  var r = await fetch(caminho, Object.assign({ headers: { 'content-type': 'application/json' } }, opcoes || {}));
  var dados = {};
  try { dados = await r.json(); } catch (e) {}
  if (!r.ok) throw new Error(dados.erro || 'Algo deu errado. Tente de novo.');
  return dados;
}
function codigoDoSite(site) {
  return '<script defer src="' + location.origin + '/script.js" data-site="' + site.id + '"><' + '/script>';
}
async function iniciar() {
  var params = new URLSearchParams(location.search);
  if (params.get('redefinir')) {
    $('tela-redefinir').classList.remove('oculto');
    $('form-redefinir').addEventListener('submit', async function (ev) {
      ev.preventDefault();
      try {
        await api('/api/redefinir-senha', { method: 'POST', body: JSON.stringify({ token: params.get('redefinir'), senha: $('nova-senha').value }) });
        location.href = '/';
      } catch (e) { mostrar($('redefinir-erro'), e.message); }
    });
    return;
  }
  var status = await api('/api/status');
  estado.contaCriada = status.contaCriada;
  if (status.logado) { abrirPainel(); return; }
  $('tela-conta').classList.remove('oculto');
  if (!status.contaCriada) {
    $('conta-titulo').textContent = 'Criar sua senha';
    $('conta-texto').textContent = 'Primeiro acesso: informe seu e-mail e crie a senha do painel.';
    $('conta-botao').textContent = 'Criar senha e entrar';
    $('senha').setAttribute('autocomplete', 'new-password');
    $('esqueci').style.display = 'none';
  }
}
$('form-conta').addEventListener('submit', async function (ev) {
  ev.preventDefault();
  mostrar($('conta-erro'), '');
  try {
    var caminho = estado.contaCriada ? '/api/login' : '/api/primeiro-acesso';
    await api(caminho, { method: 'POST', body: JSON.stringify({ email: $('email').value, senha: $('senha').value }) });
    $('tela-conta').classList.add('oculto');
    abrirPainel();
  } catch (e) { mostrar($('conta-erro'), e.message); }
});
$('esqueci').addEventListener('click', async function (ev) {
  ev.preventDefault();
  mostrar($('conta-erro'), ''); mostrar($('conta-ok'), '');
  if (!$('email').value) { mostrar($('conta-erro'), 'Informe seu e-mail acima e clique de novo.'); return; }
  try {
    var r = await api('/api/esqueci-senha', { method: 'POST', body: JSON.stringify({ email: $('email').value }) });
    mostrar($('conta-ok'), r.mensagem || 'Link enviado.');
  } catch (e) { mostrar($('conta-erro'), e.message); }
});
$('sair').addEventListener('click', async function () {
  await api('/api/logout', { method: 'POST', body: '{}' });
  location.reload();
});
async function abrirPainel() {
  $('tela-painel').classList.remove('oculto');
  $('sair').classList.remove('oculto');
  await carregarSites();
  await carregarEstatisticas();
}
async function carregarSites() {
  var dados = await api('/api/sites');
  var seletor = $('filtro-site');
  var atual = seletor.value;
  seletor.innerHTML = '<option value="todos">Todos os sites</option>' + dados.sites.map(function (s) {
    return '<option value="' + esc(s.id) + '">' + esc(s.nome) + '</option>';
  }).join('');
  seletor.value = atual || 'todos';
  $('sites').innerHTML = dados.sites.length ? dados.sites.map(function (s) {
    return '<div class="site-item"><div class="site-topo"><div><strong>' + esc(s.nome) + '</strong> · ' + esc(s.dominio) +
      ' <span class="rotulo">(' + s.visitas + ' visitas no total)</span></div>' +
      '<div><button class="secundario" data-copiar="' + esc(s.id) + '">Copiar código</button> ' +
      '<button class="perigo" data-apagar="' + esc(s.id) + '" data-nome="' + esc(s.nome) + '">Apagar</button></div></div>' +
      '<code class="codigo">' + esc(codigoDoSite(s)) + '</code></div>';
  }).join('') : '<p class="vazio">Nenhum site ainda. Adicione o primeiro abaixo.</p>';
  document.querySelectorAll('[data-copiar]').forEach(function (botao) {
    botao.addEventListener('click', function () {
      var site = dados.sites.find(function (s) { return s.id === botao.getAttribute('data-copiar'); });
      navigator.clipboard.writeText(codigoDoSite(site)).then(function () { botao.textContent = 'Copiado ✓'; });
    });
  });
  document.querySelectorAll('[data-apagar]').forEach(function (botao) {
    botao.addEventListener('click', async function () {
      if (!confirm('Apagar o site ' + botao.getAttribute('data-nome') + ' e todas as visitas dele?')) return;
      await api('/api/sites/' + botao.getAttribute('data-apagar'), { method: 'DELETE' });
      await carregarSites(); await carregarEstatisticas();
    });
  });
}
function preencherLista(id, itens) {
  $(id).innerHTML = itens && itens.length ? itens.map(function (i) {
    return '<li><span class="nome" title="' + esc(i.nome) + '">' + esc(i.nome) + '</span><span class="valor">' + i.visitas + '</span></li>';
  }).join('') : '<li class="vazio">Sem visitas no período.</li>';
}
async function carregarEstatisticas() {
  var dados = await api('/api/estatisticas?dias=' + estado.dias + '&site=' + encodeURIComponent(estado.site));
  $('num-visitas').textContent = dados.visitas;
  $('num-visitantes').textContent = dados.visitantes;
  $('num-agora').textContent = dados.ultimos30min.visitas;
  var maior = Math.max.apply(null, dados.serie.map(function (s) { return s.visitas; }).concat([1]));
  $('grafico').innerHTML = dados.serie.map(function (s) {
    var altura = Math.max(2, Math.round(s.visitas / maior * 100));
    return '<div class="barra" style="height:' + altura + '%" title="' + esc(s.rotulo) + ': ' + s.visitas + ' visitas"></div>';
  }).join('');
  $('eixo-inicio').textContent = dados.serie.length ? dados.serie[0].rotulo : '';
  $('eixo-fim').textContent = dados.serie.length ? dados.serie[dados.serie.length - 1].rotulo : '';
  preencherLista('lista-paginas', dados.paginas);
  preencherLista('lista-origens', dados.origens);
  preencherLista('lista-aparelhos', dados.aparelhos);
  preencherLista('lista-navegadores', dados.navegadores);
  preencherLista('lista-sistemas', dados.sistemas);
  preencherLista('lista-paises', dados.paises);
}
$('filtro-site').addEventListener('change', function () { estado.site = this.value; carregarEstatisticas(); });
$('periodos').addEventListener('click', function (ev) {
  var botao = ev.target.closest('button'); if (!botao) return;
  document.querySelectorAll('#periodos button').forEach(function (b) { b.classList.remove('ativo'); });
  botao.classList.add('ativo');
  estado.dias = Number(botao.getAttribute('data-dias'));
  carregarEstatisticas();
});
$('form-site').addEventListener('submit', async function (ev) {
  ev.preventDefault();
  mostrar($('site-erro'), '');
  try {
    await api('/api/sites', { method: 'POST', body: JSON.stringify({ nome: $('site-nome').value, dominio: $('site-dominio').value }) });
    $('site-nome').value = ''; $('site-dominio').value = '';
    await carregarSites();
  } catch (e) { mostrar($('site-erro'), e.message); }
});
iniciar();
</script>
</body>
</html>`;
  return new Response(html, {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });
}

// ---------------------------------------------------------------- rotas

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const caminho = url.pathname;
    try {
      if (caminho === '/script.js' || caminho === '/visitas.js') return scriptMedicao(url);
      if (caminho === '/robots.txt') {
        return new Response('User-agent: *\nDisallow: /\n', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      }
      if (caminho === '/llms.txt') {
        return new Response(
          '# ' + (env.APP_NAME || APP_PADRAO) + '\n\nMedidor de visitas gratuito e de código aberto (MIT), ' +
          'rodando na Cloudflare: um Worker + banco D1. Sem cookie, sem guardar IP e sem identificar a pessoa. ' +
          'Painel privado com login; o código de medição fica em /script.js.\n',
          { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      }
      await prepararBanco(env);
      if (caminho === '/api/coletar') {
        if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
        if (req.method === 'POST') return coletar(env, req);
      }
      if (caminho === '/api/status') {
        const u = await usuarioAtual(env);
        return json({ contaCriada: Boolean(u), logado: await logado(env, req), app: env.APP_NAME || APP_PADRAO });
      }
      if (caminho === '/api/primeiro-acesso' && req.method === 'POST') return primeiroAcesso(env, req);
      if (caminho === '/api/login' && req.method === 'POST') return login(env, req);
      if (caminho === '/api/esqueci-senha' && req.method === 'POST') return esqueciSenha(env, req, url);
      if (caminho === '/api/redefinir-senha' && req.method === 'POST') return redefinirSenha(env, req);
      if (caminho === '/api/logout' && req.method === 'POST') {
        const cookie = req.headers.get('cookie') || '';
        const m = cookie.match(/vl_sessao=([a-f0-9]+)/);
        if (m) await env.DB.prepare(`DELETE FROM sessao WHERE token_hash = ?`).bind(await sha256(m[1])).run();
        return json({ ok: true }, 200, { 'set-cookie': cookieSessao('', 0) });
      }
      if (caminho.startsWith('/api/')) {
        if (!(await logado(env, req))) return json({ erro: 'Faça login para continuar.' }, 401);
        if (caminho === '/api/sites' && req.method === 'GET') return listarSites(env);
        if (caminho === '/api/sites' && req.method === 'POST') return criarSite(env, req);
        const apagar = caminho.match(/^\/api\/sites\/([a-f0-9-]+)$/);
        if (apagar && req.method === 'DELETE') return apagarSite(env, apagar[1]);
        if (caminho === '/api/estatisticas') return estatisticas(env, url);
        return json({ erro: 'Não encontrado.' }, 404);
      }
      if (caminho === '/' || caminho === '/index.html') return painel(env);
      return new Response('Não encontrado.', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    } catch (erro) {
      return json({ erro: 'Erro interno. Tente de novo em instantes.' }, 500);
    }
  },
};
