/**
 * Adaptador de lectura de maestros SAP desde los fixtures JSON.
 *
 * Los maestros son de solo lectura y cambian con poca frecuencia: se cachean en
 * memoria tras la primera carga validada (rendimiento) y se revalidan con zod
 * para garantizar que un archivo manipulado no propague datos invalidos.
 */

import { join } from 'node:path';
import {
  maestrosCentrosCostoSchema,
  maestrosCondicionesPagoSchema,
  maestrosIndicadoresIvaSchema,
  maestrosProveedoresSchema,
} from '../../domain/schemas.js';
import type { MaestrosSap } from '../../domain/types.js';
import type { MaestrosRepository } from '../../domain/ports/index.js';
import { logger } from '../logging/logger.js';
import { leerJson } from './fs-json.js';

interface CacheMaestros {
  valor: MaestrosSap;
  cargadoEn: number;
}

export class FsMaestrosRepository implements MaestrosRepository {
  private readonly directorioMaestros: string;
  private cache: CacheMaestros | null = null;
  private readonly ttlMs: number;

  public constructor(fixturesDir: string, ttlMs = 60_000) {
    this.directorioMaestros = join(fixturesDir, 'maestros');
    this.ttlMs = ttlMs;
  }

  public async obtener(): Promise<MaestrosSap> {
    const ahora = Date.now();
    if (this.cache !== null && ahora - this.cache.cargadoEn < this.ttlMs) {
      return this.cache.valor;
    }

    const [proveedoresCrudo, centrosCrudo, ivaCrudo, pagosCrudo] = await Promise.all([
      leerJson<unknown>(join(this.directorioMaestros, 'proveedores.json'), null),
      leerJson<unknown>(join(this.directorioMaestros, 'centros-costo.json'), null),
      leerJson<unknown>(join(this.directorioMaestros, 'indicadores-iva.json'), null),
      leerJson<unknown>(join(this.directorioMaestros, 'condiciones-pago.json'), null),
    ]);

    const proveedores = maestrosProveedoresSchema.safeParse(proveedoresCrudo);
    const centros = maestrosCentrosCostoSchema.safeParse(centrosCrudo);
    const iva = maestrosIndicadoresIvaSchema.safeParse(ivaCrudo);
    const pagos = maestrosCondicionesPagoSchema.safeParse(pagosCrudo);

    const errores: string[] = [];
    if (!proveedores.success) errores.push(`proveedores.json -> ${proveedores.error.message}`);
    if (!centros.success) errores.push(`centros-costo.json -> ${centros.error.message}`);
    if (!iva.success) errores.push(`indicadores-iva.json -> ${iva.error.message}`);
    if (!pagos.success) errores.push(`condiciones-pago.json -> ${pagos.error.message}`);

    if (
      !proveedores.success ||
      !centros.success ||
      !iva.success ||
      !pagos.success
    ) {
      const detalle = errores.join(' | ');
      logger.error('Maestros SAP invalidos', { detalle });
      throw new Error(`Maestros SAP invalidos: ${detalle}`);
    }

    const valor: MaestrosSap = {
      proveedores: proveedores.data.proveedores,
      centros_costo: centros.data.centros_costo,
      indicadores_iva: iva.data.indicadores_iva,
      condiciones_pago: pagos.data.condiciones_pago,
    };

    this.cache = { valor, cargadoEn: ahora };
    logger.debug('Maestros SAP cargados', {
      proveedores: valor.proveedores.length,
      centros_costo: valor.centros_costo.length,
      indicadores_iva: valor.indicadores_iva.length,
      condiciones_pago: valor.condiciones_pago.length,
    });
    return valor;
  }

  /** Solo pruebas: fuerza la relectura del disco. */
  public invalidarCache(): void {
    this.cache = null;
  }
}
