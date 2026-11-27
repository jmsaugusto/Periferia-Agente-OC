/**
 * Adaptador SAP SIMULADO de ordenes de compra.
 *
 * Equivalencias con SAP S/4HANA (detalle del adaptador real en SOLUCION.md):
 *   numero_oc    -> EBELN (10 digitos, rango 45000xxxxx)
 *   doc_type     -> BSART (NB = pedido estandar)
 *   purch_org    -> EKORG       purch_group -> EKGRP
 *   company_code -> BUKRS       vendor      -> LIFNR (derivado del NIT)
 *   cost_center  -> KOSTL       pmt_terms   -> ZTERM
 *   tax_code     -> MWSKZ (I1 = 19%, I2 = 5%, I0 = exento)
 *
 * Idempotencia: la clave se deriva de la identidad del documento (solicitud +
 * proveedor + total + fecha), no de un timestamp. Reintentar devuelve la misma
 * orden; nunca se crean duplicados.
 */

import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ErrorDominio } from '../../domain/errors.js';
import type { OrdenCompra, ReferenciaSap } from '../../domain/types.js';
import type {
  OrdenesCompraRepository,
  ResultadoCreacionOrdenCompra,
  SolicitudCreacionOrdenCompra,
} from '../../domain/ports/index.js';
import { logger } from '../logging/logger.js';
import { actualizarJsonAtomico, leerJson } from '../repositories/fs-json.js';

interface ArchivoOrdenes {
  version: number;
  ordenes: OrdenCompra[];
}

const ARCHIVO_VACIO: ArchivoOrdenes = { version: 1, ordenes: [] };
const PREFIJO_OC = '45000';

/** Mapea el indicador de IVA del maestro al codigo de impuesto SAP (MWSKZ). */
function codigoImpuestoSap(indicadorIva: string): string {
  switch (indicadorIva) {
    case 'IV19':
      return 'I1';
    case 'IV05':
      return 'I2';
    case 'IV00':
      return 'I0';
    default:
      return 'I1';
  }
}

/** Deriva un numero de proveedor SAP estable (LIFNR) desde el NIT. */
function numeroProveedorSap(nit: string): string {
  const digitos = nit.replace(/\D/g, '');
  return digitos.slice(0, 10).padStart(10, '0');
}

export interface DatosClaveIdempotencia {
  readonly solicitudId: string;
  readonly proveedorNit: string;
  readonly totalCop: number;
  readonly fechaDocumento: string;
}

export class SapSimuladoAdapter implements OrdenesCompraRepository {
  private readonly rutaArchivo: string;

  public constructor(dataDir: string) {
    this.rutaArchivo = join(dataDir, 'ordenes-compra.json');
  }

  /**
   * Clave de idempotencia determinista.
   * No incluye timestamp: el mismo documento produce siempre la misma clave, de
   * modo que un reintento del agente no duplica la orden en SAP.
   */
  public static calcularClaveIdempotencia(datos: DatosClaveIdempotencia): string {
    const base = [
      'OC-SAP-SIM',
      datos.solicitudId,
      datos.proveedorNit,
      String(datos.totalCop),
      datos.fechaDocumento,
    ].join('|');
    return createHash('sha256').update(base, 'utf8').digest('hex');
  }

  public async buscarPorClaveIdempotencia(clave: string): Promise<OrdenCompra | null> {
    const archivo = await this.leerArchivo();
    return archivo.ordenes.find((orden) => orden.clave_idempotencia === clave) ?? null;
  }

  public async buscarPorSolicitud(solicitudId: string): Promise<OrdenCompra | null> {
    const archivo = await this.leerArchivo();
    const vigentes = archivo.ordenes.filter(
      (orden) => orden.solicitud_id === solicitudId && orden.estado === 'EMITIDA',
    );
    return vigentes[0] ?? null;
  }

  public async listar(): Promise<readonly OrdenCompra[]> {
    const archivo = await this.leerArchivo();
    return [...archivo.ordenes].sort((a, b) => b.fecha_emision.localeCompare(a.fecha_emision));
  }

  private async leerArchivo(): Promise<ArchivoOrdenes> {
    const crudo = await leerJson<ArchivoOrdenes>(this.rutaArchivo, ARCHIVO_VACIO);
    if (crudo === null || !Array.isArray(crudo.ordenes)) return ARCHIVO_VACIO;
    return crudo;
  }

  /**
   * Crea la OC en el SAP simulado.
   *
   * Precondiciones verificadas aqui (no se confia en el llamador):
   *  - la decision debe ser elegible y traer propuesta,
   *  - no debe existir OC previa con la misma clave de idempotencia,
   *  - no debe existir OC vigente para la misma solicitud.
   * La escritura ocurre dentro de la seccion critica del archivo, donde se
   * re-verifica la clave para descartar carreras entre peticiones concurrentes.
   */
  public async crear(
    datos: SolicitudCreacionOrdenCompra,
  ): Promise<ResultadoCreacionOrdenCompra> {
    const { decision, expediente, confirmadoPor, claveIdempotencia, fechaEmision } = datos;
    const propuesta = decision.propuesta_oc;

    if (!decision.elegible_para_oc || propuesta === null) {
      throw new ErrorDominio(
        'ORDEN_COMPRA_DUPLICADA',
        `La solicitud ${decision.solicitud_id} no es elegible para orden de compra (veredicto ${decision.veredicto}).`,
        decision.resumen,
      );
    }

    const existente = await this.buscarPorClaveIdempotencia(claveIdempotencia);
    if (existente !== null) {
      logger.info('Emision idempotente: la OC ya existia', {
        numero_oc: existente.numero_oc,
        solicitud_id: existente.solicitud_id,
      });
      return { orden: existente, idempotente: true };
    }

    const anteriorPorSolicitud = await this.buscarPorSolicitud(decision.solicitud_id);
    if (anteriorPorSolicitud !== null) {
      throw new ErrorDominio(
        'ORDEN_COMPRA_DUPLICADA',
        `La solicitud ${decision.solicitud_id} ya tiene la OC vigente ${anteriorPorSolicitud.numero_oc}.`,
        'Se requiere anular la orden existente antes de emitir una nueva.',
      );
    }

    const aprobacionRef = expediente.aprobacion?.referencia ?? 'SIN_REFERENCIA';

    const resultado = await actualizarJsonAtomico<ArchivoOrdenes>(
      this.rutaArchivo,
      ARCHIVO_VACIO,
      (actual) => {
        if (actual.ordenes.some((orden) => orden.clave_idempotencia === claveIdempotencia)) {
          return actual;
        }

        const numeroOc = `${PREFIJO_OC}${(actual.ordenes.length + 1).toString().padStart(5, '0')}`;
        const sap: ReferenciaSap = {
          doc_type: 'NB',
          purch_org: 'PE01',
          purch_group: '001',
          company_code: propuesta.sociedad,
          vendor: numeroProveedorSap(propuesta.proveedor_nit),
          cost_center: propuesta.centro_costo,
          pmt_terms: propuesta.condicion_pago,
          tax_code: codigoImpuestoSap(propuesta.indicador_iva),
          message_id: randomUUID(),
        };

        const orden: OrdenCompra = {
          numero_oc: numeroOc,
          solicitud_id: propuesta.solicitud_id,
          estado: 'EMITIDA',
          proveedor_nit: propuesta.proveedor_nit,
          proveedor_razon_social: propuesta.proveedor_razon_social,
          centro_costo: propuesta.centro_costo,
          sociedad: propuesta.sociedad,
          moneda: propuesta.moneda,
          indicador_iva: propuesta.indicador_iva,
          condicion_pago: propuesta.condicion_pago,
          subtotal_cop: propuesta.subtotal_cop,
          iva_cop: propuesta.iva_cop,
          total_cop: propuesta.total_cop,
          fecha_emision: fechaEmision,
          fecha_documento: propuesta.fecha_documento,
          confirmado_por: confirmadoPor,
          aprobacion_referencia: aprobacionRef,
          clave_idempotencia: claveIdempotencia,
          origen: 'AGENTE_CONFIRMADO',
          sap,
          items: propuesta.items,
        };

        return { version: actual.version, ordenes: [...actual.ordenes, orden] };
      },
    );

    const creada = resultado.ordenes.find(
      (orden) => orden.clave_idempotencia === claveIdempotencia,
    );
    if (creada === undefined) {
      throw new ErrorDominio(
        'ERROR_SAP_ADAPTADOR',
        'SAP simulado no devolvio la orden de compra recien creada.',
      );
    }

    logger.info('Orden de compra emitida en SAP simulado', {
      numero_oc: creada.numero_oc,
      solicitud_id: creada.solicitud_id,
      total_cop: creada.total_cop,
    });

    return { orden: creada, idempotente: false };
  }
}

