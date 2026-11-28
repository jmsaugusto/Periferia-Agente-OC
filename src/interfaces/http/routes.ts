/**
 * Controladores HTTP versionados (`/api/v1/...`).
 *
 * Reglas aplicadas:
 *  - Toda entrada se valida con zod `.strict()` antes de tocar el agente.
 *  - Los errores se mapean a codigos HTTP con mensajes amigables; nunca se
 *    devuelve un stack trace al cliente.
 *  - Historial de chat en memoria por sessionId + bitacora en out/log.jsonl.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { esErrorDominio, mensajeSeguro } from '../../domain/errors.js';
import {
  chatAgenteEntradaSchema,
  decisionOrdenCompraEntradaSchema,
  paginacionQuerySchema,
} from '../../domain/schemas.js';
import type { Contenedor } from '../../composition/container.js';
import type { OrquestadorAgente } from '../../agent/orchestrator.js';
import { logger } from '../../infrastructure/logging/logger.js';
import { agregarEntradaLog } from '../../out/escritor.js';
import { registrarProteccionSesion, registrarRutasAuth } from './auth.js';

/** Mapa acotado de sesiones en memoria (historial por sessionId). */
const historiales = new Map<string, { rol: 'user' | 'assistant'; contenido: string }[]>();
const MAX_SESIONES = 200;
const MAX_MENSAJES = 40;

function historialDe(sessionId: string): { rol: 'user' | 'assistant'; contenido: string }[] {
  let h = historiales.get(sessionId);
  if (h === undefined) {
    if (historiales.size >= MAX_SESIONES) {
      const primera = historiales.keys().next().value;
      if (primera !== undefined) historiales.delete(primera);
    }
    h = [];
    historiales.set(sessionId, h);
  }
  return h;
}

/** Mapeo estable codigo de error de dominio -> status HTTP. */
function estadoHttp(error: { codigo: string }): number {
  switch (error.codigo) {
    case 'CASO_NO_ENCONTRADO':
    case 'DOCUMENTO_FALTANTE':
      return 404;
    case 'CONFIRMACION_REQUERIDA':
      return 409;
    case 'NO_APTA_PARA_OC':
      return 422;
    case 'PAYLOAD_INVALIDO':
    case 'ENTRADA_INVALIDA':
    case 'DOCUMENTO_INVALIDO':
    case 'PAQUETE_INVALIDO':
      return 400;
    case 'ERROR_SAP_ADAPTADOR':
      return 502;
    default:
      return 400;
  }
}

function responderError(respuesta: FastifyReply, error: unknown, contexto: string): FastifyReply {
  if (esErrorDominio(error)) {
    return respuesta.status(estadoHttp(error)).send({
      ok: false,
      codigo: error.codigo,
      mensaje: error.message,
      detalle: error.detalle,
    });
  }
  logger.error('Error no controlado en la capa HTTP', { contexto });
  return respuesta.status(500).send({
    ok: false,
    codigo: 'ERROR_INTERNO',
    mensaje: mensajeSeguro(error),
    detalle: null,
  });
}

export interface DependenciasRutas {
  readonly contenedor: Contenedor;
  readonly orquestador: OrquestadorAgente;
}

export async function registrarRutas(
  app: FastifyInstance,
  deps: DependenciasRutas,
): Promise<void> {
  const { contenedor, orquestador } = deps;

  // --- Autenticacion (node:crypto, cero dependencias nuevas) ---------------
  registrarProteccionSesion(app);
  registrarRutasAuth(app);

  // --- Salud ---------------------------------------------------------------
  app.get('/health', async () => ({
    ok: true,
    servicio: 'agente-oc-sap-simulado',
    version: '2.0.0',
    llm_configurado: contenedor.config.llmApiKey !== null,
    modelo: contenedor.config.llmModelo,
    timestamp: new Date().toISOString(),
  }));

  // --- Bandeja de casos ----------------------------------------------------
  app.get('/api/v1/solicitudes', async (peticion: FastifyRequest, respuesta: FastifyReply) => {
    const analisis = paginacionQuerySchema.safeParse(peticion.query);
    if (!analisis.success) {
      return respuesta.status(400).send({
        ok: false,
        codigo: 'ENTRADA_INVALIDA',
        mensaje: 'Parametros de paginacion invalidos.',
        detalle: null,
      });
    }
    const limite = Math.min(Math.max(analisis.data.limit ?? 10, 1), 50);
    const desde = analisis.data.cursor ?? '';
    try {
      const casos = await contenedor.paquetes.listarCasos();
      const filtrados = desde.length > 0 ? casos.filter((c) => c > desde) : casos;
      const visibles = filtrados.slice(0, limite);
      const items = await Promise.all(
        visibles.map(async (caso) => {
          try {
            const paquete = await contenedor.paquetes.leerPaquete(caso);
            return {
              solicitud_id: caso,
              estado_proceso: 'PENDIENTE_VALIDACION' as const,
              solicitante: paquete.solicitud.solicitante,
              proveedor: paquete.solicitud.proveedor_nombre,
              centro_costo: paquete.solicitud.centro_costo,
              total_estimado_cop: paquete.solicitud.valor_total,
              tiene_factura_previa: paquete.factura !== null,
              asunto_correo: paquete.correo.asunto,
            };
          } catch {
            // Un caso ilegible no rompe la bandeja: se expone como pendiente.
            return {
              solicitud_id: caso,
              estado_proceso: 'PENDIENTE_VALIDACION' as const,
              solicitante: '(no legible)',
              proveedor: '(no legible)',
              centro_costo: '(no legible)',
              total_estimado_cop: 0,
              tiene_factura_previa: false,
              asunto_correo: '(expediente ilegible)',
            };
          }
        }),
      );
      const haySiguiente = filtrados.length > limite;
      const ultimo = items[items.length - 1]?.solicitud_id ?? null;
      return respuesta.send({
        ok: true,
        total: casos.length,
        items,
        next_cursor: haySiguiente && ultimo !== null ? ultimo : null,
      });
    } catch (error) {
      return responderError(respuesta, error, 'listar-casos');
    }
  });

  // --- Detalle del paquete -------------------------------------------------
  app.get(
    '/api/v1/solicitudes/:caso',
    async (peticion: FastifyRequest<{ Params: { caso: string } }>, respuesta) => {
      try {
        const paquete = await contenedor.paquetes.leerPaquete(peticion.params.caso.toLowerCase());
        return respuesta.send({ ok: true, expediente: paquete });
      } catch (error) {
        return responderError(respuesta, error, 'leer-paquete');
      }
    },
  );

  // --- Validacion RC1-RC10 (para la UI, sin LLM) ---------------------------
  app.post(
    '/api/v1/solicitudes/:caso/validar',
    async (peticion: FastifyRequest<{ Params: { caso: string } }>, respuesta) => {
      try {
        const caso = peticion.params.caso.toLowerCase();
        const paquete = await contenedor.paquetes.leerPaquete(caso);
        const maestros = await contenedor.maestros.obtener();
        const { validarReglas } = await import('../../domain/controles.js');
        const resultado = validarReglas(paquete, maestros);
        return respuesta.send({ ok: true, ...resultado });
      } catch (error) {
        return responderError(respuesta, error, 'validar-caso');
      }
    },
  );

  // --- Chat del agente -----------------------------------------------------
  app.post('/api/v1/agent/chat', async (peticion: FastifyRequest, respuesta: FastifyReply) => {
    const analisis = chatAgenteEntradaSchema.safeParse(peticion.body ?? {});
    if (!analisis.success) {
      return respuesta.status(400).send({
        ok: false,
        codigo: 'ENTRADA_INVALIDA',
        mensaje: 'La peticion del agente no cumple el contrato esperado.',
        detalle: analisis.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join(' | '),
      });
    }

    const sessionId = analisis.data.solicitud_id ?? 'web';
    const historial = historialDe(sessionId);
    const mensaje = analisis.data.mensaje;
    const confirmado = analisis.data.confirmado === true;

    try {
      const resultado = await orquestador.chatear({
        mensaje,
        sessionId,
        historial,
        confirmado,
      });
      historial.push({ rol: 'user', contenido: mensaje });
      historial.push({ rol: 'assistant', contenido: resultado.respuesta });
      if (historial.length > MAX_MENSAJES) historial.splice(0, historial.length - MAX_MENSAJES);

      void agregarEntradaLog(contenedor.config.outDir, {
        ts: new Date().toISOString(),
        sessionId,
        tipo: 'agente',
        motor: resultado.motor,
        requiere_confirmacion: resultado.requiere_confirmacion,
        oc: resultado.oc_emitida?.numero ?? null,
      }).catch(() => undefined);

      return respuesta.send({ ok: true, ...resultado });
    } catch (error) {
      return responderError(respuesta, error, 'chat-agente');
    }
  });

  // --- Decision humana: aprobar (crea OC) / rechazar (solo registro) -------
  app.post('/api/v1/ordenes-compra', async (peticion: FastifyRequest, respuesta: FastifyReply) => {
    const analisis = decisionOrdenCompraEntradaSchema.safeParse(peticion.body ?? {});
    if (!analisis.success) {
      return respuesta.status(400).send({
        ok: false,
        codigo: 'ENTRADA_INVALIDA',
        mensaje: 'La decision no cumple el contrato esperado.',
        detalle: analisis.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join(' | '),
      });
    }
    const { solicitud_id: caso, decision, confirmado_por: confirmadoPor } = analisis.data;

    try {
      if (decision === 'RECHAZAR') {
        await agregarEntradaLog(contenedor.config.outDir, {
          ts: new Date().toISOString(),
          sessionId: `ui:${confirmadoPor}`,
          tipo: 'agente',
          herramienta: 'rechazo_humano',
          resultado_resumen: `${caso} rechazada por ${confirmadoPor}`,
        });
        return respuesta.send({ ok: true, accion: 'RECHAZADA', caso, confirmado_por: confirmadoPor });
      }

      // APROBAR: ejecuta el ciclo completo con confirmado=true (Human-in-the-Loop).
      const resultado = await orquestador.chatear({
        mensaje: `Procesa la solicitud ${caso} (confirmacion humana registrada por ${confirmadoPor}).`,
        sessionId: `ui:${confirmadoPor}`,
        confirmado: true,
      });
      return respuesta.send({
        ok: true,
        accion: 'OC_EMITIDA',
        idempotente: resultado.oc_emitida?.idempotente ?? false,
        orden: resultado.oc_emitida ?? null,
        respuesta: resultado.respuesta,
      });
    } catch (error) {
      return responderError(respuesta, error, 'decision-oc');
    }
  });

  // --- Ordenes emitidas ----------------------------------------------------
  app.get('/api/v1/ordenes-compra', async (_peticion: FastifyRequest, respuesta: FastifyReply) => {
    try {
      const ordenes = await contenedor.sap.listar();
      return respuesta.send({ ok: true, total: ordenes.length, ordenes });
    } catch (error) {
      return responderError(respuesta, error, 'listar-ordenes');
    }
  });

  // --- Nueva sesion de chat ------------------------------------------------
  app.post('/api/v1/sesiones', async (_peticion: FastifyRequest, respuesta: FastifyReply) => {
    const { randomUUID } = await import('node:crypto');
    return respuesta.send({ ok: true, sessionId: randomUUID() });
  });
}

