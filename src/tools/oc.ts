/**
 * Herramientas (tools) del agente de compras.
 *
 * Cada herramienta es una funcion tipada y validada con zod que:
 *  - recibe un objeto `.strict()` (rechaza campos no declarados),
 *  - nunca lanza hacia el LLM: devuelve `{ok:true,...}` o
 *    `{ok:false, codigo, mensaje}` para que el modelo razone y reintente,
 *  - delega en un caso de uso (nunca accede a infraestructura directamente).
 *
 * Se exporta ademas `TOOLS_OPENAI`: el JSON Schema que consume el ciclo de
 * Tool Calling del SDK de `openai`.
 */

import { z } from 'zod';
import { esErrorDominio, mensajeSeguro } from '../domain/errors.js';
import {
  crearOrdenCompraEntradaSchema,
  leerExpedienteEntradaSchema,
  listarSolicitudesEntradaSchema,
  validarSolicitudEntradaSchema,
} from '../domain/schemas.js';
import type {
  Aprobacion,
  CorreoOrigen,
  CotizacionResumen,
  DecisionValidacion,
  FacturaResumen,
  Solicitud,
} from '../domain/types.js';
import type { Contenedor } from '../composition/container.js';
import { logger } from '../infrastructure/logging/logger.js';

// ---------------------------------------------------------------------------
// Tipos de resultado
// ---------------------------------------------------------------------------

export interface FalloHerramienta {
  readonly ok: false;
  readonly codigo: string;
  readonly mensaje: string;
  readonly detalle?: string;
}

export interface ExitoListar {
  readonly ok: true;
  readonly items: readonly {
    readonly solicitud_id: string;
    readonly fecha_solicitud: string;
    readonly solicitante: string;
    readonly centro_costo: string;
    readonly total_estimado_cop: number;
    readonly tiene_factura_previa: boolean;
    readonly estado_proceso: string;
  }[];
  readonly next_cursor: string | null;
  readonly total: number;
  readonly paginacion: string;
}

export interface ExitoLeerExpediente {
  readonly ok: true;
  readonly solicitud_id: string;
  readonly solicitud: Solicitud;
  readonly correo: CorreoOrigen | null;
  readonly aprobacion: Aprobacion | null;
  readonly cotizacion: CotizacionResumen | null;
  readonly factura: FacturaResumen | null;
  readonly total_estimado_cop: number;
  readonly archivos_faltantes: readonly string[];
  readonly nota: string;
}

export interface ExitoValidar {
  readonly ok: true;
  readonly solicitud_id: string;
  readonly veredicto: DecisionValidacion['veredicto'];
  readonly elegible_para_oc: boolean;
  readonly requiere_confirmacion_humana: boolean;
  readonly escalar_a: string;
  readonly resumen: string;
  readonly controles: readonly {
    readonly codigo: string;
    readonly nombre: string;
    readonly estado: string;
    readonly severidad: string;
    readonly detalle: string;
  }[];
  readonly controles_fallidos: readonly string[];
  readonly totales: DecisionValidacion['totales'];
  readonly propuesta_oc: DecisionValidacion['propuesta_oc'];
  readonly instruccion: string;
}

export interface ExitoCrearOrden {
  readonly ok: true;
  readonly numero_oc: string;
  readonly solicitud_id: string;
  readonly idempotente: boolean;
  readonly total_cop: number;
  readonly proveedor_razon_social: string;
  readonly confirmado_por: string;
  readonly fecha_emision: string;
  readonly sap: unknown;
  readonly mensaje: string;
}

export type ResultadoListar = ExitoListar | FalloHerramienta;
export type ResultadoLeerExpediente = ExitoLeerExpediente | FalloHerramienta;
export type ResultadoValidar = ExitoValidar | FalloHerramienta;
export type ResultadoCrearOrden = ExitoCrearOrden | FalloHerramienta;

export interface TrazaHerramienta {
  readonly herramienta: string;
  readonly entrada: unknown;
  readonly resultado: unknown;
  readonly duracion_ms: number;
}

// ---------------------------------------------------------------------------
// Utilidades internas
// ---------------------------------------------------------------------------

function fallo(codigo: string, mensaje: string, detalle?: string): FalloHerramienta {
  return detalle === undefined
    ? { ok: false, codigo, mensaje }
    : { ok: false, codigo, mensaje, detalle };
}

/** Convierte un error de zod en un fallo legible por el modelo. */
function falloValidacion(error: z.ZodError): FalloHerramienta {
  const detalle = error.issues
    .map((issue) => `${issue.path.join('.') || '(raiz)'}: ${issue.message}`)
    .join(' | ');
  return fallo('ENTRADA_INVALIDA', 'Los argumentos de la herramienta no son validos.', detalle);
}

/** Convierte cualquier excepcion en un fallo seguro (sin stack traces). */
function falloInesperado(error: unknown, herramienta: string): FalloHerramienta {
  if (esErrorDominio(error)) {
    return fallo(error.codigo, error.message, error.detalle ?? undefined);
  }
  logger.error('Error inesperado en herramienta', { herramienta });
  return fallo('ERROR_INTERNO', mensajeSeguro(error));
}

// ---------------------------------------------------------------------------
// 1. listar_solicitudes
// ---------------------------------------------------------------------------

/**
 * Lista la bandeja de solicitudes con paginacion por cursor.
 * Maximo 50 elementos por pagina (regla 02: nunca listar sin limite).
 */
export async function listarSolicitudes(
  contenedor: Contenedor,
  entradaDesconocida: unknown,
): Promise<ResultadoListar> {
  const analisis = listarSolicitudesEntradaSchema.safeParse(entradaDesconocida);
  if (!analisis.success) return falloValidacion(analisis.error);

  try {
    const pagina = await contenedor.listarSolicitudes.ejecutar(analisis.data);
    return {
      ok: true,
      items: pagina.items.map((item) => ({
        solicitud_id: item.solicitud_id,
        fecha_solicitud: item.fecha_solicitud,
        solicitante: item.solicitante,
        centro_costo: item.centro_costo,
        total_estimado_cop: item.total_estimado_cop,
        tiene_factura_previa: item.tiene_factura_previa,
        estado_proceso: item.estado_proceso,
      })),
      next_cursor: pagina.next_cursor,
      total: pagina.total,
      paginacion:
        pagina.next_cursor === null
          ? 'No hay mas paginas disponibles.'
          : `Para la siguiente pagina invoca listar_solicitudes con cursor="${pagina.next_cursor}".`,
    };
  } catch (error) {
    return falloInesperado(error, 'listar_solicitudes');
  }
}

// ---------------------------------------------------------------------------
// 2. leer_expediente_solicitud
// ---------------------------------------------------------------------------

/**
 * Devuelve el expediente de una solicitud: correo de origen, solicitud,
 * cotizacion, aprobacion y (si existe) factura del proveedor.
 */
export async function leerExpedienteSolicitud(
  contenedor: Contenedor,
  entradaDesconocida: unknown,
): Promise<ResultadoLeerExpediente> {
  const analisis = leerExpedienteEntradaSchema.safeParse(entradaDesconocida);
  if (!analisis.success) return falloValidacion(analisis.error);

  try {
    const expediente = await contenedor.leerExpediente.ejecutar(analisis.data.solicitud_id);
    return {
      ok: true,
      solicitud_id: expediente.solicitud_id,
      solicitud: expediente.solicitud,
      correo: expediente.correo,
      aprobacion: expediente.aprobacion,
      cotizacion: expediente.cotizacion,
      factura: expediente.factura,
      total_estimado_cop: expediente.total_estimado_cop,
      archivos_faltantes: expediente.archivos_faltantes,
      nota:
        expediente.factura === null
          ? 'El expediente NO contiene factura del proveedor (compra no retroactiva).'
          : 'El expediente contiene factura del proveedor: verifica el control de retroactividad con validar_maestros_y_controles.',
    };
  } catch (error) {
    return falloInesperado(error, 'leer_expediente_solicitud');
  }
}

// ---------------------------------------------------------------------------
// 3. validar_maestros_y_controles
// ---------------------------------------------------------------------------

/**
 * Ejecuta los diez controles deterministas contra los maestros SAP.
 * Es la unica fuente de verdad sobre si una solicitud puede generar OC.
 */
export async function validarMaestrosYControles(
  contenedor: Contenedor,
  entradaDesconocida: unknown,
): Promise<ResultadoValidar> {
  const analisis = validarSolicitudEntradaSchema.safeParse(entradaDesconocida);
  if (!analisis.success) return falloValidacion(analisis.error);

  try {
    const { decision } = await contenedor.validarSolicitud.ejecutar(analisis.data.solicitud_id);
    return {
      ok: true,
      solicitud_id: decision.solicitud_id,
      veredicto: decision.veredicto,
      elegible_para_oc: decision.elegible_para_oc,
      requiere_confirmacion_humana: decision.requiere_confirmacion_humana,
      escalar_a: decision.escalar_a,
      resumen: decision.resumen,
      controles: decision.controles.map((control) => ({
        codigo: control.codigo,
        nombre: control.nombre,
        estado: control.estado,
        severidad: control.severidad,
        detalle: control.detalle,
      })),
      controles_fallidos: decision.controles_fallidos,
      totales: decision.totales,
      propuesta_oc: decision.propuesta_oc,
      instruccion:
        decision.veredicto === 'LISTO_PARA_OC'
          ? 'La solicitud es elegible. Presenta la propuesta de OC al humano y solicita confirmacion explicita ANTES de invocar crear_orden_compra_sap.'
          : 'NO es posible emitir orden de compra. Explica al humano el motivo usando los controles fallidos y no llames a crear_orden_compra_sap.',
    };
  } catch (error) {
    return falloInesperado(error, 'validar_maestros_y_controles');
  }
}

// ---------------------------------------------------------------------------
// 4. crear_orden_compra_sap
// ---------------------------------------------------------------------------

/**
 * Emite la orden de compra en el SAP simulado.
 *
 * Doble candado de seguridad:
 *  - `confirmado_por_humano` es `z.literal(true)`: un `false` o su ausencia se
 *    rechaza en el esquema antes de llegar al caso de uso.
 *  - El caso de uso revalida los controles en el instante de la emision, de modo
 *    que un cambio de maestros invalida la operacion aunque el humano confirme.
 * La emision es idempotente: reintentar devuelve la misma OC con
 * `idempotente: true`.
 */
export async function crearOrdenCompraSap(
  contenedor: Contenedor,
  entradaDesconocida: unknown,
): Promise<ResultadoCrearOrden> {
  const analisis = crearOrdenCompraEntradaSchema.safeParse(entradaDesconocida);
  if (!analisis.success) {
    const error = falloValidacion(analisis.error);
    const esConfirmacion =
      error.detalle !== undefined && error.detalle.includes('confirmado_por_humano');
    if (!esConfirmacion) return error;
    return {
      ...error,
      codigo: 'CONFIRMACION_HUMANA_REQUERIDA',
      mensaje:
        'La emision de una orden de compra exige confirmacion explicita de un humano. Solicita al usuario que apruebe la OC en la interfaz y vuelve a intentarlo.',
    };
  }

  try {
    const resultado = await contenedor.emitirOrdenCompra.ejecutar({
      solicitudId: analisis.data.solicitud_id,
      confirmadoPorHumano: analisis.data.confirmado_por_humano,
      confirmadoPor: analisis.data.confirmado_por,
    });

    return {
      ok: true,
      numero_oc: resultado.orden.numero_oc,
      solicitud_id: resultado.orden.solicitud_id,
      idempotente: resultado.idempotente,
      total_cop: resultado.orden.total_cop,
      proveedor_razon_social: resultado.orden.proveedor_razon_social,
      confirmado_por: resultado.orden.confirmado_por,
      fecha_emision: resultado.orden.fecha_emision,
      sap: resultado.orden.sap,
      mensaje: resultado.idempotente
        ? `La orden ${resultado.orden.numero_oc} ya existia para ${resultado.orden.solicitud_id}; se devuelve la misma orden (operacion idempotente, no se duplico en SAP).`
        : `Orden de compra ${resultado.orden.numero_oc} creada en SAP para ${resultado.orden.solicitud_id} por ${resultado.orden.total_cop} COP.`,
    };
  } catch (error) {
    return falloInesperado(error, 'crear_orden_compra_sap');
  }
}

// ---------------------------------------------------------------------------
// Descriptor de herramientas para el ciclo de Tool Calling
// ---------------------------------------------------------------------------

/**
 * Herramientas en JSON Schema para el SDK de OpenAI.
 * Se declaran explicitamente (en lugar de derivarlas de zod) para controlar el
 * texto exacto que ve el modelo: descripciones imperativas y enums cerrados que
 * le impiden inventar parametros.
 */
export const TOOLS_OPENAI = [
  {
    type: 'function' as const,
    function: {
      name: 'listar_solicitudes',
      description:
        'Lista las solicitudes de compra de la bandeja, paginadas por cursor. Usala cuando el usuario pida ver que solicitudes hay o cuando no conozca el identificador.',
      parameters: {
        type: 'object',
        properties: {
          cursor: {
            type: 'string',
            description:
              'Cursor opaco devuelto por una llamada anterior. Omitelo para la primera pagina.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            description: 'Cantidad de solicitudes a devolver (1-50, por defecto 10).',
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'leer_expediente_solicitud',
      description:
        'Lee el expediente completo de una solicitud: correo de origen, datos de la solicitud, cotizacion, aprobacion y factura del proveedor si existe. Usala para entender el caso antes de validar.',
      parameters: {
        type: 'object',
        properties: {
          solicitud_id: {
            type: 'string',
            pattern: '^sol-[0-9]{3}$',
            description: 'Identificador de la solicitud, por ejemplo sol-001.',
          },
        },
        required: ['solicitud_id'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'validar_maestros_y_controles',
      description:
        'Ejecuta los 10 controles obligatorios contra los maestros SAP (proveedor activo, centro de costo, IVA, condicion de pago, tope de aprobacion, aprobacion del lider, consistencia de montos, no retroactividad y duplicidad). Es la UNICA fuente de verdad sobre si se puede emitir la OC.',
      parameters: {
        type: 'object',
        properties: {
          solicitud_id: {
            type: 'string',
            pattern: '^sol-[0-9]{3}$',
            description: 'Identificador de la solicitud a validar.',
          },
        },
        required: ['solicitud_id'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'crear_orden_compra_sap',
      description:
        'Emite la orden de compra en SAP. SOLO debe invocarse despues de que validar_maestros_y_controles devuelva veredicto LISTO_PARA_OC y de que el usuario haya confirmado explicitamente la aprobacion en la interfaz. Si no hay confirmacion humana, NO la invoques.',
      parameters: {
        type: 'object',
        properties: {
          solicitud_id: {
            type: 'string',
            pattern: '^sol-[0-9]{3}$',
            description: 'Identificador de la solicitud aprobada.',
          },
          confirmado_por_humano: {
            type: 'boolean',
            enum: [true],
            description:
              'Debe ser exactamente true. Solo se envia tras la confirmacion explicita del usuario en la interfaz.',
          },
          confirmado_por: {
            type: 'string',
            description: 'Nombre o documento del humano que confirma la emision.',
          },
          idempotency_key: {
            type: 'string',
            description: 'Opcional. Clave de idempotencia para reintentos seguros.',
          },
        },
        required: ['solicitud_id', 'confirmado_por_humano', 'confirmado_por'],
        additionalProperties: false,
      },
    },
  },
] as const;

export type NombreHerramienta = (typeof TOOLS_OPENAI)[number]['function']['name'];

/**
 * Despachador unico: el orquestador llama aqui con el nombre y los argumentos
 * crudos devueltos por el LLM. Toda la validacion ocurre dentro de cada tool.
 */
export async function ejecutarHerramienta(
  contenedor: Contenedor,
  nombre: string,
  argumentos: unknown,
): Promise<unknown> {
  switch (nombre) {
    case 'listar_solicitudes':
      return listarSolicitudes(contenedor, argumentos);
    case 'leer_expediente_solicitud':
      return leerExpedienteSolicitud(contenedor, argumentos);
    case 'validar_maestros_y_controles':
      return validarMaestrosYControles(contenedor, argumentos);
    case 'crear_orden_compra_sap':
      return crearOrdenCompraSap(contenedor, argumentos);
    default:
      return fallo(
        'HERRAMIENTA_DESCONOCIDA',
        `La herramienta "${nombre}" no existe. Disponibles: listar_solicitudes, leer_expediente_solicitud, validar_maestros_y_controles, crear_orden_compra_sap.`,
      );
  }
}



