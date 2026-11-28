/**
 * Controladores HTTP versionados (`/api/v1/...`).
 *
 * Reglas aplicadas:
 *  - Toda entrada se valida con zod `.strict()` antes de tocar la aplicacion.
 *  - Los errores de dominio se mapean a codigos HTTP con mensajes amigables;
 *    nunca se devuelve un stack trace al cliente.
 *  - Sin estado de sesion en el servidor: el historial viaja en el body.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ErrorDominio, esErrorDominio, mensajeSeguro } from '../../domain/errors.js';
import {
  chatAgenteEntradaSchema,
  decisionOrdenCompraEntradaSchema,
  paginacionQuerySchema,
} from '../../domain/schemas.js';
import type { Contenedor } from '../../composition/container.js';
import type { OrquestadorAgente } from '../../agent/orchestrator.js';
import { logger } from '../../infrastructure/logging/logger.js';
import { registrarProteccionSesion, registrarRutasAuth } from './auth.js';

/** Mapeo estable codigo de error de dominio -> status HTTP. */
function estadoHttp(error: ErrorDominio): number {
  switch (error.codigo) {
    case 'SOLICITUD_NO_ENCONTRADA':
      return 404;
    case 'ENTRADA_INVALIDA':
    case 'EXPEDIENTE_INVALIDO':
    case 'EXPEDIENTE_INCOMPLETO':
      return 400;
    case 'CONFIRMACION_HUMANA_REQUERIDA':
      return 409;
    case 'ORDEN_COMPRA_DUPLICADA':
    case 'POLITICA_RETROACTIVA':
    case 'PROVEEDOR_BLOQUEADO':
    case 'TOPE_APROBACION_EXCEDIDO':
    case 'APROBACION_INSUFICIENTE':
    case 'INCONSISTENCIA_COTIZACION':
      return 422;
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

function validarSolicitudId(crudo: string): string {
  if (!/^sol-\d{3}$/.test(crudo)) {
    throw new ErrorDominio(
      'ENTRADA_INVALIDA',
      'El identificador de solicitud debe tener el formato sol-000.',
    );
  }
  return crudo;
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
  // El guard se registra ANTES que cualquier ruta: en Fastify los hooks solo
  // aplican a las rutas registradas despues de ellos. Se activa unicamente
  // cuando existe AUTH_PASS_HASH (en npm test la API queda abierta).
  registrarProteccionSesion(app);
  registrarRutasAuth(app);

  // --- Salud ---------------------------------------------------------------
  app.get('/health', async () => ({
    ok: true,
    servicio: 'agente-oc-sap-simulado',
    version: '1.0.0',
    llm_configurado: contenedor.config.llmApiKey !== null,
    modelo: contenedor.config.llmModelo,
    timestamp: new Date().toISOString(),
  }));

  // --- Bandeja paginada por cursor ----------------------------------------
  app.get('/api/v1/solicitudes', async (peticion: FastifyRequest, respuesta: FastifyReply) => {
    const analisis = paginacionQuerySchema.safeParse(peticion.query);
    if (!analisis.success) {
      return responderError(
        respuesta,
        new ErrorDominio('ENTRADA_INVALIDA', 'Parametros de paginacion invalidos.'),
        'listar-solicitudes',
      );
    }
    try {
      const pagina = await contenedor.listarSolicitudes.ejecutar(analisis.data);
      return respuesta.send({ ok: true, ...pagina });
    } catch (error) {
      return responderError(respuesta, error, 'listar-solicitudes');
    }
  });

  // --- Expediente ---------------------------------------------------------
  app.get(
    '/api/v1/solicitudes/:solicitudId',
    async (peticion: FastifyRequest<{ Params: { solicitudId: string } }>, respuesta) => {
      try {
        const id = validarSolicitudId(peticion.params.solicitudId);
        const expediente = await contenedor.leerExpediente.ejecutar(id);
        return respuesta.send({ ok: true, expediente });
      } catch (error) {
        return responderError(respuesta, error, 'leer-expediente');
      }
    },
  );

  // --- Validacion determinista -------------------------------------------
  app.post(
    '/api/v1/solicitudes/:solicitudId/validar',
    async (peticion: FastifyRequest<{ Params: { solicitudId: string } }>, respuesta) => {
      try {
        const id = validarSolicitudId(peticion.params.solicitudId);
        const resultado = await contenedor.validarSolicitud.ejecutar(id);
        return respuesta.send({ ok: true, ...resultado });
      } catch (error) {
        return responderError(respuesta, error, 'validar-solicitud');
      }
    },
  );

  // --- Chat del agente (stateless) ---------------------------------------
  app.post('/api/v1/agent/chat', async (peticion: FastifyRequest, respuesta: FastifyReply) => {
    const analisis = chatAgenteEntradaSchema.safeParse(peticion.body ?? {});
    if (!analisis.success) {
      return responderError(
        respuesta,
        new ErrorDominio(
          'ENTRADA_INVALIDA',
          'La peticion del agente no cumple el contrato esperado.',
          analisis.error.issues
            .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
            .join(' | '),
        ),
        'chat-agente',
      );
    }

    try {
      const resultado = await orquestador.chatear({
        mensaje: analisis.data.mensaje,
        solicitudId: analisis.data.solicitud_id,
        historial: analisis.data.historial,
      });
      return respuesta.send({ ok: true, ...resultado });
    } catch (error) {
      return responderError(respuesta, error, 'chat-agente');
    }
  });

  // --- Decision humana: aprobar (emite OC) / rechazar (auditoria) --------
  app.post('/api/v1/ordenes-compra', async (peticion: FastifyRequest, respuesta: FastifyReply) => {
    const analisis = decisionOrdenCompraEntradaSchema.safeParse(peticion.body ?? {});
    if (!analisis.success) {
      return responderError(
        respuesta,
        new ErrorDominio(
          'ENTRADA_INVALIDA',
          'La decision no cumple el contrato esperado.',
          analisis.error.issues
            .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
            .join(' | '),
        ),
        'decision-oc',
      );
    }

    const { solicitud_id: solicitudId, decision, confirmado_por: confirmadoPor, motivo } =
      analisis.data;

    try {
      if (decision === 'RECHAZAR') {
        const registro = await contenedor.registrarRechazo.ejecutar({
          solicitudId,
          confirmadoPorHumano: true,
          confirmadoPor,
          motivo,
        });
        return respuesta.send({ ok: true, accion: 'RECHAZADA', registro });
      }

      const resultado = await contenedor.emitirOrdenCompra.ejecutar({
        solicitudId,
        confirmadoPorHumano: true,
        confirmadoPor,
      });
      return respuesta.send({
        ok: true,
        accion: 'OC_EMITIDA',
        idempotente: resultado.idempotente,
        orden: resultado.orden,
        decision: resultado.decision,
      });
    } catch (error) {
      return responderError(respuesta, error, 'decision-oc');
    }
  });

  // --- Ordenes emitidas --------------------------------------------------
  app.get('/api/v1/ordenes-compra', async (_peticion: FastifyRequest, respuesta: FastifyReply) => {
    try {
      const ordenes = await contenedor.ordenes.listar();
      return respuesta.send({ ok: true, total: ordenes.length, ordenes });
    } catch (error) {
      return responderError(respuesta, error, 'listar-ordenes');
    }
  });

  // --- Auditoria de decisiones humanas ----------------------------------
  app.get('/api/v1/auditoria', async (_peticion: FastifyRequest, respuesta: FastifyReply) => {
    try {
      const decisiones = await contenedor.auditoria.listar();
      return respuesta.send({ ok: true, total: decisiones.length, decisiones });
    } catch (error) {
      return responderError(respuesta, error, 'listar-auditoria');
    }
  });
}
