import assert from 'node:assert';
import { analisarUA, dominioDe, inicioDoDiaSP, partesSP } from '../src/worker.js';

// Aparelho / navegador / sistema
const celular = analisarUA('Mozilla/5.0 (Linux; Android 14; SM-A155M) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36');
assert.equal(celular.aparelho, 'Celular');
assert.equal(celular.navegador, 'Chrome');
assert.equal(celular.sistema, 'Android');
assert.equal(celular.robo, false);

const iphone = analisarUA('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1');
assert.equal(iphone.aparelho, 'Celular');
assert.equal(iphone.navegador, 'Safari');
assert.equal(iphone.sistema, 'iOS');

const pc = analisarUA('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 Edg/126.0');
assert.equal(pc.aparelho, 'Computador');
assert.equal(pc.navegador, 'Edge');
assert.equal(pc.sistema, 'Windows');

assert.equal(analisarUA('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)').robo, true);

// Domínio da origem
assert.equal(dominioDe('https://www.google.com/search?q=x'), 'google.com');
assert.equal(dominioDe(''), '');
assert.equal(dominioDe('não é url'), '');

// Dia em São Paulo: 2026-12-20T01:30Z ainda é 19/12 em São Paulo (UTC-3)
const partes = partesSP(new Date('2026-12-20T01:30:00Z'));
assert.equal(partes.dia, '2026-12-19');
assert.equal(partes.hora, 22);
assert.equal(new Date(inicioDoDiaSP('2026-12-19')).toISOString(), '2026-12-19T03:00:00.000Z');

console.log('Todos os testes passaram.');
