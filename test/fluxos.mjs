// Teste dos fluxos completos com um banco D1 simulado (SQLite local).
// Não toca na conta real: senha, login, site, coleta e estatísticas.
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/worker.js';

const sqlite = new DatabaseSync(':memory:');
const DB = {
  prepare(sql) {
    let params = [];
    const stmt = {
      bind(...p) { params = p; return stmt; },
      async first() { return sqlite.prepare(sql).get(...params) || null; },
      async all() { return { results: sqlite.prepare(sql).all(...params) }; },
      async run() { sqlite.prepare(sql).run(...params); return { success: true }; },
    };
    return stmt;
  },
};
const env = { DB, APP_NAME: 'Visitas Livres', ADMIN_EMAIL: 'dono@exemplo.com.br', RESEND_FROM: '' };
const base = 'https://visitas-livres.exemplo.workers.dev';
const chamar = (caminho, opcoes = {}) => worker.fetch(new Request(base + caminho, opcoes), env);
const post = (caminho, corpo, extra = {}) => chamar(caminho, {
  method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body: JSON.stringify(corpo),
});

// Painel e status inicial
let r = await chamar('/');
assert.equal(r.status, 200);
assert.match(await r.text(), /Visitas Livres/);
r = await chamar('/api/status');
assert.deepEqual(await r.json(), { contaCriada: false, logado: false, app: 'Visitas Livres' });

// E-mail não autorizado não cria a conta
r = await post('/api/primeiro-acesso', { email: 'outro@exemplo.com', senha: 'senha-forte-123' });
assert.equal(r.status, 403);

// Primeiro acesso cria a senha e já entra
r = await post('/api/primeiro-acesso', { email: 'dono@exemplo.com.br', senha: 'senha-forte-123' });
assert.equal(r.status, 200);
const cookie = r.headers.get('set-cookie').split(';')[0];
assert.match(cookie, /^vl_sessao=[a-f0-9]+$/);

// Segundo primeiro acesso é recusado; login errado é recusado; login certo entra
r = await post('/api/primeiro-acesso', { email: 'dono@exemplo.com.br', senha: 'outra-senha-123' });
assert.equal(r.status, 409);
r = await post('/api/login', { email: 'dono@exemplo.com.br', senha: 'errada' });
assert.equal(r.status, 401);
r = await post('/api/login', { email: 'dono@exemplo.com.br', senha: 'senha-forte-123' });
assert.equal(r.status, 200);

// Sem login, estatísticas são recusadas
r = await chamar('/api/estatisticas?dias=30');
assert.equal(r.status, 401);

// Cadastrar site e coletar visitas
r = await post('/api/sites', { nome: 'Meu Site', dominio: 'meusite.com.br' }, { cookie });
assert.equal(r.status, 200);
const { site } = await r.json();
const uaCelular = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36';
const coletar = (pagina, origem) => chamar('/api/coletar', {
  method: 'POST',
  headers: { origin: 'https://meusite.com.br', 'user-agent': uaCelular, 'cf-connecting-ip': '203.0.113.10' },
  body: JSON.stringify({ site: site.id, pagina, origem }),
});
assert.equal((await coletar('/', 'https://www.google.com/')).status, 204);
assert.equal((await coletar('/imovel/', 'https://meusite.com.br/')).status, 204);
// Robô não conta; origem de outro domínio é recusada
r = await chamar('/api/coletar', {
  method: 'POST', headers: { origin: 'https://meusite.com.br', 'user-agent': 'Googlebot/2.1' },
  body: JSON.stringify({ site: site.id, pagina: '/', origem: '' }),
});
assert.equal(r.status, 204);
r = await chamar('/api/coletar', {
  method: 'POST', headers: { origin: 'https://outrosite.com', 'user-agent': uaCelular },
  body: JSON.stringify({ site: site.id, pagina: '/', origem: '' }),
});
assert.equal(r.status, 403);

// Estatísticas refletem as 2 visitas, 1 visitante, origem Google + Direto
r = await chamar('/api/estatisticas?dias=30&site=todos', { headers: { cookie } });
const stats = await r.json();
assert.equal(stats.visitas, 2);
assert.equal(stats.visitantes, 1);
assert.equal(stats.serie.length, 30);
assert.equal(stats.serie[29].visitas, 2);
assert.deepEqual(stats.origens.map((o) => o.nome).sort(), ['Direto', 'google.com']);
assert.equal(stats.aparelhos[0].nome, 'Celular');
assert.equal(stats.ultimos30min.visitas, 2);

// Hoje: série por hora
r = await chamar('/api/estatisticas?dias=1', { headers: { cookie } });
assert.equal((await r.json()).serie.length, 24);

// Esqueci a senha sem Resend configurado avisa, sem vazar se o e-mail existe
r = await post('/api/esqueci-senha', { email: 'dono@exemplo.com.br' });
assert.equal(r.status, 503);
r = await post('/api/esqueci-senha', { email: 'ninguem@exemplo.com' });
assert.equal(r.status, 200);

// Apagar o site apaga as visitas dele
r = await chamar('/api/sites/' + site.id, { method: 'DELETE', headers: { cookie } });
assert.equal(r.status, 200);
r = await chamar('/api/estatisticas?dias=30', { headers: { cookie } });
assert.equal((await r.json()).visitas, 0);

console.log('Fluxos completos: todos os testes passaram.');
