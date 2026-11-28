/**
 * Adaptador SAP SIMULADO sobre archivos `out/sap/` (PRD 7.4 y HU-5).
 *
 *  - `out/sap/ordenes.jsonl`: una linea JSON por orden (append-only).
 *  - Numeros secuenciales desde `4500000001` (EBELN del rango de compras).
 *  - Idempotencia por `solicitud_id`: crear dos veces el mismo caso devuelve el
 *    numero existente (no se crea una segunda OC).
 *  - Escritura atomica con cola por archivo (mismo mecanismo que fs-json).
 */

import { join } from 'node:path';
import type { OrdenCompra } from '../domain/types.js';
import type { SapAdapter } from './adapter.js';
import { logger } from '../infrastructure/logging/logger.js';
import { enColaEscritura, asegurarDirectorio } from '../infrastructure/repositories/fs-json.js';
import { readFile, rename, writeFile } from 'node:fs/promises';

const PRIMER_NUMERO = 4500000001;
const PREFIJO_OC = '450';

/** Registro persistido: la orden mas el numero asignado. */
export interface RegistroOrden {
  readonly numero_oc: string;
  readonly fecha: string;
  readonly orden: OrdenCompra;
}

function rutaOrdenes(outDir: string): string {
  return join(outDir, 'sap', 'ordenes.jsonl');
}

async function leerRegistros(ruta: string): Promise<RegistroOrden[]> {
  let contenido: string;
  try {
    contenido = await readFile(ruta, 'utf8');
  } catch {
    return [];
  }
  const registros: RegistroOrden[] = [];
  for (const linea of contenido.split('\n')) {
    const recortada = linea.trim();
    if (recortada.length === 0) continue;
    try {
      registros.push(JSON.parse(recortada) as RegistroOrden);
    } catch {
      logger.warn('Linea corrupta en ordenes.jsonl; se ignora', {
        detalle: recortada.slice(0, 120),
      });
    }
  }
  return registros;
}

export class SapMockAdapter implements SapAdapter {
  private readonly rutaArchivo: string;
  private readonly maestrosProveedores: () => Promise<readonly { nit: string; codigo_sap: string; activo: boolean }[]>;

  public constructor(
    outDir: string,
    proveedoresLoader?: () => Promise<readonly { nit: string; codigo_sap: string; activo: boolean }[]>,
  ) {
    this.rutaArchivo = rutaOrdenes(outDir);
    this.maestrosProveedores =
      proveedoresLoader ??
      (async () => [] as { nit: string; codigo_sap: string; activo: boolean }[]);
  }

  /** Ruta del archivo JSONL (visible para la UI/demo/auditoria). */
  public get archivo(): string {
    return this.rutaArchivo;
  }

  public async consultarProveedor(nit: string): Promise<{ codigo_sap: string; activo: boolean } | null> {
    const nitNormalizado = nit.replace(/[\s.]/g, '').trim();
    const proveedores = await this.maestrosProveedores();
    const hallado = proveedores.find((p) => p.nit.replace(/[\s.]/g, '') === nitNormalizado);
    return hallado === undefined ? null : { codigo_sap: hallado.codigo_sap, activo: hallado.activo };
  }

  public async buscarOrdenPorReferencia(solicitud_id: string): Promise<{ numero_oc: string } | null> {
    const registros = await leerRegistros(this.rutaArchivo);
    const hallado = registros.find((r) => r.orden.referencia.solicitud_id === solicitud_id);
    return hallado === undefined ? null : { numero_oc: hallado.numero_oc };
  }

  public async listar(): Promise<readonly RegistroOrden[]> {
    return leerRegistros(this.rutaArchivo);
  }

  /**
   * Crea la OC con numero secuencial desde 4500000001.
   * Idempotente: si ya existe una orden para `orden.referencia.solicitud_id`,
   * devuelve su numero existente sin duplicar la fila.
   */
  public async crearOrden(orden: OrdenCompra): Promise<{ numero_oc: string; fecha: string }> {
    return enColaEscritura(this.rutaArchivo, async () => {
      const existentes = await leerRegistros(this.rutaArchivo);

      // Idempotencia por solicitud_id (HU-5).
      const previa = existentes.find((r) => r.orden.referencia.solicitud_id === orden.referencia.solicitud_id);
      if (previa !== undefined) {
        logger.info('Emision idempotente: la OC ya existia', {
          numero_oc: previa.numero_oc,
          solicitud_id: orden.referencia.solicitud_id,
        });
        return { numero_oc: previa.numero_oc, fecha: previa.fecha };
      }

      const siguiente = PRIMER_NUMERO + existentes.length;
      const numeroOc = siguiente.toString();
      const fecha = new Date().toISOString();

      const registro: RegistroOrden = { numero_oc: numeroOc, fecha, orden: orden };
      await asegurarDirectorio(this.rutaArchivo);
      const temporal = `${this.rutaArchivo}.tmp`;
      const contenido = `${existentes.map((r) => JSON.stringify(r)).join('\n')}${
        existentes.length > 0 ? '\n' : ''
      }${JSON.stringify(registro)}\n`;
      await writeFile(temporal, contenido, 'utf8');
      await rename(temporal, this.rutaArchivo);

      logger.info('Orden de compra creada en SAP simulado', {
        numero_oc: numeroOc,
        solicitud_id: orden.referencia.solicitud_id,
        proveedor: orden.proveedor.codigo_sap,
      });
      return { numero_oc: numeroOc, fecha };
    });
  }
}

export { PREFIJO_OC };
