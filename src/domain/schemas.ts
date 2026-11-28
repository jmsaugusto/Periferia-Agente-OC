/**
 * Esquemas de validacion de frontera (zod, `.strict()`).
 *
 * Se usan para:
 *  1. Validar los maestros y documentos leidos del disco (fixtures, 7.1).
 *  2. Validar los argumentos de las herramientas (regla 03: rechazar campos no
 *     declarados) y el payload `OrdenCompra` (7.4) antes de enviarlo a SAP.
 */

import { z } from 'zod';
import type { Maestros, Paquete, Solicitud } from './types.js';

// ---------------------------------------------------------------------------
// Documentos del expediente (fixtures)
// ---------------------------------------------------------------------------

export const solicitudSchema = z
  .object({
    solicitud_id: z.string().min(4).max(40),
    solicitante: z.string().min(2).max(120),
    proveedor_nombre: z.string().min(2).max(160),
    proveedor_nit: z.string().min(5).max(20).optional(),
    descripcion: z.string().min(3).max(300),
    centro_costo: z.string().min(3).max(30),
    subarea: z.string().min(2).max(80),
    cantidad: z.number().positive(),
    valor_unitario: z.number().nonnegative(),
    valor_total: z.number().nonnegative(),
    moneda: z.enum(['COP', 'USD']),
    indicador_iva: z.string().min(1).max(10).optional(),
    condiciones_pago: z.string().min(1).max(10).optional(),
    fecha_solicitud: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha YYYY-MM-DD'),
  })
  .strict();

export const correoSchema = z
  .object({
    id: z.string().min(2).max(80),
    de: z.string().min(3).max(160),
    asunto: z.string().min(1).max(300),
    fecha: z.string().min(10).max(40),
    cuerpo: z.string().max(8000).optional(),
    adjuntos: z.array(z.string().max(80)).optional(),
    para: z.string().max(160).optional(),
    nota_fixture: z.string().max(500).optional(),
  })
  .passthrough();

export const aprobacionJsonSchema = z
  .object({
    de: z.string().min(3).max(160),
    para: z.string().min(3).max(160),
    fecha: z.string().min(10).max(40),
    asunto: z.string().min(1).max(300),
    cuerpo: z.string().min(1).max(8000),
    cc: z.array(z.string().max(160)).optional(),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// Maestros
// ---------------------------------------------------------------------------

export const proveedorMaestroSchema = z
  .object({
    codigo_sap: z.string().min(2).max(12),
    nit: z.string().min(5).max(20),
    nombre: z.string().min(2).max(160),
    condiciones_pago_default: z.string().min(1).max(10),
    indicador_iva_default: z.string().min(1).max(10),
    activo: z.boolean(),
  })
  .strict();

export const aprobadorMaestroSchema = z
  .object({
    email: z.string().min(3).max(160),
    nombre: z.string().min(2).max(120),
    tope: z.number().nonnegative(),
  })
  .strict();

export const centroCostoMaestroSchema = z
  .object({
    centro_costo: z.string().min(3).max(30),
    nombre: z.string().min(2).max(120),
    subareas: z.array(z.string().min(2).max(80)),
    aprobadores: z.array(aprobadorMaestroSchema).min(1),
  })
  .strict();

export const indicadorIvaMaestroSchema = z
  .object({
    codigo: z.string().min(1).max(10),
    descripcion: z.string().min(2).max(120),
    tasa: z.number().min(0).max(1),
  })
  .strict();

export const condicionPagoMaestroSchema = z
  .object({
    codigo: z.string().min(1).max(10),
    descripcion: z.string().min(2).max(120),
    dias: z.number().int().min(0).max(365),
  })
  .strict();

export const maestrosSchema = z
  .object({
    proveedores: z.array(proveedorMaestroSchema),
    centros_costo: z.array(centroCostoMaestroSchema),
    indicadores_iva: z.array(indicadorIvaMaestroSchema),
    condiciones_pago: z.array(condicionPagoMaestroSchema),
  })
  .strict();


// ---------------------------------------------------------------------------
// Paquete normalizado (7.2) - valida lo que trae el LLM hacia oc_validar
// ---------------------------------------------------------------------------

export const paqueteSchema = z
  .object({
    correo: z.object({ id: z.string(), de: z.string(), asunto: z.string(), fecha: z.string() }).passthrough(),
    solicitud: solicitudSchema,
    cotizacion: z
      .object({
        proveedor: z.string(),
        nit: z.string().nullable(),
        total: z.number(),
        moneda: z.string(),
        validez_hasta: z.string().nullable(),
        texto: z.string(),
      })
      .passthrough()
      .nullable(),
    aprobacion: z
      .object({
        de: z.string(),
        para: z.string(),
        fecha: z.string(),
        asunto: z.string(),
        aprobado: z.boolean(),
        texto: z.string(),
      })
      .passthrough()
      .nullable(),
    factura: z
      .object({ numero: z.string(), fecha: z.string(), total: z.number() })
      .passthrough()
      .nullable(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Entrada de las herramientas (contrato 6.2)
// ---------------------------------------------------------------------------

export const casoEntradaSchema = z
  .object({ caso: z.string().trim().min(3).max(80) })
  .strict();

export const validarEntradaSchema = z
  .object({ caso: z.string().trim().min(3).max(80), paquete: paqueteSchema })
  .strict();

export const derivadosSchema = z
  .object({
    indicador_iva: z.string().nullable(),
    condiciones_pago: z.string().nullable(),
    detalle: z.array(z.string().max(400)),
  })
  .strict();

export const construirPayloadEntradaSchema = z
  .object({
    caso: z.string().trim().min(3).max(80),
    paquete: paqueteSchema,
    derivados: derivadosSchema,
  })
  .strict();

export const generarEvidenciaEntradaSchema = z
  .object({ caso: z.string().trim().min(3).max(80) })
  .strict();

export const crearEntradaSchema = z
  .object({
    caso: z.string().trim().min(3).max(80),
    payload: z.unknown(),
    confirmado: z.boolean().optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// 7.4 Payload OrdenCompra (se valida antes de tocar SAP)
// ---------------------------------------------------------------------------

export const ordenCompraSchema = z
  .object({
    referencia: z
      .object({
        solicitud_id: z.string().min(2),
        correo_id: z.string().min(2),
        cotizacion_ref: z.string().nullable(),
      })
      .strict(),
    sociedad: z.literal('1000'),
    organizacion_compras: z.literal('1000'),
    proveedor: z
      .object({
        codigo_sap: z.string().min(2),
        nit: z.string().min(2),
        nombre: z.string().min(2),
      })
      .strict(),
    moneda: z.enum(['COP', 'USD']),
    condiciones_pago: z.string().min(1).max(10),
    aprobador: z
      .object({
        email: z.string().min(3),
        fecha_aprobacion: z.string().min(10),
        evidencia_sha256: z.string().length(64),
      })
      .strict(),
    posiciones: z
      .array(
        z
          .object({
            numero: z.number().int().positive(),
            descripcion: z.string().min(1).max(40),
            cantidad: z.number().positive(),
            unidad: z.enum(['UN', 'H', 'MES']),
            precio_unitario: z.number().nonnegative(),
            centro_costo: z.string().min(2),
            subarea: z.string().min(2),
            indicador_iva: z.string().min(1).max(10),
          })
          .strict(),
      )
      .min(1),
    excepciones: z
      .array(
        z
          .object({
            codigo: z.string().min(2).max(24),
            detalle: z.string().min(1).max(500),
            confirmado_por: z.string().min(2).max(120).nullable(),
          })
          .strict(),
      ),
  })
  .strict();

// ---------------------------------------------------------------------------
// Frontera HTTP (chat con historial stateless y decisiones humanas)
// ---------------------------------------------------------------------------

const zSolicitudId = z.string().regex(/^sol-\d{3}$/, 'Identificador sol-000');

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
    confirmado: z.boolean().optional(),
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

/** Interpreta un objeto desconocido como un paquete ya validado (o falla). */
export function parsearPaquete(crudo: unknown): Paquete {
  return paqueteSchema.parse(crudo) as Paquete;
}

/** Interpreta un objeto desconocido como una solicitud validada. */
export function parsearSolicitud(crudo: unknown): Solicitud {
  return solicitudSchema.parse(crudo) as Solicitud;
}

/** Interpreta el conjunto de maestros ya leidos (defensa en profundidad). */
export function parsearMaestros(crudo: unknown): Maestros {
  return maestrosSchema.parse(crudo) as Maestros;
}

export type ChatAgenteEntrada = z.infer<typeof chatAgenteEntradaSchema>;
export type DecisionOrdenCompraEntrada = z.infer<typeof decisionOrdenCompraEntradaSchema>;

