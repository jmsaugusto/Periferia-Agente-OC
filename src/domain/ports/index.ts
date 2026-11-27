/**
 * Puertos de la capa de dominio (interfaces puras).
 *
 * La infraestructura implementa estos contratos; la aplicacion los consume.
 * Ningun puerto menciona fs, HTTP ni SDK de LLM (regla 01: hexagonal).
 */

import type {
  DecisionValidacion,
  DecisionAuditoria,
  Expediente,
  MaestrosSap,
  OrdenCompra,
  PaginaSolicitudes,
  Veredicto,
} from '../types.js';

/** Puerto de lectura de maestros SAP (proveedores, centros de costo, IVA, pagos). */
export interface MaestrosRepository {
  obtener(): Promise<MaestrosSap>;
}

/** Puerto de acceso a expedientes de solicitud. */
export interface ExpedientesRepository {
  /** Identificadores ordenados ascendentemente. */
  listarIds(): Promise<readonly string[]>;
  existe(solicitudId: string): Promise<boolean>;
  /** Devuelve `null` si el expediente no existe. */
  obtener(solicitudId: string): Promise<Expediente | null>;
  /** Calculo del total estimado en COP de una solicitud, sin abrir el expediente completo. */
  totalEstimadoCop(solicitudId: string): Promise<number>;
}

/** Datos minimos que el adaptador SAP necesita para crear una OC. */
export interface SolicitudCreacionOrdenCompra {
  readonly decision: DecisionValidacion;
  readonly expediente: Expediente;
  readonly confirmadoPor: string;
  readonly claveIdempotencia: string;
  readonly fechaEmision: string;
}

/** Resultado de la creacion de una OC en el sistema destino. */
export interface ResultadoCreacionOrdenCompra {
  readonly orden: OrdenCompra;
  readonly idempotente: boolean;
}

/** Puerto del sistema de registro de ordenes de compra (SAP S/4HANA en produccion). */
export interface OrdenesCompraRepository {
  /** `null` si no existe OC previa vigente para la clave de idempotencia. */
  buscarPorClaveIdempotencia(clave: string): Promise<OrdenCompra | null>;
  /** `null` si la solicitud no tiene OC vigente. */
  buscarPorSolicitud(solicitudId: string): Promise<OrdenCompra | null>;
  listar(): Promise<readonly OrdenCompra[]>;
  crear(
    datos: SolicitudCreacionOrdenCompra,
  ): Promise<ResultadoCreacionOrdenCompra>;
}

/** Puerto de auditoria de decisiones humanas (append-only). */
export interface AuditoriaRepository {
  registrar(decision: DecisionAuditoria): Promise<void>;
  listar(): Promise<readonly DecisionAuditoria[]>;
  ultimaPorSolicitud(solicitudId: string): Promise<DecisionAuditoria | null>;
}

/** Puerto de consulta de estado de proceso de una solicitud (para la bandeja). */
export interface EstadoProcesosPort {
  /** Permite hidratar la bandeja con el estado real (OC emitida, rechazada, etc.). */
  estadoSolicitud(solicitudId: string): Promise<Veredicto | null>;
}

export type { PaginaSolicitudes };
