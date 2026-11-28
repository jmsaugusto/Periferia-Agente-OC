/**
 * Adaptador de paquetes de solicitud sobre `fixtures/reto-03/solicitudes/<caso>/`.
 *
 * Cada caso es un directorio con: `correo.json`, `solicitud.json`,
 * `cotizacion.txt`, `aprobacion.json` y (opcional) `factura.txt`.
 * Este adaptador reconstruye el `Paquete` normalizado de la seccion 7.2:
 *  - un adjunto ausente se reporta como `null` (nunca lanza por eso),
 *  - los documentos de texto se interpretan con los parsers de dominio,
 *  - solo un `solicitud.json` ausente/invalido o un caso inexistente es error.
 */

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { aprobacionJsonSchema, correoSchema, solicitudSchema } from '../../domain/schemas.js';
import { parsearCotizacion, parsearFactura } from '../../domain/documentos.js';
import { ErrorDominio } from '../../domain/errors.js';
import type { Paquete } from '../../domain/types.js';
import type { PaquetesRepository } from '../../domain/ports/index.js';
import { logger } from '../logging/logger.js';
import { leerJson, leerTexto } from './fs-json.js';

const PATRON_CASO = /^sol-\d{3}$/;

export class FsPaquetesRepository implements PaquetesRepository {
  private readonly directorioSolicitudes: string;
  private readonly cache = new Map<string, { valor: Paquete; cargadoEn: number }>();
  private readonly ttlMs = 15_000;

  public constructor(fixturesDir: string) {
    this.directorioSolicitudes = join(fixturesDir, 'solicitudes');
  }

  public async listarCasos(): Promise<readonly string[]> {
    try {
      const entradas = await readdir(this.directorioSolicitudes, { withFileTypes: true });
      return entradas
        .filter((entrada) => entrada.isDirectory() && PATRON_CASO.test(entrada.name))
        .map((entrada) => entrada.name)
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  public async existe(caso: string): Promise<boolean> {
    if (!PATRON_CASO.test(caso)) return false;
    try {
      const info = await stat(join(this.directorioSolicitudes, caso));
      return info.isDirectory();
    } catch {
      return false;
    }
  }

  public async leerPaquete(caso: string): Promise<Paquete> {
    if (!PATRON_CASO.test(caso)) {
      throw new ErrorDominio(
        'ENTRADA_INVALIDA',
        `El identificador de caso "${caso}" no tiene el formato esperado (sol-000).`,
      );
    }

    const ahora = Date.now();
    const enCache = this.cache.get(caso);
    if (enCache !== undefined && ahora - enCache.cargadoEn < this.ttlMs) {
      return enCache.valor;
    }

    if (!(await this.existe(caso))) {
      throw new ErrorDominio(
        'CASO_NO_ENCONTRADO',
        `No existe el caso ${caso} en fixtures/reto-03/solicitudes/.`,
      );
    }

    const base = join(this.directorioSolicitudes, caso);
    const [correoCrudo, solicitudCruda, cotizacionCruda, aprobacionCruda, facturaCruda] =
      await Promise.all([
        leerJson<unknown>(join(base, 'correo.json'), null),
        leerJson<unknown>(join(base, 'solicitud.json'), null),
        leerTexto(join(base, 'cotizacion.txt')),
        leerJson<unknown>(join(base, 'aprobacion.json'), null),
        leerTexto(join(base, 'factura.txt')),
      ]);

    if (solicitudCruda === null) {
      throw new ErrorDominio(
        'DOCUMENTO_FALTANTE',
        `El caso ${caso} no tiene solicitud.json (documento obligatorio del paquete).`,
      );
    }

    const analisisSolicitud = solicitudSchema.safeParse(solicitudCruda);
    if (!analisisSolicitud.success) {
      const detalle = analisisSolicitud.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join(' | ');
      logger.warn('solicitud.json invalido', { caso, detalle: detalle.slice(0, 300) });
      throw new ErrorDominio(
        'DOCUMENTO_INVALIDO',
        `El archivo solicitud.json de ${caso} no cumple el esquema esperado.`,
        detalle.slice(0, 500),
      );
    }

    // --- Correo (obligatorio; si falta o es invalido se informa en el paquete) ---
    let correo: Paquete['correo'] | null = null;
    if (correoCrudo !== null) {
      const analisis = correoSchema.safeParse(correoCrudo);
      if (analisis.success) {
        correo = {
          id: analisis.data.id,
          de: analisis.data.de,
          asunto: analisis.data.asunto,
          fecha: analisis.data.fecha,
        };
      } else {
        logger.warn('correo.json invalido', { caso });
      }
    }
    if (correo === null) {
      throw new ErrorDominio(
        'DOCUMENTO_FALTANTE',
        `El caso ${caso} no tiene un correo.json legible (obligatorio).`,
      );
    }

    // --- Cotizacion (opcional -> null) ---
    const cotizacion = cotizacionCruda === null ? null : parsearCotizacion(cotizacionCruda);

    // --- Aprobacion (obligatoria segun proceso; ausente -> null y RC2 bloquea) ---
    let aprobacion: Paquete['aprobacion'] = null;
    if (aprobacionCruda !== null) {
      const analisis = aprobacionJsonSchema.safeParse(aprobacionCruda);
      if (analisis.success) {
        aprobacion = {
          de: analisis.data.de,
          para: analisis.data.para,
          fecha: analisis.data.fecha,
          asunto: analisis.data.asunto,
          aprobado: /aprob/i.test(analisis.data.cuerpo),
          texto: analisis.data.cuerpo,
        };
      } else {
        logger.warn('aprobacion.json invalido', { caso });
      }
    }

    // --- Factura (opcional -> null) ---
    const factura = facturaCruda === null ? null : parsearFactura(facturaCruda);

    const paquete: Paquete = {
      correo,
      solicitud: analisisSolicitud.data,
      cotizacion,
      aprobacion,
      factura,
    };

    this.cache.set(caso, { valor: paquete, cargadoEn: ahora });
    return paquete;
  }

  /** Solo pruebas: fuerza la relectura del disco. */
  public invalidarCache(): void {
    this.cache.clear();
  }
}
