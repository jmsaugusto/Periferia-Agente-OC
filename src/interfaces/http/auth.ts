/**
 * Autenticacion de la plataforma con `node:crypto` (cero dependencias nuevas).
 *
 * Decisiones de diseno:
 *  - ACTIVACION: el blindaje se activa SOLO cuando existe
 *    `process.env['AUTH_PASS_HASH']`. En `npm test` (sin la variable) el guard
 *    no se registra y las pruebas siguen pasando sin cambios; en local/VPS con
 *    `.env` todas las rutas `/api/v1/*` quedan protegidas.
 *  - CREDENCIALES: `AUTH_USER` + hash SHA-256 hex de la contrasena
 *    (`AUTH_PASS_HASH`), comparadas con `crypto.timingSafeEqual`.
 *  - FUERZA BRUTA: bloqueo en memoria tras 5 intentos fallidos por usuario
 *    durante 5 minutos (mapa acotado; el servicio sigue siendo stateless).
 *  - SESION: cookie `agente_oc_sesion` (HttpOnly, SameSite=Lax, Path=/) cuyo
 *    valor es `v1.<usuarioBase64Url>.<expiracion>.<firmaHmacSHA256>` firmada
 *    con `AUTH_SECRET`; expira en 12 horas.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { logger } from '../../infrastructure/logging/logger.js';

const NOMBRE_COOKIE = 'agente_oc_sesion';
const PREFIJO_TOKEN = 'v1';
const DURACION_SESION_SEG = 12 * 60 * 60; // 12 horas
const MAX_INTENTOS_FALLIDOS = 5;
const DURACION_BLOQUEO_MS = 5 * 60 * 1000; // 5 minutos
const LIMITE_MEMORIA_INTENTOS = 500;
const PATRON_SHA256_HEX = /^[0-9a-f]{64}$/i;

/** Perfil mostrado en la UI (una sola persona autorizada en este reto). */
const NOMBRE_PERSONA = 'James Moreno';
const ROL_PERSONA = 'Gerente de Compras';

export interface PerfilUsuario {
  readonly usuario: string;
  readonly nombre: string;
  readonly rol: string;
}

/** Rutas que no exigen sesion cuando la autenticacion esta activa. */
export const RUTAS_EXENTAS_SESION: ReadonlySet<string> = new Set([
  '/api/v1/auth/login',
  '/health',
]);

const loginEntradaSchema = z
  .object({
    usuario: z.string().trim().min(1, 'El usuario es obligatorio.').max(120),
    password: z.string().min(1, 'La contrasena es obligatoria.').max(512),
  })
  .strict();

// --- Bloqueo anti fuerza bruta (memoria del proceso, mapa acotado) ----------

interface RegistroIntentos {
  fallidos: number;
  bloqueadoHasta: number; // epoch ms; 0 = sin bloqueo
  ultimoFallo: number; // epoch ms
}

const intentosPorUsuario = new Map<string, RegistroIntentos>();

function claveIntentos(usuario: string): string {
  return usuario.trim().toLowerCase();
}

function limpiarIntentosAntiguos(ahora: number): void {
  for (const [clave, registro] of intentosPorUsuario) {
    const bloqueoVencido = registro.bloqueadoHasta > 0 && registro.bloqueadoHasta <= ahora;
    const sinActividad = registro.fallidos === 0 && ahora - registro.ultimoFallo >= DURACION_BLOQUEO_MS;
    if (bloqueoVencido || sinActividad) intentosPorUsuario.delete(clave);
  }
}

/** Registra un intento fallido. Devuelve los ms de bloqueo si se activo. */
export function registrarIntentoFallido(usuario: string): number {
  const ahora = Date.now();
  const clave = claveIntentos(usuario);

  // Cota de memoria: bajo ataque con usuarios inventados el mapa no crece.
  if (intentosPorUsuario.size > LIMITE_MEMORIA_INTENTOS) {
    limpiarIntentosAntiguos(ahora);
    if (intentosPorUsuario.size > LIMITE_MEMORIA_INTENTOS) intentosPorUsuario.clear();
  }

  const registro = intentosPorUsuario.get(clave) ?? { fallidos: 0, bloqueadoHasta: 0, ultimoFallo: ahora };

  if (registro.bloqueadoHasta > ahora) {
    registro.ultimoFallo = ahora;
    intentosPorUsuario.set(clave, registro);
    return registro.bloqueadoHasta - ahora;
  }

  registro.fallidos += 1;
  registro.ultimoFallo = ahora;
  let bloqueoMs = 0;
  if (registro.fallidos >= MAX_INTENTOS_FALLIDOS) {
    registro.bloqueadoHasta = ahora + DURACION_BLOQUEO_MS;
    registro.fallidos = 0;
    bloqueoMs = DURACION_BLOQUEO_MS;
  }
  intentosPorUsuario.set(clave, registro);
  return bloqueoMs;
}

/** Milisegundos restantes de bloqueo para un usuario (0 = sin bloqueo). */
export function msRestantesDeBloqueo(usuario: string): number {
  const registro = intentosPorUsuario.get(claveIntentos(usuario));
  if (registro === undefined) return 0;
  return Math.max(0, registro.bloqueadoHasta - Date.now());
}

/** Limpia el contador de fallos de un usuario (tras un login exitoso). */
export function reiniciarIntentos(usuario: string): void {
  intentosPorUsuario.delete(claveIntentos(usuario));
}

/** Solo para pruebas: limpia bloqueos e intentos en memoria. */
export function reiniciarEstadoAuthParaPruebas(): void {
  intentosPorUsuario.clear();
}

// --- Credenciales y tokens (node:crypto) ------------------------------------

export function authActiva(): boolean {
  const hash = process.env['AUTH_PASS_HASH'];
  return typeof hash === 'string' && hash.length > 0;
}

/**
 * Instantanea de la configuracion de autenticacion, capturada UNA sola vez al
 * registrar rutas/guard (el entorno de un proceso no cambia en ejecucion).
 * `activa` replica exactamente `Boolean(process.env.AUTH_PASS_HASH)`.
 */
export interface ConfigAuth {
  readonly activa: boolean;
  readonly usuarioEsperado: string;
  readonly hashEsperado: Buffer | null;
  readonly secreto: string;
}

export function leerConfigAuth(): ConfigAuth {
  const crudoHash = (process.env['AUTH_PASS_HASH'] ?? '').trim();
  return {
    activa: crudoHash.length > 0,
    usuarioEsperado: (process.env['AUTH_USER'] ?? '').trim(),
    hashEsperado: PATRON_SHA256_HEX.test(crudoHash)
      ? Buffer.from(crudoHash.toLowerCase(), 'hex')
      : null,
    secreto: process.env['AUTH_SECRET'] ?? '',
  };
}

/** Comparacion en tiempo constante (longitud + contenido). */
function igualTiemposConstantes(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function credencialesValidas(config: ConfigAuth, usuario: string, password: string): boolean {
  if (config.usuarioEsperado.length === 0 || config.hashEsperado === null) return false;

  const hashRecibido = createHash('sha256').update(password, 'utf8').digest();
  const usuarioCoincide = usuario === config.usuarioEsperado;
  const passwordCoincide = igualTiemposConstantes(hashRecibido, config.hashEsperado);
  return usuarioCoincide && passwordCoincide;
}

function crearToken(config: ConfigAuth, usuario: string, expiracionSeg: number): string {
  const carga = `${Buffer.from(usuario, 'utf8').toString('base64url')}.${expiracionSeg}`;
  const firma = createHmac('sha256', config.secreto).update(carga).digest('base64url');
  return `${PREFIJO_TOKEN}.${carga}.${firma}`;
}

function verificarToken(config: ConfigAuth, valor: string | undefined): string | null {
  if (valor === undefined || config.secreto.length < 16) return null;

  const partes = valor.split('.');
  if (partes.length !== 4) return null;
  const prefijo = partes[0];
  const carga = partes[1];
  const expiracion = partes[2];
  const firma = partes[3];
  if (prefijo !== PREFIJO_TOKEN || carga === undefined || expiracion === undefined || firma === undefined) {
    return null;
  }

  const firmaEsperada = createHmac('sha256', config.secreto).update(`${carga}.${expiracion}`).digest('base64url');
  if (!igualTiemposConstantes(Buffer.from(firma), Buffer.from(firmaEsperada))) return null;

  const expiracionSeg = Number(expiracion);
  if (!Number.isInteger(expiracionSeg) || expiracionSeg * 1000 <= Date.now()) return null;

  const usuario = Buffer.from(carga, 'base64url').toString('utf8');
  return usuario.length > 0 ? usuario : null;
}

function leerCookieSesion(cabeceraCookie: string | undefined): string | undefined {
  if (cabeceraCookie === undefined) return undefined;
  for (const parte of cabeceraCookie.split(';')) {
    const [nombre, ...resto] = parte.trim().split('=');
    if (nombre === NOMBRE_COOKIE) return resto.join('=');
  }
  return undefined;
}

function serializarCookieSesion(token: string): string {
  return [
    `${NOMBRE_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Expires=${new Date(Date.now() + DURACION_SESION_SEG * 1000).toUTCString()}`,
    `Max-Age=${DURACION_SESION_SEG}`,
  ].join('; ');
}

function cookieDeCierre(): string {
  return [
    `${NOMBRE_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'Max-Age=0',
  ].join('; ');
}

function perfilUsuario(usuarioEsperado: string): PerfilUsuario {
  return {
    usuario: usuarioEsperado.length > 0 ? usuarioEsperado : 'jmoreno',
    nombre: NOMBRE_PERSONA,
    rol: ROL_PERSONA,
  };
}

// --- Manejadores -------------------------------------------------------------

function respuestaBloqueo(respuesta: FastifyReply, bloqueoMs: number): FastifyReply {
  const segundos = Math.max(1, Math.ceil(bloqueoMs / 1000));
  logger.warn('auth.login_bloqueado', {
    componente: 'auth',
    operacion: 'login',
    http_status: 429,
    bloqueo_segundos: segundos,
  });
  return respuesta
    .status(429)
    .header('retry-after', String(segundos))
    .send({
      ok: false,
      codigo: 'BLOQUEO_POR_INTENTOS',
      mensaje: `Demasiados intentos fallidos: el acceso queda bloqueado por ${segundos} s. Vuelve a intentarlo mas tarde.`,
      detalle: { segundos_restantes: segundos },
    });
}

async function iniciarSesion(
  config: ConfigAuth,
  peticion: FastifyRequest,
  respuesta: FastifyReply,
): Promise<FastifyReply> {
  const inicioMs = Date.now();

  if (!config.activa) {
    logger.warn('auth.login_no_configurado', { componente: 'auth', operacion: 'login' });
    return respuesta.status(409).send({
      ok: false,
      codigo: 'AUTH_NO_CONFIGURADA',
      mensaje: 'La autenticacion no esta configurada en el servidor (variable AUTH_PASS_HASH ausente).',
      detalle: null,
    });
  }

  const analisis = loginEntradaSchema.safeParse(peticion.body ?? {});
  if (!analisis.success) {
    return respuesta.status(400).send({
      ok: false,
      codigo: 'ENTRADA_INVALIDA',
      mensaje: 'Credenciales incompletas: se requieren los campos usuario y password.',
      detalle: analisis.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join(' | '),
    });
  }

  const usuario = analisis.data.usuario;
  const password = analisis.data.password;

  const bloqueoPrevioMs = msRestantesDeBloqueo(usuario);
  if (bloqueoPrevioMs > 0) return respuestaBloqueo(respuesta, bloqueoPrevioMs);

  if (!credencialesValidas(config, usuario, password)) {
    const bloqueoNuevoMs = registrarIntentoFallido(usuario);
    logger.warn('auth.login_fallido', {
      componente: 'auth',
      operacion: 'login',
      usuario,
      http_status: 401,
      duracion_ms: Date.now() - inicioMs,
    });
    if (bloqueoNuevoMs > 0) return respuestaBloqueo(respuesta, bloqueoNuevoMs);
    return respuesta.status(401).send({
      ok: false,
      codigo: 'CREDENCIALES_INVALIDAS',
      mensaje: 'Usuario o contrasena incorrectos.',
      detalle: null,
    });
  }

  reiniciarIntentos(usuario);
  const token = crearToken(config, usuario, Math.floor(Date.now() / 1000) + DURACION_SESION_SEG);
  respuesta.header('set-cookie', serializarCookieSesion(token));
  logger.info('auth.login_exitoso', {
    componente: 'auth',
    operacion: 'login',
    usuario,
    duracion_ms: Date.now() - inicioMs,
  });
  return respuesta.send({ ok: true, ...perfilUsuario(config.usuarioEsperado) });
}

async function cerrarSesion(respuesta: FastifyReply): Promise<FastifyReply> {
  respuesta.header('set-cookie', cookieDeCierre());
  return respuesta.send({ ok: true, mensaje: 'Sesion cerrada.' });
}

async function quienSoy(config: ConfigAuth, respuesta: FastifyReply): Promise<FastifyReply> {
  // Con auth activa, el guard ya valido la cookie antes de llegar aqui;
  // sin auth activa (npm test / desarrollo sin .env) se informa el perfil base.
  return respuesta.send({ ok: true, ...perfilUsuario(config.usuarioEsperado) });
}

// --- Registro ----------------------------------------------------------------

/**
 * Hook `onRequest` que exige sesion valida en `/api/v1/*` (salvo login y
 * `/health`). Es un no-op cuando `AUTH_PASS_HASH` no esta definido, de modo
 * que `npm test` y el desarrollo sin `.env` siguen funcionando sin cambios.
 *
 * Debe llamarse ANTES de registrar cualquier ruta: en Fastify los hooks solo
 * aplican a las rutas registradas despues de ellos.
 */
export function registrarProteccionSesion(app: FastifyInstance): void {
  // Instantanea del entorno al registrar (el proceso no cambia sus variables
  // en ejecucion). Es un no-op cuando AUTH_PASS_HASH no existe.
  const config = leerConfigAuth();
  if (!config.activa) return;

  if (config.secreto.length < 16) {
    logger.error('AUTH_SECRET ausente o demasiado debil: la sesion firmada no puede operar', { componente: 'auth' });
  }
  if (config.hashEsperado === null) {
    logger.warn('AUTH_PASS_HASH no es un SHA-256 hex valido: ninguna contrasena podra iniciar sesion', {
      componente: 'auth',
    });
  }
  logger.info('Autenticacion activa: /api/v1/* exige sesion firmada (excepciones: login y /health)', {
    componente: 'auth',
  });

  app.addHook('onRequest', async (peticion: FastifyRequest, respuesta: FastifyReply): Promise<void> => {
    const ruta = peticion.url.split('?')[0] ?? peticion.url;
    if (!ruta.startsWith('/api/')) return; // estaticos de la UI (publicos por diseno)
    if (RUTAS_EXENTAS_SESION.has(ruta)) return;

    const usuario = verificarToken(config, leerCookieSesion(peticion.headers.cookie));
    if (usuario === null) {
      logger.warn('auth.acceso_denegado', {
        componente: 'auth',
        operacion: 'guard',
        ruta,
        metodo: peticion.method,
        http_status: 401,
      });
      respuesta.status(401).send({
        ok: false,
        codigo: 'NO_AUTENTICADO',
        mensaje: 'Sesion no valida o expirada: vuelve a iniciar sesion.',
        detalle: null,
      });
    }
  });
}

/** Registra los tres endpoints de autenticacion versionados. */
export function registrarRutasAuth(app: FastifyInstance): void {
  const config = leerConfigAuth();

  app.post('/api/v1/auth/login', async (peticion: FastifyRequest, respuesta: FastifyReply) =>
    iniciarSesion(config, peticion, respuesta),
  );
  app.post('/api/v1/auth/logout', async (_peticion: FastifyRequest, respuesta: FastifyReply) =>
    cerrarSesion(respuesta),
  );
  app.get('/api/v1/auth/me', async (_peticion: FastifyRequest, respuesta: FastifyReply) =>
    quienSoy(config, respuesta),
  );
}


