/**
 * Adaptador de expedientes sobre el sistema de archivos.
 *
 * Cada solicitud es un directorio `sol-00X/` con documentos heterogeneos. Este
 * adaptador:
 *  - lista los directorios validos como identificadores de solicitud,
 *  - reconstruye el expediente validando cada documento con zod,
 *  - parsea los documentos de texto libre con el parser de dominio,
 *  - reporta que archivos faltan para que el control C01 los evalua.
 */

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { correoSchema, aprobacionSchema, solicitudSchema } from '../../domain/schemas.js';
import { parsearCotizacion, parsearFactura } from '../../domain/documentos.js';
import { ErrorDominio } from '../../domain/errors.js';
import { calcularSubtotal } from '../../domain/money.js';
import type {
  ArchivoExpediente,
  CorreoOrigen,
  Aprobacion,
  Expediente,
  Solicitud,
} from '../../domain/types.js';
import type { ExpedientesRepository } from '../../domain/ports/index.js';
import { logger } from '../logging/logger.js';
import { leerJson, leerTexto } from './fs-json.js';

const ARCHIVOS_OBLIGATORIOS: readonly ArchivoExpediente[] = [
  'correo.json',
  'solicitud.json',
  'cotizacion.txt',
  'aprobacion.json',
];

const PATRON_SOLICITUD = /^sol-\d{3}$/;

interface CacheExpediente {
  valor: Expediente;
  cargadoEn: number;
}

export class FsExpedientesRepository implements ExpedientesRepository {
  private readonly directorioSolicitudes: string;
  private readonly cache = new Map<string, CacheExpediente>();
  private readonly ttlMs = 15_000;

  public constructor(fixturesDir: string) {
    this.directorioSolicitudes = join(fixturesDir, 'solicitudes');
  }

  public async listarIds(): Promise<readonly string[]> {
    try {
      const entradas = await readdir(this.directorioSolicitudes, { withFileTypes: true });
      return entradas
        .filter((entrada) => entrada.isDirectory() && PATRON_SOLICITUD.test(entrada.name))
        .map((entrada) => entrada.name)
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  public async existe(solicitudId: string): Promise<boolean> {
    if (!PATRON_SOLICITUD.test(solicitudId)) return false;
    try {
      const info = await stat(join(this.directorioSolicitudes, solicitudId));
      return info.isDirectory();
    } catch {
      return false;
    }
  }


  public async obtener(solicitudId: string): Promise<Expediente | null> {
    if (!PATRON_SOLICITUD.test(solicitudId)) {
      throw new ErrorDominio('ENTRADA_INVALIDA', 'Identificador de solicitud invalido.');
    }

    const ahora = Date.now();
    const enCache = this.cache.get(solicitudId);
    if (enCache !== undefined && ahora - enCache.cargadoEn < this.ttlMs) {
      return enCache.valor;
    }

    const base = join(this.directorioSolicitudes, solicitudId);
    if (!(await this.existe(solicitudId))) return null;

    const [correoCrudo, solicitudCruda, cotizacionCruda, aprobacionCruda, facturaCruda] =
      await Promise.all([
        leerJson<unknown>(join(base, 'correo.json'), null),
        leerJson<unknown>(join(base, 'solicitud.json'), null),
        leerTexto(join(base, 'cotizacion.txt')),
        leerJson<unknown>(join(base, 'aprobacion.json'), null),
        leerTexto(join(base, 'factura.txt')),
      ]);

    const presentes: ArchivoExpediente[] = [];
    if (correoCrudo !== null) presentes.push('correo.json');
    if (solicitudCruda !== null) presentes.push('solicitud.json');
    if (cotizacionCruda !== null) presentes.push('cotizacion.txt');
    if (aprobacionCruda !== null) presentes.push('aprobacion.json');
    if (facturaCruda !== null) presentes.push('factura.txt');

    const solicitud = this.validarSolicitud(solicitudId, solicitudCruda);
    const correo = this.validarCorreo(solicitudId, correoCrudo);
    const aprobacion = this.validarAprobacion(solicitudId, aprobacionCruda);

    const faltantes = ARCHIVOS_OBLIGATORIOS.filter((archivo) => !presentes.includes(archivo));

    const expediente: Expediente = {
      solicitud_id: solicitudId,
      solicitud,
      correo,
      cotizacion_resumen: cotizacionCruda === null ? null : parsearCotizacion(cotizacionCruda),
      aprobacion,
      factura: facturaCruda === null ? null : parsearFactura(facturaCruda),
      archivos_presentes: presentes,
      archivos_faltantes: faltantes,
    };

    this.cache.set(solicitudId, { valor: expediente, cargadoEn: ahora });
    return expediente;
  }

  /**
   * Total estimado para la bandeja: usa el total de la cotizacion cuando esta
   * disponible (fuente conciliada) y si no, el subtotal de la solicitud.
   * No requiere los maestros para no penalizar el listado paginado.
   */
  public async totalEstimadoCop(solicitudId: string): Promise<number> {
    const expediente = await this.obtener(solicitudId);
    if (expediente === null) return 0;
    const totalCotizado = expediente.cotizacion_resumen?.total_cop;
    if (totalCotizado !== null && totalCotizado !== undefined) return totalCotizado;
    return calcularSubtotal(expediente.solicitud.items);
  }

  private validarSolicitud(solicitudId: string, crudo: unknown): Solicitud {
    if (crudo === null) {
      throw new ErrorDominio(
        'EXPEDIENTE_INCOMPLETO',
        `La solicitud ${solicitudId} no tiene archivo solicitud.json.`,
      );
    }
    const analisis = solicitudSchema.safeParse(crudo);
    if (!analisis.success) {
      logger.warn('solicitud.json invalido', {
        solicitud_id: solicitudId,
        problemas: analisis.error.issues.map((issue) => issue.path.join('.')).join(','),
      });
      throw new ErrorDominio(
        'EXPEDIENTE_INVALIDO',
        `El archivo solicitud.json de ${solicitudId} no cumple el esquema esperado.`,
        analisis.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join(' | '),
      );
    }
    if (analisis.data.solicitud_id !== solicitudId) {
      throw new ErrorDominio(
        'EXPEDIENTE_INVALIDO',
        `El identificador del expediente (${solicitudId}) no coincide con solicitud.json (${analisis.data.solicitud_id}).`,
      );
    }
    return analisis.data;
  }

  private validarCorreo(solicitudId: string, crudo: unknown): CorreoOrigen | null {
    if (crudo === null) return null;
    const analisis = correoSchema.safeParse(crudo);
    if (!analisis.success) {
      logger.warn('correo.json invalido', { solicitud_id: solicitudId });
      return null;
    }
    return analisis.data;
  }

  private validarAprobacion(solicitudId: string, crudo: unknown): Aprobacion | null {
    if (crudo === null) return null;
    const analisis = aprobacionSchema.safeParse(crudo);
    if (!analisis.success) {
      logger.warn('aprobacion.json invalido', { solicitud_id: solicitudId });
      return null;
    }
    return analisis.data;
  }

  /** Solo pruebas: fuerza la relectura del disco. */
  public invalidarCache(): void {
    this.cache.clear();
  }
}
