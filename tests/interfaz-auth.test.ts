/**
 * Pruebas de la capa de autenticacion (`src/interfaces/http/auth.ts`).
 *
 * Estrategia: se construyen DOS servidores Fastify con `app.inject` (sin red).
 *  - `appSinAuth`: SIN `AUTH_PASS_HASH` -> replica `npm test`; la API queda
 *    abierta y todos los flujos existentes siguen funcionando.
 *  - `appConAuth`: CON credenciales y secreto de prueba -> `/api/v1/*` exige
 *    cookie firmada, login/logout/me operan y el bloqueo anti fuerza bruta
 *    activa tras 5 intentos fallidos.
 *
 * El contenedor usa un `dataDir` temporal: nunca toca `data/` real.
 */

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';

import { construirServidor } from '../src/server.js';
import { construirContenedor } from '../src/composition/container.js';
import type { Config } from '../src/config/env.js';
import { reiniciarEstadoAuthParaPruebas } from '../src/interfaces/http/auth.js';

const USUARIO = 'jmoreno';
const PASSWORD = 'clave-de-pruebas-2026';
const HASH_VALIDO = createHash('sha256').update(PASSWORD, 'utf8').digest('hex');
const SECRETO = randomUUID() + randomUUID();

const dataDir = await mkdtemp(join(tmpdir(), 'agente-oc-auth-'));

function configurarPruebas(): Config {
  return {
    puerto: 0,
    llmBaseUrl: 'https://llm.invalid/v1',
    llmApiKey: null,
    llmModelo: 'modelo-de-prueba',
    fixturesDir: 'fixtures/reto-03',
    dataDir,
    outDir: dataDir,
    promptPath: 'agent/prompt.md',
    knowledgePath: 'src/knowledge/ordenes-compra.md',
    publicDir: 'public',
    maxBodyBytes: 1048576,
    llmTimeoutMs: 1000,
    maxToolIterations: 6,
    entorno: 'test',
  };
}

let appConAuth: FastifyInstance;
let appSinAuth: FastifyInstance;

before(async () => {
  const contenedor = construirContenedor({ dataDir, config: configurarPruebas() });

  process.env['AUTH_USER'] = USUARIO;
  process.env['AUTH_PASS_HASH'] = HASH_VALIDO;
  process.env['AUTH_SECRET'] = SECRETO;
  appConAuth = (await construirServidor({ contenedor })).app;

  delete process.env['AUTH_PASS_HASH'];
  delete process.env['AUTH_SECRET'];
  delete process.env['AUTH_USER'];
  appSinAuth = (await construirServidor({ contenedor })).app;
});

after(async () => {
  await appConAuth.close();
  await appSinAuth.close();
  delete process.env['AUTH_PASS_HASH'];
  delete process.env['AUTH_SECRET'];
  delete process.env['AUTH_USER'];
  await rm(dataDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1. Modo sin AUTH_PASS_HASH (compatibilidad total con `npm test`)
// ---------------------------------------------------------------------------

test('sin AUTH_PASS_HASH la API /api/v1 sigue abierta (flujo npm test intacto)', async () => {
  const respuesta = await appSinAuth.inject({ method: 'GET', url: '/api/v1/solicitudes?limit=1' });
  assert.equal(respuesta.statusCode, 200);
  assert.equal(respuesta.json().ok, true);
});

test('sin AUTH_PASS_HASH /me expone el perfil base y el login informa que no esta configurado', async () => {
  const perfil = await appSinAuth.inject({ method: 'GET', url: '/api/v1/auth/me' });
  assert.equal(perfil.statusCode, 200);
  assert.equal(perfil.json().ok, true);
  assert.equal(perfil.json().usuario, 'jmoreno');
  assert.equal(perfil.json().nombre, 'James Moreno');
  assert.equal(perfil.json().rol, 'Gerente de Compras');

  const login = await appSinAuth.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { usuario: USUARIO, password: PASSWORD },
  });
  assert.equal(login.statusCode, 409);
  assert.equal(login.json().codigo, 'AUTH_NO_CONFIGURADA');
});

// ---------------------------------------------------------------------------
// 2. Modo blindado (AUTH_PASS_HASH presente)
// ---------------------------------------------------------------------------

test('con auth activa /api/v1/* exige sesion y /health sigue publica', async () => {
  reiniciarEstadoAuthParaPruebas();

  const sinCookie = await appConAuth.inject({ method: 'GET', url: '/api/v1/solicitudes?limit=1' });
  assert.equal(sinCookie.statusCode, 401);
  assert.equal(sinCookie.json().codigo, 'NO_AUTENTICADO');

  const salud = await appConAuth.inject({ method: 'GET', url: '/health' });
  assert.equal(salud.statusCode, 200);
  assert.equal(salud.json().ok, true);
});

test('login correcto emite cookie HttpOnly SameSite=Lax y habilita el acceso a la API', async () => {
  reiniciarEstadoAuthParaPruebas();

  const login = await appConAuth.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { usuario: USUARIO, password: PASSWORD },
  });
  assert.equal(login.statusCode, 200);
  assert.equal(login.json().ok, true);
  assert.equal(login.json().nombre, 'James Moreno');

  const cookie = login.cookies.find((c) => c.name === 'agente_oc_sesion');
  assert.ok(cookie, 'la respuesta debe incluir la cookie de sesion firmada');
  assert.equal(cookie.path, '/');
  assert.equal(cookie.httpOnly, true);
  assert.equal(String(cookie.sameSite).toLowerCase(), 'lax');

  const lista = await appConAuth.inject({
    method: 'GET',
    url: '/api/v1/solicitudes?limit=1',
    headers: { cookie: `${cookie.name}=${cookie.value}` },
  });
  assert.equal(lista.statusCode, 200);
  assert.equal(lista.json().ok, true);

  const perfil = await appConAuth.inject({
    method: 'GET',
    url: '/api/v1/auth/me',
    headers: { cookie: `${cookie.name}=${cookie.value}` },
  });
  assert.equal(perfil.statusCode, 200);
  assert.equal(perfil.json().usuario, USUARIO);
  assert.equal(perfil.json().rol, 'Gerente de Compras');
});

test('la cookie lleva firma HMAC-SHA256 verificable y expiracion de 12 horas', async () => recomputarFirmaYExpiracion());

async function recomputarFirmaYExpiracion(): Promise<void> {
  reiniciarEstadoAuthParaPruebas();

  const login = await appConAuth.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { usuario: USUARIO, password: PASSWORD },
  });
  const valor = login.cookies.find((c) => c.name === 'agente_oc_sesion')?.value ?? '';
  const partes = valor.split('.');
  assert.equal(partes.length, 4);
  const [prefijo, carga, expiracion, firma] = partes;
  assert.equal(prefijo, 'v1');
  assert.equal(Buffer.from(carga ?? '', 'base64url').toString('utf8'), USUARIO);
  const firmaEsperada = createHmac('sha256', SECRETO).update(`${carga}.${expiracion}`).digest('base64url');
  assert.equal(firma, firmaEsperada);

  const restanteMs = Number(expiracion) * 1000 - Date.now();
  assert.ok(restanteMs > 11.5 * 3_600_000 && restanteMs <= 12 * 3_600_000, 'la sesion debe expirar en ~12 h');
}

test('credenciales invalidas responden 401 sin revelar detalles', async () => {
  reiniciarEstadoAuthParaPruebas();

  const passwordMala = await appConAuth.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { usuario: USUARIO, password: 'no-es-la-clave' },
  });
  assert.equal(passwordMala.statusCode, 401);
  assert.equal(passwordMala.json().codigo, 'CREDENCIALES_INVALIDAS');

  const usuarioMalo = await appConAuth.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { usuario: 'otra-persona', password: PASSWORD },
  });
  assert.equal(usuarioMalo.statusCode, 401);
  assert.equal(usuarioMalo.json().codigo, 'CREDENCIALES_INVALIDAS');
});

test('el login valida el contrato de entrada con zod estricto', async () => {
  reiniciarEstadoAuthParaPruebas();

  const sinPassword = await appConAuth.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { usuario: USUARIO },
  });
  assert.equal(sinPassword.statusCode, 400);

  const campoExtra = await appConAuth.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { usuario: USUARIO, password: 'x', admin: true },
  });
  assert.equal(campoExtra.statusCode, 400);
});

test('tras 5 intentos fallidos el login queda bloqueado (anti fuerza bruta)', async () => {
  reiniciarEstadoAuthParaPruebas();

  for (let intento = 0; intento < 4; intento += 1) {
    const respuesta = await appConAuth.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { usuario: USUARIO, password: 'incorrecta' },
    });
    assert.equal(respuesta.statusCode, 401);
    assert.equal(respuesta.json().codigo, 'CREDENCIALES_INVALIDAS');
  }

  const quinto = await appConAuth.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { usuario: USUARIO, password: 'incorrecta' },
  });
  assert.equal(quinto.statusCode, 429);
  assert.equal(quinto.json().codigo, 'BLOQUEO_POR_INTENTOS');
  assert.ok(quinto.headers['retry-after'], 'debe informar retry-after');

  // Mientras dure el bloqueo ni la contrasena correcta abre la puerta.
  const bloqueado = await appConAuth.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { usuario: USUARIO, password: PASSWORD },
  });
  assert.equal(bloqueado.statusCode, 429);
  assert.equal(bloqueado.json().codigo, 'BLOQUEO_POR_INTENTOS');
});

test('una cookie manipulada o vencida se rechaza con 401', async () => {
  const falsificada = await appConAuth.inject({
    method: 'GET',
    url: '/api/v1/ordenes-compra',
    headers: { cookie: 'agente_oc_sesion=v1.am9tb3Jlbw.9999999999.firma-falsa' },
  });
  assert.equal(falsificada.statusCode, 401);

  const carga = Buffer.from(USUARIO, 'utf8').toString('base64url');
  const expiracionPasada = Math.floor(Date.now() / 1000) - 10;
  const firmaVencida = createHmac('sha256', SECRETO).update(`${carga}.${expiracionPasada}`).digest('base64url');
  const vencida = await appConAuth.inject({
    method: 'GET',
    url: '/api/v1/ordenes-compra',
    headers: { cookie: `agente_oc_sesion=v1.${carga}.${expiracionPasada}.${firmaVencida}` },
  });
  assert.equal(vencida.statusCode, 401);
});

test('logout limpia la cookie y la API vuelve a exigir sesion', async () => {
  reiniciarEstadoAuthParaPruebas();

  const login = await appConAuth.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { usuario: USUARIO, password: PASSWORD },
  });
  const cookie = login.cookies.find((c) => c.name === 'agente_sesion') === undefined
    ? login.cookies.find((c) => c.name === 'agente_oc_sesion')
    : login.cookies.find((c) => c.name === 'agente_sesion');
  assert.ok(cookie);

  const cierre = await appConAuth.inject({
    method: 'POST',
    url: '/api/v1/auth/logout',
    headers: { cookie: `${cookie.name}=${cookie.value}` },
  });
  assert.equal(cierre.statusCode, 200);
  assert.equal(cierre.json().ok, true);

  const brutoSetCookie: unknown = cierre.headers['set-cookie'];
  const setCookie = Array.isArray(brutoSetCookie) ? String(brutoSetCookie[0] ?? '') : String(brutoSetCookie ?? '');
  assert.match(setCookie, /Max-Age=0/);
  assert.match(setCookie, /Expires=Thu, 01 Jan 1970 00:00:00 GMT/);
  assert.match(setCookie, /HttpOnly/);

  const trasCierre = await appConAuth.inject({ method: 'GET', url: '/api/v1/auth/me' });
  assert.equal(trasCierre.statusCode, 401);
});





