/**
 * Servidor Fastify stateless + UI estatica.
 *
 * Garantias de plataforma:
 *  - Stateless: no se guarda sesion ni cache de conversacion en el proceso.
 *  - Limite de tamano de body (proteccion basica anti-DoS).
 *  - CORS explicito y cierre ordenado (SIGINT/SIGTERM) para despliegue en
 *    contenedores (Docker/OCI) sin conexiones colgadas.
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { construirContenedor, type Contenedor } from './composition/container.js';
import { OrquestadorAgente } from './agent/orchestrator.js';
import { registrarRutas } from './interfaces/http/routes.js';
import { logger } from './infrastructure/logging/logger.js';

const DIRECTORIO_PROYECTO = resolve(fileURLToPath(new URL('../', import.meta.url)));

/** Identificadores de peticion (WeakMap: no crece con trafico). */
const idsPeticion = new WeakMap<object, string>();

export interface OpcionesServidor {
  readonly contenedor?: Contenedor | undefined;
}

export async function construirServidor(
  opciones: OpcionesServidor = {},
): Promise<{ app: FastifyInstance; contenedor: Contenedor }> {
  const contenedor = opciones.contenedor ?? construirContenedor();
  const { config } = contenedor;

  const app = Fastify({
    logger: false, // se usa el logger propio (JSON line, con redaccion de secretos)
    bodyLimit: config.maxBodyBytes,
    disableRequestLogging: true,
    trustProxy: config.entorno === 'production',
  });

  app.addHook('onRequest', async (peticion, respuesta) => {
    const requestId = randomUUID();
    idsPeticion.set(peticion, requestId);
    respuesta.header('x-request-id', requestId);
  });

  app.addHook('onResponse', async (peticion, respuesta) => {
    logger.info('http', {
      request_id: idsPeticion.get(peticion) ?? null,
      metodo: peticion.method,
      ruta: peticion.url.split('?')[0] ?? peticion.url,
      estado: respuesta.statusCode,
      duracion_ms: Math.round(respuesta.elapsedTime),
    });
  });

  await app.register(cors, {
    origin: config.entorno === 'production' ? false : true,
    methods: ['GET', 'POST'],
    allowedHeaders: ['content-type', 'x-request-id'],
    maxAge: 600,
  });

  const directorioPublico = resolve(DIRECTORIO_PROYECTO, config.publicDir);
  if (existsSync(directorioPublico)) {
    await app.register(fastifyStatic, {
      root: directorioPublico,
      prefix: '/',
      index: ['index.html'],
      cacheControl: false,
    });
  } else {
    logger.warn('Directorio public no encontrado; solo se expone la API', {
      ruta: directorioPublico,
    });
  }

  const orquestador = new OrquestadorAgente(contenedor);
  await registrarRutas(app, { contenedor, orquestador });

  app.setNotFoundHandler(async (peticion, respuesta) => {
    if (peticion.url.startsWith('/api/')) {
      return respuesta.status(404).send({
        ok: false,
        codigo: 'RUTA_NO_ENCONTRADA',
        mensaje: `La ruta ${peticion.method} ${peticion.url} no existe en esta API versionada.`,
        detalle: null,
      });
    }
    const index = join(directorioPublico, 'index.html');
    if (existsSync(index)) {
      return respuesta
        .type('text/html; charset=utf-8')
        .send(await readFile(index, 'utf8'));
    }
    return respuesta.status(404).send({ ok: false, mensaje: 'Recurso no encontrado.' });
  });

  return { app, contenedor };
}

async function iniciar(): Promise<void> {
  const { app, contenedor } = await construirServidor();
  const cierre = async (senal: string): Promise<void> => {
    logger.info('Cerrando servidor por senal', { senal });
    try {
      await app.close();
      process.exit(0);
    } catch {
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void cierre('SIGINT'));
  process.on('SIGTERM', () => void cierre('SIGTERM'));

  await app.listen({ port: contenedor.config.puerto, host: '0.0.0.0' });
  logger.info('Agente OC escuchando', {
    puerto: contenedor.config.puerto,
    modelo: contenedor.config.llmModelo,
    llm_configurado: contenedor.config.llmApiKey !== null,
    fixtures: contenedor.config.fixturesDir,
  });
}

const esEjecucionDirecta =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]).startsWith(resolve(DIRECTORIO_PROYECTO, 'src'));

if (esEjecucionDirecta) {
  iniciar().catch((error: unknown) => {
    logger.error('No fue posible iniciar el servidor', {
      motivo: error instanceof Error ? error.message.slice(0, 300) : 'desconocido',
    });
    process.exitCode = 1;
  });
}
