/**
 * Adaptador de lectura de maestros desde `fixtures/reto-03/maestros/`.
 *
 * Los maestros son de solo lectura y cambian con poca frecuencia: se cachean en
 * memoria tras la primera carga validada con zod (rendimiento + defensa en
 * profundidad contra archivos manipulados).
 */

import { join } from 'node:path';
import {
  indicadorIvaMaestroSchema,
  condicionPagoMaestroSchema,
  centroCostoMaestroSchema,
  proveedorMaestroSchema,
} from '../../domain/schemas.js';
import type {
  CondicionPagoMaestro,
  CentroCostoMaestro,
  IndicadorIvaMaestro,
  Maestros,
  ProveedorMaestro,
} from '../../domain/types.js';
import type { MaestrosRepository } from '../../domain/ports/index.js';
import { logger } from '../logging/logger.js';
import { leerJson } from './fs-json.js';

interface CacheMaestros {
  valor: Maestros;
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

  public async obtener(): Promise<Maestros> {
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

    const errores: string[] = [];
    const proveedores: ProveedorMaestro[] = [];
    const centros: CentroCostoMaestro[] = [];
    const ivas: IndicadorIvaMaestro[] = [];
    const pagos: CondicionPagoMaestro[] = [];

    if (Array.isArray(proveedoresCrudo)) {
      for (const item of proveedoresCrudo) {
        const analisis = proveedorMaestroSchema.safeParse(item);
        if (analisis.success) proveedores.push(analisis.data);
        else errores.push(`proveedores.json: registro invalido (${analisis.error.issues[0]?.message ?? '?'})`);
      }
    } else {
      errores.push('proveedores.json: no es un arreglo JSON valido.');
    }

    if (Array.isArray(centrosCrudo)) {
      for (const item of centrosCrudo) {
        const analisis = centroCostoMaestroSchema.safeParse(item);
        if (analisis.success) centros.push(analisis.data);
        else errores.push(`centros-costo.json: registro invalido (${analisis.error.issues[0]?.message ?? '?'})`);
      }
    } else {
      errores.push('centros-costo.json: no es un arreglo JSON valido.');
    }

    if (Array.isArray(ivaCrudo)) {
      for (const item of ivaCrudo) {
        const analisis = indicadorIvaMaestroSchema.safeParse(item);
        if (analisis.success) ivas.push(analisis.data);
        else errores.push(`indicadores-iva.json: registro invalido (${analisis.error.issues[0]?.message ?? '?'})`);
      }
    } else {
      errores.push('indicadores-iva.json: no es un arreglo JSON valido.');
    }

    if (Array.isArray(pagosCrudo)) {
      for (const item of pagosCrudo) {
        const analisis = condicionPagoMaestroSchema.safeParse(item);
        if (analisis.success) pagos.push(analisis.data);
        else errores.push(`condiciones-pago.json: registro invalido (${analisis.error.issues[0]?.message ?? '?'})`);
      }
    } else {
      errores.push('condiciones-pago.json: no es un arreglo JSON valido.');
    }

    if (proveedores.length === 0 || centros.length === 0) {
      errores.push('Los maestros de proveedores o centros de costo estan vacios.');
    }

    if (errores.length > 0) {
      const detalle = errores.join(' | ');
      logger.error('Maestros invalidos', { detalle: detalle.slice(0, 500) });
      throw new Error(`Maestros invalidos: ${detalle}`);
    }

    const valor: Maestros = {
      proveedores,
      centros_costo: centros,
      indicadores_iva: ivas,
      condiciones_pago: pagos,
    };

    this.cache = { valor, cargadoEn: ahora };
    logger.debug('Maestros cargados', {
      proveedores: proveedores.length,
      centros_costo: centros.length,
      indicadores_iva: ivas.length,
      condiciones_pago: pagos.length,
    });
    return valor;
  }

  /** Solo pruebas: fuerza la relectura del disco. */
  public invalidarCache(): void {
    this.cache = null;
  }
}

