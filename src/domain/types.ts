/**
 * Capa de dominio - Entidades y tipos puros.
 *
 * Reglas de la capa:
 *  - Sin importaciones de infraestructura (fs, http, openai, fastify).
 *  - Sin efectos secundarios: todo es serializable y testeable en memoria.
 *  - Los montos monetarios son enteros en COP (nunca floats).
 */

export const MONEDA = 'COP' as const;
export type Moneda = typeof MONEDA;

/** Estados posibles en el maestro de proveedores (SAP LFA1 / bloqueo de compras). */
export type EstadoProveedor = 'ACTIVO' | 'BLOQUEADO';

export interface Proveedor {
  readonly nit: string;
  readonly razon_social: string;
  readonly estado: EstadoProveedor;
  readonly motivo_bloqueo: string | null;
  readonly pais: string;
  readonly ciudad: string;
  readonly contacto_comercial: string;
  readonly condiciones_pago_permitidas: readonly string[];
  readonly evaluacion_desempeno: number;
}

export interface LiderCentroCosto {
  readonly documento: string;
  readonly nombre: string;
  readonly cargo: string;
  readonly email: string;
}

export interface CentroCosto {
  readonly codigo: string;
  readonly nombre: string;
  readonly centro_beneficio: string;
  readonly sociedad: string;
  readonly lider: LiderCentroCosto;
  readonly tope_aprobacion_cop: number;
}

export interface IndicadorIva {
  readonly codigo: string;
  readonly descripcion: string;
  readonly tarifa: number;
  readonly porcentaje: number;
  readonly cuenta_contable: string;
  readonly indicador_sap: string;
  readonly pais: string;
}

export interface CondicionPago {
  readonly codigo: string;
  readonly descripcion: string;
  readonly dias_credito: number;
  readonly dias_vencimiento: number;
  readonly anticipo_porcentaje: number;
}

/** Conjunto de maestros SAP necesarios para validar una solicitud. */
export interface MaestrosSap {
  readonly proveedores: readonly Proveedor[];
  readonly centros_costo: readonly CentroCosto[];
  readonly indicadores_iva: readonly IndicadorIva[];
  readonly condiciones_pago: readonly CondicionPago[];
}

export interface ItemSolicitud {
  readonly posicion: number;
  readonly material: string;
  readonly descripcion: string;
  readonly cantidad: number;
  readonly unidad: string;
  readonly valor_unitario_cop: number;
}

export interface Solicitante {
  readonly documento: string;
  readonly nombre: string;
  readonly cargo: string;
  readonly area: string;
}

export interface Solicitud {
  readonly solicitud_id: string;
  readonly fecha_solicitud: string;
  readonly solicitado_por: Solicitante;
  readonly centro_costo: string;
  readonly proveedor_nit: string;
  readonly moneda: Moneda;
  readonly indicador_iva: string;
  readonly condicion_pago: string;
  readonly items: readonly ItemSolicitud[];
  readonly justificacion: string;
  readonly requiere_entrega_antes_de: string;
}

export interface CorreoOrigen {
  readonly id_correo: string;
  readonly de: string;
  readonly para: readonly string[];
  readonly cc: readonly string[];
  readonly asunto: string;
  readonly fecha_envio: string;
  readonly cuerpo: string;
  readonly adjuntos: readonly string[];
}

export interface AprobadorDocumento {
  readonly documento: string;
  readonly nombre: string;
  readonly cargo: string;
}

export type MedioAprobacion = 'CORREO' | 'SAP_WORKFLOW';

export interface Aprobacion {
  readonly aprobada_por: AprobadorDocumento;
  readonly fecha_aprobacion: string;
  readonly monto_aprobado_cop: number;
  readonly medio: MedioAprobacion;
  readonly referencia: string;
  readonly centro_costo: string;
  readonly observaciones: string;
}

/** Resumen estructurado extraido del documento `cotizacion.txt`. */
export interface CotizacionResumen {
  readonly numero: string | null;
  readonly fecha_emision: string | null;
  readonly validez_dias: number | null;
  readonly subtotal_cop: number | null;
  readonly iva_cop: number | null;
  readonly total_cop: number | null;
  readonly crudo: string;
}

/** Resumen estructurado extraido de `factura.txt` (solo casos con factura previa). */
export interface FacturaResumen {
  readonly numero: string | null;
  readonly fecha_emision: string | null;
  readonly total_cop: number | null;
  readonly orden_compra_referencia: string | null;
  readonly crudo: string;
}

export type ArchivoExpediente =
  | 'correo.json'
  | 'solicitud.json'
  | 'cotizacion.txt'
  | 'aprobacion.json'
  | 'factura.txt';

/** Expediente: solicitud + evidencias documentales del proceso de compra. */
export interface Expediente {
  readonly solicitud_id: string;
  readonly solicitud: Solicitud;
  readonly correo: CorreoOrigen | null;
  readonly cotizacion_resumen: CotizacionResumen | null;
  readonly aprobacion: Aprobacion | null;
  readonly factura: FacturaResumen | null;
  readonly archivos_presentes: readonly ArchivoExpediente[];
  readonly archivos_faltantes: readonly ArchivoExpediente[];
}

/** Totales calculados con aritmetica entera en COP. */
export interface TotalesOrden {
  readonly subtotal_cop: number;
  readonly iva_cop: number;
  readonly total_cop: number;
  readonly indicador_iva: string;
  readonly tarifa_iva: number;
}

// ---------------------------------------------------------------------------
// Controles y veredictos
// ---------------------------------------------------------------------------

export type CodigoControl =
  | 'C01'
  | 'C02'
  | 'C03'
  | 'C04'
  | 'C05'
  | 'C06'
  | 'C07'
  | 'C08'
  | 'C09'
  | 'C10';

export type SeveridadControl =
  | 'BLOQUEANTE'
  | 'BLOQUEANTE_POLITICA'
  | 'ESCALAMIENTO';

export type EstadoControl = 'OK' | 'FALLA' | 'ADVERTENCIA' | 'NO_APLICA';

export interface ResultadoControl {
  readonly codigo: CodigoControl;
  readonly nombre: string;
  readonly severidad: SeveridadControl;
  readonly estado: EstadoControl;
  readonly detalle: string;
  readonly evidencia: Readonly<Record<string, string | number | boolean | null>>;
}

export type Veredicto =
  | 'LISTO_PARA_OC'
  | 'RECHAZADO'
  | 'ESCALADO'
  | 'BLOQUEO_DESVIO_PROCESO';

export type DestinoEscalamiento =
  | 'NIVEL_SUPERIOR_CENTRO_COSTO'
  | 'COMPLIANCE'
  | 'NO_REQUIERE';

export interface ItemPropuestaOrdenCompra {
  readonly posicion: number;
  readonly material: string;
  readonly descripcion: string;
  readonly cantidad: number;
  readonly unidad: string;
  readonly valor_unitario_cop: number;
  readonly valor_total_cop: number;
}

export interface PropuestaOrdenCompra {
  readonly solicitud_id: string;
  readonly proveedor_nit: string;
  readonly proveedor_razon_social: string;
  readonly centro_costo: string;
  readonly centro_costo_nombre: string;
  readonly sociedad: string;
  readonly moneda: Moneda;
  readonly indicador_iva: string;
  readonly tarifa_iva: number;
  readonly condicion_pago: string;
  readonly condicion_pago_descripcion: string;
  readonly subtotal_cop: number;
  readonly iva_cop: number;
  readonly total_cop: number;
  readonly fecha_documento: string;
  readonly items: readonly ItemPropuestaOrdenCompra[];
}

// ---------------------------------------------------------------------------
// Ordenes de compra (SAP simulado)
// ---------------------------------------------------------------------------

export type EstadoOrdenCompra = 'EMITIDA' | 'ANULADA' | 'BLOQUEADA_COMPLIANCE';

export interface ReferenciaSap {
  readonly doc_type: string;
  readonly purch_org: string;
  readonly purch_group: string;
  readonly company_code: string;
  readonly vendor: string;
  readonly cost_center: string;
  readonly pmt_terms: string;
  readonly tax_code: string;
  readonly message_id: string;
}

export interface OrdenCompra {
  readonly numero_oc: string;
  readonly solicitud_id: string;
  readonly estado: EstadoOrdenCompra;
  readonly proveedor_nit: string;
  readonly proveedor_razon_social: string;
  readonly centro_costo: string;
  readonly sociedad: string;
  readonly moneda: Moneda;
  readonly indicador_iva: string;
  readonly condicion_pago: string;
  readonly subtotal_cop: number;
  readonly iva_cop: number;
  readonly total_cop: number;
  readonly fecha_emision: string;
  readonly fecha_documento: string;
  readonly confirmado_por: string;
  readonly aprobacion_referencia: string;
  readonly clave_idempotencia: string;
  readonly origen: 'AGENTE_CONFIRMADO';
  readonly sap: ReferenciaSap;
  readonly items: readonly ItemPropuestaOrdenCompra[];
}

/** Registro de auditoria de decisiones humanas (aprobaciones / rechazos). */
export interface DecisionAuditoria {
  readonly solicitud_id: string;
  readonly decision: 'APROBAR' | 'RECHAZAR';
  readonly confirmado_por: string;
  readonly motivo: string;
  readonly fecha: string;
  readonly veredicto_al_momento: Veredicto;
  readonly numero_oc: string | null;
}

export type EstadoProceso =
  | 'PENDIENTE_VALIDACION'
  | 'LISTO_PARA_OC'
  | 'OC_EMITIDA'
  | 'RECHAZADA'
  | 'ESCALADA'
  | 'BLOQUEADA_COMPLIANCE';

/** Item de la bandeja de solicitudes (listado paginado por cursor). */
export interface ResumenSolicitudBandeja {
  readonly solicitud_id: string;
  readonly fecha_solicitud: string;
  readonly solicitante: string;
  readonly area: string;
  readonly centro_costo: string;
  readonly proveedor_nit: string;
  readonly total_estimado_cop: number;
  readonly moneda: Moneda;
  readonly asunto_correo: string;
  readonly tiene_factura_previa: boolean;
  readonly estado_proceso: EstadoProceso;
}

export interface PaginaSolicitudes {
  readonly items: readonly ResumenSolicitudBandeja[];
  readonly next_cursor: string | null;
  readonly total: number;
}

/** Resultado completo de la validacion determinista de controles. */
export interface DecisionValidacion {
  readonly solicitud_id: string;
  readonly veredicto: Veredicto;
  readonly elegible_para_oc: boolean;
  readonly resumen: string;
  readonly requiere_confirmacion_humana: boolean;
  readonly escalar_a: DestinoEscalamiento;
  readonly controles: readonly ResultadoControl[];
  readonly controles_fallidos: readonly CodigoControl[];
  readonly totales: TotalesOrden;
  readonly propuesta_oc: PropuestaOrdenCompra | null;
}
