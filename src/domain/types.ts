/**
 * Capa de dominio - Entidades y tipos puros del PRD (secciones 7.1 a 7.4).
 *
 * Reglas de la capa:
 *  - Sin importaciones de infraestructura (fs, http, openai, fastify).
 *  - Sin efectos secundarios: todo es serializable y testeable en memoria.
 *  - Los montos monetarios son enteros (nunca floats con decimales de COP).
 */

// ---------------------------------------------------------------------------
// 7.1 Fixtures (documentos del expediente)
// ---------------------------------------------------------------------------

export type Moneda = 'COP' | 'USD';

/** `solicitud.json`: Excel de solicitud normalizado (7.1). */
export interface Solicitud {
  readonly solicitud_id: string;
  readonly solicitante: string;
  readonly proveedor_nombre: string;
  readonly proveedor_nit?: string | undefined;
  readonly descripcion: string;
  readonly centro_costo: string;
  readonly subarea: string;
  readonly cantidad: number;
  readonly valor_unitario: number;
  readonly valor_total: number;
  readonly moneda: Moneda;
  readonly indicador_iva?: string | undefined;
  readonly condiciones_pago?: string | undefined;
  readonly fecha_solicitud: string;
}

/** Campos minimos del correo de origen que interesan al proceso. */
export interface CorreoInfo {
  readonly id: string;
  readonly de: string;
  readonly asunto: string;
  readonly fecha: string;
}

/** `cotizacion.txt` normalizado (7.2). */
export interface Cotizacion {
  readonly proveedor: string;
  readonly nit: string | null;
  readonly total: number;
  readonly moneda: string;
  readonly validez_hasta: string | null;
  readonly texto: string;
}

/** `aprobacion.json` normalizado (7.2): el cuerpo contiene o no "Aprobado". */
export interface AprobacionInfo {
  readonly de: string;
  readonly para: string;
  readonly fecha: string;
  readonly asunto: string;
  readonly aprobado: boolean;
  readonly texto: string;
}

/** `factura.txt` normalizado (solo casos retroactivos). */
export interface FacturaInfo {
  readonly numero: string;
  readonly fecha: string;
  readonly total: number;
}

/** Paquete normalizado exacto de la seccion 7.2. */
export interface Paquete {
  readonly correo: CorreoInfo;
  readonly solicitud: Solicitud;
  readonly cotizacion: Cotizacion | null;
  readonly aprobacion: AprobacionInfo | null;
  readonly factura: FacturaInfo | null;
}

// ---------------------------------------------------------------------------
// Maestros (fixtures/reto-03/maestros)
// ---------------------------------------------------------------------------

export interface ProveedorMaestro {
  readonly codigo_sap: string;
  readonly nit: string;
  readonly nombre: string;
  readonly condiciones_pago_default: string;
  readonly indicador_iva_default: string;
  readonly activo: boolean;
}

export interface AprobadorMaestro {
  readonly email: string;
  readonly nombre: string;
  readonly tope: number;
}

export interface CentroCostoMaestro {
  readonly centro_costo: string;
  readonly nombre: string;
  readonly subareas: readonly string[];
  readonly aprobadores: readonly AprobadorMaestro[];
}

export interface IndicadorIvaMaestro {
  readonly codigo: string;
  readonly descripcion: string;
  readonly tasa: number;
}

export interface CondicionPagoMaestro {
  readonly codigo: string;
  readonly descripcion: string;
  readonly dias: number;
}

export interface Maestros {
  readonly proveedores: readonly ProveedorMaestro[];
  readonly centros_costo: readonly CentroCostoMaestro[];
  readonly indicadores_iva: readonly IndicadorIvaMaestro[];
  readonly condiciones_pago: readonly CondicionPagoMaestro[];
}

// ---------------------------------------------------------------------------
// 7.3 Resultado de la validacion (RC1 - RC10)
// ---------------------------------------------------------------------------

export type CodigoRegla = 'RC1' | 'RC2' | 'RC3' | 'RC4' | 'RC5' | 'RC6' | 'RC7' | 'RC8' | 'RC9' | 'RC10';

export type EstadoRegla = 'OK' | 'BLOQUEO' | 'CONFIRMACION' | 'DERIVADO';

export interface ReglaResultado {
  readonly codigo: CodigoRegla;
  readonly nombre: string;
  readonly estado: EstadoRegla;
  readonly detalle: string;
  readonly evidencia: Readonly<Record<string, string | number | boolean | null>>;
}

export interface Bloqueo {
  readonly codigo: CodigoRegla;
  readonly razon: string;
  readonly accion_sugerida: string;
}

export interface Confirmacion {
  readonly codigo: CodigoRegla;
  readonly pregunta: string;
  readonly detalle: string;
}

/** Valores que el agente completo desde maestros y debe informar. */
export interface Derivados {
  readonly indicador_iva: string | null;
  readonly condiciones_pago: string | null;
  readonly detalle: readonly string[];
}

export interface ResultadoValidacion {
  readonly solicitud_id: string;
  readonly apta: boolean;
  readonly bloqueos: readonly Bloqueo[];
  readonly confirmaciones: readonly Confirmacion[];
  readonly derivados: Derivados;
  readonly retroactiva: boolean;
  /** Detalle regla por regla (extra para UI y trazabilidad; no altera el contrato minimo). */
  readonly reglas: readonly ReglaResultado[];
}

// ---------------------------------------------------------------------------
// 7.4 Payload de la OC
// ---------------------------------------------------------------------------

export interface ReferenciaOC {
  readonly solicitud_id: string;
  readonly correo_id: string;
  readonly cotizacion_ref: string | null;
}

export type UnidadPosicion = 'UN' | 'H' | 'MES';

export interface PosicionOC {
  readonly numero: number;
  readonly descripcion: string;
  readonly cantidad: number;
  readonly unidad: UnidadPosicion;
  readonly precio_unitario: number;
  readonly centro_costo: string;
  readonly subarea: string;
  readonly indicador_iva: string;
}

export interface Excepcion {
  readonly codigo: string;
  readonly detalle: string;
  readonly confirmado_por: string | null;
}

export interface OrdenCompra {
  readonly referencia: ReferenciaOC;
  readonly sociedad: '1000';
  readonly organizacion_compras: '1000';
  readonly proveedor: { readonly codigo_sap: string; readonly nit: string; readonly nombre: string };
  readonly moneda: Moneda;
  readonly condiciones_pago: string;
  readonly aprobador: {
    readonly email: string;
    readonly fecha_aprobacion: string;
    readonly evidencia_sha256: string;
  };
  readonly posiciones: readonly PosicionOC[];
  readonly excepciones: readonly Excepcion[];
}

/** Trazabilidad campo -> fuente (se guarda en out/<caso>/trazabilidad.json). */
export interface FuenteCampo {
  readonly valor: unknown;
  readonly fuente: string;
}

export interface TrazabilidadPayload {
  readonly caso: string;
  readonly generado_en: string;
  readonly solicitud_id: string;
  readonly campos: Readonly<Record<string, FuenteCampo>>;
  readonly payload: OrdenCompra;
}

