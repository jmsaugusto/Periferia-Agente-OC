/**
 * Herramientas del agente de ordenes de compra (contrato exacto del PRD 6.2/7).
 *
 * Cada herramienta es un objeto con tres miembros:
 *  - `description`: una frase (es lo unico que el modelo lee para decidir).
 *  - `args`: esquemas zod con `.describe()`; el backend valida antes de ejecutar.
 *  - `execute(args, ctx)`: devuelve SIEMPRE un string JSON
 *    `{ ok: true, data }` o `{ ok: false, error }`. Nunca lanza.
 *
 * El nombre que ve el modelo es `<archivo>_<export>`: `oc_leer_paquete`,
 * `oc_validar`, `oc_construir_payload`, `oc_generar_evidencia`, `oc_crear`.
 * `demo.ts` las importa y ejecuta sin modelo de lenguaje.
 */

import { z } from 'zod';
import {
  casoEntradaSchema,
  validarEntradaSchema,
  construirPayloadEntradaSchema,
  generarEvidenciaEntradaSchema,
  crearEntradaSchema,
  ordenCompraSchema,
} from '../domain/schemas.js';
import { validarReglas } from '../domain/controles.js';
import { esErrorDominio, ErrorDominio, mensajeSeguro } from '../domain/errors.js';
import type {
  Derivados,
  Excepcion,
  OrdenCompra,
  Paquete,
  ResultadoValidacion,
  TrazabilidadPayload,
} from '../domain/types.js';
import type { MaestrosRepository, PaquetesRepository } from '../domain/ports/index.js';
import type { SapMockAdapter } from '../sap/mock.js';
import {
  agregarFilaControl,
  generarEvidencia,
  guardarTrazabilidad,
} from '../out/escritor.js';
import { logger } from '../infrastructure/logging/logger.js';

// ---------------------------------------------------------------------------
// Contexto de ejecucion (contrato 6.2: ctx.directory = raiz del proyecto)
// ---------------------------------------------------------------------------

export interface CtxHerramienta {
  readonly directory: string;
  readonly sessionId: string;
}

interface Recursos {
  readonly paquetes: PaquetesRepository;
  readonly maestros: MaestrosRepository;
  readonly sap: SapMockAdapter;
  readonly outDir: string;
}

let recursos: Recursos | null = null;

/** Inyecta los recursos compartidos (llamado por el contenedor de composicion). */
export function registrarRecursosOc(valor: Recursos): void {
  recursos = valor;
}

function obtenerRecursos(): Recursos {
  if (recursos === null) {
    throw new ErrorDominio(
      'ERROR_SAP_ADAPTADOR',
      'Las herramientas OC no fueron inicializadas (falta registrarRecursosOc).',
    );
  }
  return recursos;
}

// ---------------------------------------------------------------------------
// Utilidades de resultado (execute nunca lanza)
// ---------------------------------------------------------------------------

function exito(data: unknown): string {
  return JSON.stringify({ ok: true, data });
}

function fallo(error: string): string {
  return JSON.stringify({ ok: false, error: error.slice(0, 500) });
}

/** Ejecuta una operacion capturando cualquier error como `{ok:false,error}`. */
async function ejecutarSeguro(operacion: () => Promise<unknown>): Promise<string> {
  try {
    return exito(await operacion());
  } catch (error) {
    if (esErrorDominio(error)) {
      logger.warn('Fallo controlado en herramienta OC', { codigo: error.codigo });
      return fallo(`${error.codigo}: ${error.message}`);
    }
    logger.error('Error inesperado en herramienta OC', {
      detalle: mensajeSeguro(error).slice(0, 300),
    });
    return fallo(mensajeSeguro(error));
  }
}

/** Valida argumentos con el esquema dado; devuelve el error listo para el modelo. */
function validarArgs<T extends z.ZodTypeAny>(
  esquema: T,
  args: unknown,
): { ok: true; data: z.infer<T> } | { ok: false; respuesta: string } {
  const analisis = esquema.safeParse(args);
  if (analisis.success) return { ok: true, data: analisis.data };
  const detalle = analisis.error.issues
    .map((issue) => `${issue.path.join('.') || '(raiz)'}: ${issue.message}`)
    .join(' | ');
  return { ok: false, respuesta: fallo(`ENTRADA_INVALIDA: ${detalle.slice(0, 400)}`) };
}

function normalizarCaso(caso: string): string {
  return caso.trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// 1. leer_paquete (oc_leer_paquete) - HU-1, seccion 7.2
// ---------------------------------------------------------------------------

export const leer_paquete = {
  description:
    'Lee y normaliza el paquete completo del caso: correo, solicitud, cotizacion, aprobacion y factura (null si falta un adjunto).',
  args: {
    caso: z
      .string()
      .describe('Nombre de la carpeta del caso en fixtures/reto-03/solicitudes/ (ej. sol-001)'),
  },
  async execute(args: { caso: string }, ctx: CtxHerramienta): Promise<string> {
    const validacion = validarArgs(casoEntradaSchema, args);
    if (!validacion.ok) return validacion.respuesta;
    const caso = normalizarCaso(validacion.data.caso);

    return ejecutarSeguro(async () => {
      const r = obtenerRecursos();
      void ctx;
      const paquete = await r.paquetes.leerPaquete(caso);
      // El paquete se devuelve SIN la clave 'caso' para respetar el schema 7.2.
      return paquete;
    });
  },
};

/** Alias requerido por la convencion de nombres `oc_<export>`. */
export const oc_leer_paquete = leer_paquete;

// ---------------------------------------------------------------------------
// 2. validar (oc_validar) - HU-2, reglas RC1..RC10 de la seccion 7.3
// ---------------------------------------------------------------------------

export const validar = {
  description:
    'Ejecuta las reglas de control RC1-RC10 contra los maestros y devuelve { apta, bloqueos[], confirmaciones[], derivados, retroactiva }.',
  args: {
    caso: z.string().describe('Nombre de la carpeta del caso (ej. sol-004)'),
    paquete: z.unknown().describe('Paquete normalizado devuelto por oc_leer_paquete'),
  },
  async execute(args: { caso: string; paquete: unknown }, ctx: CtxHerramienta): Promise<string> {
    const validacion = validarArgs(validarEntradaSchema, args);
    if (!validacion.ok) return validacion.respuesta;
    const caso = normalizarCaso(validacion.data.caso);
    const paquete = validacion.data.paquete as Paquete;

    return ejecutarSeguro(async () => {
      const r = obtenerRecursos();
      void ctx;
      const maestros = await r.maestros.obtener();
      const resultado = validarReglas(paquete, maestros);
      return { caso, ...resultado } satisfies ResultadoValidacion & { caso: string };
    });
  },
};

/** Alias requerido por la convencion de nombres `oc_<export>`. */
export const oc_validar = validar;

// ---------------------------------------------------------------------------
// 3. construir_payload (oc_construir_payload) - HU-3, payload 7.4
// ---------------------------------------------------------------------------

const MAX_DESCRIPCION = 40;

function referenciaCotizacion(paquete: Paquete): string | null {
  if (paquete.cotizacion === null) return null;
  const linea = /^COTIZACI[OÓ]N\s+(.+)$/im.exec(paquete.cotizacion.texto);
  const numero = linea?.[1]?.trim();
  return numero !== undefined && numero.length > 0 ? numero : null;
}

function construirExcepciones(
  validacion: ResultadoValidacion,
  paquete: Paquete,
  derivados: Derivados,
): Excepcion[] {
  const excepciones: Excepcion[] = [];
  for (const c of validacion.confirmaciones) {
    excepciones.push({ codigo: c.codigo, detalle: c.detalle, confirmado_por: null });
  }
  if (validacion.retroactiva) {
    excepciones.push({
      codigo: 'RETROACTIVA',
      detalle: `Factura ${paquete.factura?.numero ?? '(sin numero)'} anterior a la solicitud; OC retroactiva.`,
      confirmado_por: null,
    });
  }
  if (derivados.indicador_iva !== null) {
    excepciones.push({
      codigo: 'RC6_DERIVADO',
      detalle: `Indicador de IVA derivado del proveedor: ${derivados.indicador_iva}.`,
      confirmado_por: null,
    });
  }
  if (derivados.condiciones_pago !== null) {
    excepciones.push({
      codigo: 'RC7_DERIVADO',
      detalle: `Condiciones de pago derivadas del proveedor: ${derivados.condiciones_pago}.`,
      confirmado_por: null,
    });
  }
  return excepciones;
}

function construirCamposTrazabilidad(
  paquete: Paquete,
  payload: OrdenCompra,
  derivados: Derivados,
): TrazabilidadPayload['campos'] {
  return {
    'referencia.solicitud_id': { valor: payload.referencia.solicitud_id, fuente: 'solicitud' },
    'referencia.correo_id': { valor: payload.referencia.correo_id, fuente: 'correo' },
    'referencia.cotizacion_ref': { valor: payload.referencia.cotizacion_ref, fuente: 'cotizacion' },
    sociedad: { valor: payload.sociedad, fuente: 'configuracion (PRD 7.4)' },
    organizacion_compras: { valor: payload.organizacion_compras, fuente: 'configuracion (PRD 7.4)' },
    'proveedor.codigo_sap': { valor: payload.proveedor.codigo_sap, fuente: 'maestro.proveedores' },
    'proveedor.nit': { valor: payload.proveedor.nit, fuente: 'solicitud + maestro.proveedores' },
    'proveedor.nombre': { valor: payload.proveedor.nombre, fuente: 'maestro.proveedores' },
    moneda: { valor: payload.moneda, fuente: 'solicitud' },
    condiciones_pago: {
      valor: payload.condiciones_pago,
      fuente: derivados.condiciones_pago !== null ? 'derivado (maestro.proveedores)' : 'solicitud',
    },
    'aprobador.email': { valor: payload.aprobador.email, fuente: 'maestro.centros_costo' },
    'aprobador.fecha_aprobacion': { valor: payload.aprobador.fecha_aprobacion, fuente: 'aprobacion' },
    'aprobador.evidencia_sha256': {
      valor: payload.aprobador.evidencia_sha256,
      fuente: 'derivado (out/<caso>/aprobacion.txt)',
    },
    'posiciones[0].descripcion': {
      valor: payload.posiciones[0]?.descripcion,
      fuente: 'solicitud (truncada a 40)',
    },
    'posiciones[0].cantidad': { valor: payload.posiciones[0]?.cantidad, fuente: 'solicitud' },
    'posiciones[0].unidad': { valor: payload.posiciones[0]?.unidad, fuente: 'derivado (PRD 7.4)' },
    'posiciones[0].precio_unitario': { valor: payload.posiciones[0]?.precio_unitario, fuente: 'solicitud' },
    'posiciones[0].centro_costo': { valor: payload.posiciones[0]?.centro_costo, fuente: 'solicitud' },
    'posiciones[0].subarea': { valor: payload.posiciones[0]?.subarea, fuente: 'solicitud' },
    'posiciones[0].indicador_iva': {
      valor: payload.posiciones[0]?.indicador_iva,
      fuente: derivados.indicador_iva !== null ? 'derivado (maestro.proveedores)' : 'solicitud',
    },
    total: { valor: paquete.solicitud.valor_total, fuente: 'solicitud' },
  };
}

export const construir_payload = {
  description:
    'Construye el payload exacto de la orden de compra (7.4), lo valida con zod, guarda out/<caso>/trazabilidad.json y devuelve el objeto OrdenCompra con su ruta de trazabilidad.',
  args: {
    caso: z.string().describe('Nombre de la carpeta del caso (ej. sol-001)'),
    paquete: z.unknown().describe('Paquete normalizado devuelto por oc_leer_paquete'),
    derivados: z
      .object({
        indicador_iva: z.string().nullable().describe('Indicador de IVA derivado (o null)'),
        condiciones_pago: z.string().nullable().describe('Condiciones de pago derivadas (o null)'),
        detalle: z.array(z.string()).describe('Notas de derivacion para la trazabilidad'),
      })
      .describe('Valores derivados devueltos por oc_validar'),
  },
  async execute(
    args: {
      caso: string;
      paquete: unknown;
      derivados: { indicador_iva: string | null; condiciones_pago: string | null; detalle: string[] };
    },
    ctx: CtxHerramienta,
  ): Promise<string> {
    const validacion = validarArgs(construirPayloadEntradaSchema, args);
    if (!validacion.ok) return validacion.respuesta;
    const caso = normalizarCaso(validacion.data.caso);
    const paquete = validacion.data.paquete as Paquete;
    const derivados = validacion.data.derivados as Derivados;
    void ctx;
    return ejecutarSeguro(async () => {
      const r = obtenerRecursos();
      const maestros = await r.maestros.obtener();
      const decision = validarReglas(paquete, maestros);
      const nitSolicitud = (paquete.solicitud.proveedor_nit ?? '').replace(/[.\s]/g, '');
      const proveedor =
        maestros.proveedores.find(
          (p) => p.nit.replace(/[.\s]/g, '') === nitSolicitud && nitSolicitud.length > 0,
        ) ??
        maestros.proveedores.find(
          (p) =>
            p.nombre.localeCompare(paquete.solicitud.proveedor_nombre, 'es', {
              sensitivity: 'base',
            }) === 0,
        );
      if (proveedor === undefined) {
        throw new ErrorDominio(
          'NO_APTA_PARA_OC',
          'No es posible construir el payload: el proveedor no esta en el maestro (RC1).',
        );
      }
      const centro = maestros.centros_costo.find(
        (c) => c.centro_costo === paquete.solicitud.centro_costo,
      );
      const deAprobador = paquete.aprobacion?.de ?? '';
      const aprobador =
        centro?.aprobadores.find((a) => a.email.toLowerCase() === deAprobador.toLowerCase()) ??
        centro?.aprobadores.find((a) =>
          deAprobador.toLowerCase().startsWith(a.email.toLowerCase().split('@')[0] ?? ''),
        );
      const evidencia = paquete.aprobacion
        ? await generarEvidencia(r.outDir, caso, {
            de: paquete.aprobacion.de,
            para: paquete.aprobacion.para,
            fecha: paquete.aprobacion.fecha,
            asunto: paquete.aprobacion.asunto,
            cuerpo: paquete.aprobacion.texto,
          })
        : null;
      const iva =
        derivados.indicador_iva ?? paquete.solicitud.indicador_iva ?? proveedor.indicador_iva_default;
      const pago =
        derivados.condiciones_pago ??
        paquete.solicitud.condiciones_pago ??
        proveedor.condiciones_pago_default;
      const descripcionCruda = paquete.solicitud.descripcion;
      const descripcion =
        descripcionCruda.length > MAX_DESCRIPCION
          ? `${descripcionCruda.slice(0, MAX_DESCRIPCION - 1)}…`
          : descripcionCruda;
      const payload: OrdenCompra = {
        referencia: {
          solicitud_id: paquete.solicitud.solicitud_id,
          correo_id: paquete.correo.id,
          cotizacion_ref: referenciaCotizacion(paquete),
        },
        sociedad: '1000',
        organizacion_compras: '1000',
        proveedor: { codigo_sap: proveedor.codigo_sap, nit: proveedor.nit, nombre: proveedor.nombre },
        moneda: paquete.solicitud.moneda,
        condiciones_pago: pago,
        aprobador: {
          email: aprobador?.email ?? deAprobador,
          fecha_aprobacion: paquete.aprobacion?.fecha ?? paquete.solicitud.fecha_solicitud,
          evidencia_sha256: evidencia?.sha256 ?? 'SIN_EVIDENCIA',
        },
        posiciones: [
          {
            numero: 10,
            descripcion,
            cantidad: paquete.solicitud.cantidad,
            unidad: 'UN',
            precio_unitario: paquete.solicitud.valor_unitario,
            centro_costo: paquete.solicitud.centro_costo,
            subarea: paquete.solicitud.subarea,
            indicador_iva: iva,
          },
        ],
        excepciones: construirExcepciones(decision, paquete, derivados),
      };
      const analisis = ordenCompraSchema.safeParse(payload);
      if (!analisis.success) {
        const detalle = analisis.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join(' | ');
        throw new ErrorDominio(
          'PAYLOAD_INVALIDO',
          'El payload construido no pasa el esquema 7.4.',
          detalle.slice(0, 500),
        );
      }
      const trazabilidad: TrazabilidadPayload = {
        caso,
        generado_en: new Date().toISOString(),
        solicitud_id: paquete.solicitud.solicitud_id,
        campos: construirCamposTrazabilidad(paquete, payload, derivados),
        payload,
      };
      const rutaTrazabilidad = await guardarTrazabilidad(r.outDir, caso, trazabilidad);
      return {
        caso,
        payload,
        trazabilidad: rutaTrazabilidad,
        apta: decision.apta,
        confirmaciones: decision.confirmaciones,
      };
    });
  },
};

/** Alias requerido por la convencion de nombres `oc_<export>`. */
export const oc_construir_payload = construir_payload;

// ---------------------------------------------------------------------------
// 4. generar_evidencia (oc_generar_evidencia) - HU-4
// ---------------------------------------------------------------------------

export const generar_evidencia = {
  description:
    'Genera out/<caso>/aprobacion.txt con encabezados (de, para, fecha, asunto), cuerpo y sha256 del contenido (y aprobacion.pdf); devuelve { ruta, sha256 }.',
  args: {
    caso: z.string().describe('Nombre de la carpeta del caso (ej. sol-001)'),
  },
  async execute(args: { caso: string }, ctx: CtxHerramienta): Promise<string> {
    const validacion = validarArgs(generarEvidenciaEntradaSchema, args);
    if (!validacion.ok) return validacion.respuesta;
    const caso = normalizarCaso(validacion.data.caso);

    return ejecutarSeguro(async () => {
      const r = obtenerRecursos();
      void ctx;
      const paquete = await r.paquetes.leerPaquete(caso);
      if (paquete.aprobacion === null) {
        throw new ErrorDominio(
          'DOCUMENTO_FALTANTE',
          'No hay aprobacion en el paquete: nada que certificar.',
        );
      }
      const evidencia = await generarEvidencia(r.outDir, caso, {
        de: paquete.aprobacion.de,
        para: paquete.aprobacion.para,
        fecha: paquete.aprobacion.fecha,
        asunto: paquete.aprobacion.asunto,
        cuerpo: paquete.aprobacion.texto,
      });
      return {
        ruta: evidencia.ruta_txt,
        ruta_pdf: evidencia.ruta_pdf,
        sha256: evidencia.sha256,
      };
    });
  },
};

/** Alias requerido por la convencion de nombres `oc_<export>`. */
export const oc_generar_evidencia = generar_evidencia;

// ---------------------------------------------------------------------------
// 5. crear (oc_crear) - HU-5: doble candado + idempotencia + control.csv
// ---------------------------------------------------------------------------

export const crear = {
  description:
    'Crea la OC en SAP simulado solo si apta=true y (sin confirmaciones o confirmado=true); asigna numero secuencial desde 4500000001, es idempotente por solicitud_id y agrega la fila en out/control.csv.',
  args: {
    caso: z.string().describe('Nombre de la carpeta del caso (ej. sol-001)'),
    payload: z.unknown().describe('Payload OrdenCompra devuelto por oc_construir_payload'),
    confirmado: z
      .boolean()
      .optional()
      .describe('true solo si el humano confirmo explicitamente las pendencias'),
  },
  async execute(
    args: { caso: string; payload: unknown; confirmado?: boolean | undefined },
    ctx: CtxHerramienta,
  ): Promise<string> {
    const validacion = validarArgs(crearEntradaSchema, args);
    if (!validacion.ok) return validacion.respuesta;
    const caso = normalizarCaso(validacion.data.caso);

    return ejecutarSeguro(async () => {
      const r = obtenerRecursos();

      // 1) El payload debe ser exactamente el esquema 7.4.
      const analisisPayload = ordenCompraSchema.safeParse(validacion.data.payload);
      if (!analisisPayload.success) {
        const detalle = analisisPayload.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join(' | ');
        throw new ErrorDominio(
          'PAYLOAD_INVALIDO',
          'El payload no cumple el esquema de la seccion 7.4.',
          detalle.slice(0, 400),
        );
      }
      const payload = analisisPayload.data as OrdenCompra;

      // 2) Revalida las reglas con el paquete actual (fuente de verdad).
      const paquete = await r.paquetes.leerPaquete(caso);
      const maestros = await r.maestros.obtener();
      const decision = validarReglas(paquete, maestros);

      // 3) Candado 1: apta.
      if (!decision.apta) {
        await agregarFilaControl(r.outDir, {
          solicitud_id: paquete.solicitud.solicitud_id,
          resultado: 'BLOQUEADA',
          numero_oc: null,
          retroactiva: decision.retroactiva,
          bloqueos: decision.bloqueos.map((b) => `${b.codigo}: ${b.razon}`),
          confirmaciones: decision.confirmaciones.map((c) => c.codigo),
          ts: new Date().toISOString(),
        });
        throw new ErrorDominio(
          'NO_APTA_PARA_OC',
          `La solicitud no es apta (${decision.bloqueos.map((b) => b.codigo).join(', ')}); no se crea la OC.`,
        );
      }

      // 4) Candado 2: confirmaciones pendientes exigen confirmado === true.
      const requiereConfirmacion = decision.confirmaciones.length > 0;
      const confirmado = validacion.data.confirmado === true;
      if (requiereConfirmacion && !confirmado) {
        await agregarFilaControl(r.outDir, {
          solicitud_id: paquete.solicitud.solicitud_id,
          resultado: 'PENDIENTE_CONFIRMACION',
          numero_oc: null,
          retroactiva: decision.retroactiva,
          bloqueos: [],
          confirmaciones: decision.confirmaciones.map((c) => c.codigo),
          ts: new Date().toISOString(),
        });
        throw new ErrorDominio(
          'CONFIRMACION_REQUERIDA',
          `Hay ${decision.confirmaciones.length} confirmacion(es) pendiente(s) (${decision.confirmaciones
            .map((c) => c.codigo)
            .join(', ')}); el agente no puede crear la OC sin el consentimiento del humano.`,
        );
      }

      // 5) Sellado de excepciones y creacion idempotente en el SAP simulado.
      const sellado: OrdenCompra = {
        ...payload,
        excepciones: payload.excepciones.map((e) => ({
          ...e,
          confirmado_por:
            requiereConfirmacion && confirmado ? `sesion:${ctx.sessionId}` : e.confirmado_por,
        })),
      };

      const previa = await r.sap.buscarOrdenPorReferencia(payload.referencia.solicitud_id);
      const resultado = await r.sap.crearOrden(sellado);
      const idempotente = previa !== null;
      await agregarFilaControl(r.outDir, {
        solicitud_id: payload.referencia.solicitud_id,
        resultado: idempotente ? 'OC_IDEMPOTENTE' : 'OC_CREADA',
        numero_oc: resultado.numero_oc,
        retroactiva: decision.retroactiva,
        bloqueos: [],
        confirmaciones: decision.confirmaciones.map((c) => c.codigo),
        ts: new Date().toISOString(),
      });

      return {
        numero_oc: resultado.numero_oc,
        fecha: resultado.fecha,
        idempotente,
        retroactiva: decision.retroactiva,
      };
    });
  },
};

/** Alias requerido por la convencion de nombres `oc_<export>`. */
export const oc_crear = crear;

// ---------------------------------------------------------------------------
// Despachador por nombre (para el ciclo del agente y las pruebas)
// ---------------------------------------------------------------------------

export const HERRAMIENTAS_OC = {
  oc_leer_paquete: leer_paquete,
  oc_validar: validar,
  oc_construir_payload: construir_payload,
  oc_generar_evidencia: generar_evidencia,
  oc_crear: crear,
} as const;

export type NombreHerramientaOc = keyof typeof HERRAMIENTAS_OC;

export function esHerramientaOc(nombre: string): nombre is NombreHerramientaOc {
  return Object.prototype.hasOwnProperty.call(HERRAMIENTAS_OC, nombre);
}



