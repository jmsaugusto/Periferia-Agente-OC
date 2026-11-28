/**
 * Interfaz del adaptador SAP (obligatoria, PRD 7.4).
 *
 * El mock (`mock.ts`) implementa este contrato sobre archivos `out/sap/`.
 * Un adaptador real (OData `API_PURCHASEORDER_PROCESS_SRV`, RFC `BAPI_PO_CREATE1`
 * o Integration Suite) implementaria exactamente la misma interfaz: cambiar de
 * sistema no toca el ciclo del agente ni las herramientas.
 */

import type { OrdenCompra } from '../domain/types.js';

export interface SapAdapter {
  consultarProveedor(nit: string): Promise<{ codigo_sap: string; activo: boolean } | null>;
  crearOrden(orden: OrdenCompra): Promise<{ numero_oc: string; fecha: string }>;
  buscarOrdenPorReferencia(solicitud_id: string): Promise<{ numero_oc: string } | null>;
}
