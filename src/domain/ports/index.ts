/**
 * Puertos de la capa de dominio (interfaces puras).
 *
 * La infraestructura implementa estos contratos; la aplicacion los consume.
 * Ningun puerto menciona fs, HTTP ni SDK de LLM (regla 01: hexagonal).
 */

import type { Maestros, OrdenCompra, Paquete } from '../types.js';

/** Puerto de lectura de maestros (proveedores, centros de costo, IVA, pagos). */
export interface MaestrosRepository {
  obtener(): Promise<Maestros>;
}

/** Puerto de lectura de paquetes de solicitud (fixtures/reto-03/solicitudes). */
export interface PaquetesRepository {
  /** Identificadores de caso ordenados ascendentemente (sol-001, sol-002...). */
  listarCasos(): Promise<readonly string[]>;
  /** `true` si existe el directorio del caso. */
  existe(caso: string): Promise<boolean>;
  /**
   * Lee y normaliza el paquete completo del caso (7.2).
   * `null` en cada adjunto ausente; lanza `ErrorDominio` solo si el caso o el
   * `solicitud.json` base no existen o son invalidos.
   */
  leerPaquete(caso: string): Promise<Paquete>;
}

/** Puerto del sistema de registro de ordenes de compra (SAP en produccion). */
export interface SapOrdenesPort {
  listar(): Promise<readonly OrdenCompra[]>;
  buscarPorSolicitud(solicitudId: string): Promise<OrdenCompra | null>;
  crear(orden: OrdenCompra): Promise<{ numero_oc: string; fecha: string }>;
}

