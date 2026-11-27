/**
 * Esquemas de validacion de frontera (zod, `.strict()`).
 *
 * Se usan para:
 *  1. Validar los maestros y expedientes leidos del disco (fixtures).
 *  2. Validar toda entrada HTTP y de herramientas (regla 03: rechazar campos
 *     no declarados, cero `any` implicito).
 *
 * `.strict()` es obligatorio: cualquier propiedad extra que llegue por la
 * frontera se rechaza en lugar de propagarse silenciosamente.
 */

import { z } from 'zod';

const zNit = z.string().regex(/^\d{9}-\d$/, 'NIT con formato 999999999-9');
const zFechaISO = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha en formato YYYY-MM-DD');
const zFechaHoraISO = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/,
    'Fecha-hora ISO 8601 con zona horaria',
  );
const zPeso = z.number().int().nonnegative();

// ---------------------------------------------------------------------------
// Maestros SAP
// ---------------------------------------------------------------------------

export const proveedorSchema = z
  .object({
    nit: zNit,
    razon_social: z.string().min(3).max(160),
    estado: z.enum(['ACTIVO', 'BLOQUEADO']),
    motivo_bloqueo: z.string().max(600).nullable(),
    pais: z.string().length(2),
    ciudad: z.string().min(2).max(80),
    contacto_comercial: z.string().email(),
    condiciones_pago_permitidas: z.array(z.string().regex(/^CP\d{2}$/)).min(1),
    evaluacion_desempeno: z.number().int().min(0).max(100),
  })
  .strict();

export const centroCostoSchema = z
  .object({
    codigo: z.string().regex(/^CC-\d{4}$/, 'Codigo de centro de costo CC-0000'),
    nombre: z.string().min(3).max(120),
    centro_beneficio: z.string().regex(/^CB-\d{4}$/),
    sociedad: z.string().min(2).max(8),
    lider: z
      .object({
        documento: z.string().min(6).max(20),
        nombre: z.string().min(3).max(120),
        cargo: z.string().min(3).max(120),
        email: z.string().email(),
      })
      .strict(),
    tope_aprobacion_cop: zPeso.positive(),
  })
  .strict();

export const indicadorIvaSchema = z
  .object({
    codigo: z.string().regex(/^IV\d{2}$/, 'Indicador de IVA IV00'),
    descripcion: z.string().min(3).max(160),
    tarifa: z.number().min(0).max(1),
    porcentaje: z.number().min(0).max(100),
    cuenta_contable: z.string().regex(/^\d{8}$/),
    indicador_sap: z.string().min(1).max(4),
    pais: z.string().length(2),
  })
  .strict();

export const condicionPagoSchema = z
  .object({
    codigo: z.string().regex(/^CP\d{2}$/, 'Condicion de pago CP00'),
    descripcion: z.string().min(3).max(120),
    dias_credito: z.number().int().min(0).max(365),
    dias_vencimiento: z.number().int().min(0).max(365),
    anticipo_porcentaje: z.number().min(0).max(100),
  })
  .strict();

export const maestrosProveedoresSchema = z
  .object({
    version_maestro: z.string().min(4),
    fuente: z.string().min(3),
    proveedores: z.array(proveedorSchema).min(1),
  })
  .strict();

export const maestrosCentrosCostoSchema = z
  .object({
    version_maestro: z.string().min(4),
    fuente: z.string().min(3),
    moneda: z.literal('COP'),
    centros_costo: z.array(centroCostoSchema).min(1),
  })
  .strict();

export const maestrosIndicadoresIvaSchema = z
  .object({
    version_maestro: z.string().min(4),
    fuente: z.string().min(3),
    indicadores_iva: z.array(indicadorIvaSchema).min(1),
  })
  .strict();

export const maestrosCondicionesPagoSchema = z
  .object({
    version_maestro: z.string().min(4),
    fuente: z.string().min(3),
    condiciones_pago: z.array(condicionPagoSchema).min(1),
  })
  .strict();


// ---------------------------------------------------------------------------
// Expediente (documentos de la solicitud)
// ---------------------------------------------------------------------------

export const solicitudSchema = z
  .object({
    solicitud_id: z.string().regex(/^sol-\d{3}$/, 'Identificador sol-000'),
    fecha_solicitud: zFechaISO,
    solicitado_por: z
      .object({
        documento: z.string().min(6).max(20),
        nombre: z.string().min(3).max(120),
        cargo: z.string().min(3).max(120),
        area: z.string().min(3).max(120),
      })
      .strict(),
    centro_costo: z.string().regex(/^CC-\d{4}$/),
    proveedor_nit: zNit,
    moneda: z.literal('COP'),
    indicador_iva: z.string().regex(/^IV\d{2}$/),
    condicion_pago: z.string().regex(/^CP\d{2}$/),
    items: z
      .array(
        z
          .object({
            posicion: z.number().int().positive(),
            material: z.string().min(2).max(40),
            descripcion: z.string().min(3).max(200),
            cantidad: z.number().int().positive(),
            unidad: z.string().min(1).max(8),
            valor_unitario_cop: zPeso.positive(),
          })
          .strict(),
      )
      .min(1)
      .max(100),
    justificacion: z.string().min(10).max(1000),
    requiere_entrega_antes_de: zFechaISO,
  })
  .strict();

export const correoSchema = z
  .object({
    id_correo: z.string().min(4).max(60),
    de: z.string().email(),
    para: z.array(z.string().email()).min(1),
    cc: z.array(z.string().email()),
    asunto: z.string().min(3).max(200),
    fecha_envio: zFechaHoraISO,
    cuerpo: z.string().min(1).max(8000),
    adjuntos: z.array(z.string().min(3).max(80)),
  })
  .strict();

export const aprobacionSchema = z
  .object({
    aprobada_por: z
      .object({
        documento: z.string().min(6).max(20),
        nombre: z.string().min(3).max(120),
        cargo: z.string().min(3).max(120),
      })
      .strict(),
    fecha_aprobacion: zFechaISO,
    monto_aprobado_cop: zPeso,
    medio: z.enum(['CORREO', 'SAP_WORKFLOW']),
    referencia: z.string().min(4).max(80),
    centro_costo: z.string().regex(/^CC-\d{4}$/),
    observaciones: z.string().max(1000),
  })
  .strict();


// ---------------------------------------------------------------------------
// Frontera HTTP / herramientas
// ---------------------------------------------------------------------------

const zSolicitudId = z.string().regex(/^sol-\d{3}$/, 'Identificador sol-000');

export const listarSolicitudesEntradaSchema = z
  .object({
    cursor: z.string().max(512).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .strict();

export const leerExpedienteEntradaSchema = z
  .object({
    solicitud_id: zSolicitudId,
  })
  .strict();

export const validarSolicitudEntradaSchema = z
  .object({
    solicitud_id: zSolicitudId,
  })
  .strict();

/**
 * Entrada de emision de OC.
 * `confirmado_por_humano` es `z.literal(true)`: el LLM no puede satisfacerlo
 * por accidente, y sin el la emision es imposible por construccion.
 */
export const crearOrdenCompraEntradaSchema = z
  .object({
    solicitud_id: zSolicitudId,
    confirmado_por_humano: z.literal(true, {
      errorMap: () => ({
        message:
          'La emision de una orden de compra exige confirmacion explicita de un humano (confirmado_por_humano: true).',
      }),
    }),
    confirmado_por: z.string().min(3).max(120),
    idempotency_key: z.string().min(8).max(128).optional(),
  })
  .strict();

export const historialMensajeSchema = z
  .object({
    rol: z.enum(['user', 'assistant']),
    contenido: z.string().min(1).max(4000),
  })
  .strict();

export const chatAgenteEntradaSchema = z
  .object({
    mensaje: z.string().min(1).max(4000),
    solicitud_id: zSolicitudId.optional(),
    historial: z.array(historialMensajeSchema).max(40).optional(),
  })
  .strict();

export const decisionOrdenCompraEntradaSchema = z
  .object({
    solicitud_id: zSolicitudId,
    decision: z.enum(['APROBAR', 'RECHAZAR']),
    confirmado_por: z.string().min(3).max(120),
    motivo: z.string().min(3).max(500),
  })
  .strict();

export const paginacionQuerySchema = z
  .object({
    cursor: z.string().max(512).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
  })
  .strict();

export type SolicitudEntrada = z.infer<typeof solicitudSchema>;
export type CorreoEntrada = z.infer<typeof correoSchema>;
export type AprobacionEntrada = z.infer<typeof aprobacionSchema>;
export type CrearOrdenCompraEntrada = z.infer<typeof crearOrdenCompraEntradaSchema>;
export type ChatAgenteEntrada = z.infer<typeof chatAgenteEntradaSchema>;
export type DecisionOrdenCompraEntrada = z.infer<typeof decisionOrdenCompraEntradaSchema>;
export type ListarSolicitudesEntrada = z.infer<typeof listarSolicitudesEntradaSchema>;
