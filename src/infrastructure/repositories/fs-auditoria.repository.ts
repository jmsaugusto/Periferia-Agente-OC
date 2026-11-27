/**
 * Repositorio de auditoria de decisiones humanas (append-only).
 *
 * Cada aprobacion o rechazo queda registrado con: quien decidio, cuando, el
 * veredicto vigente al momento y la OC resultante. Es la evidencia de control
 * interno que exige una auditoria de compras (segregacion de funciones).
 */

import { join } from 'node:path';
import { actualizarJsonAtomico, leerJson } from '../repositories/fs-json.js';
import type { DecisionAuditoria } from '../../domain/types.js';
import type { AuditoriaRepository } from '../../domain/ports/index.js';

interface ArchivoAuditoria {
  version: number;
  decisiones: DecisionAuditoria[];
}

const ARCHIVO_VACIO: ArchivoAuditoria = { version: 1, decisiones: [] };

export class FsAuditoriaRepository implements AuditoriaRepository {
  private readonly rutaArchivo: string;

  public constructor(dataDir: string) {
    this.rutaArchivo = join(dataDir, 'decisiones.json');
  }

  public async registrar(decision: DecisionAuditoria): Promise<void> {
    await actualizarJsonAtomico<ArchivoAuditoria>(this.rutaArchivo, ARCHIVO_VACIO, (actual) => ({
      version: actual.version,
      decisiones: [...actual.decisiones, decision],
    }));
  }

  public async listar(): Promise<readonly DecisionAuditoria[]> {
    const archivo = await leerJson<ArchivoAuditoria>(this.rutaArchivo, ARCHIVO_VACIO);
    return archivo.decisiones;
  }

  public async ultimaPorSolicitud(solicitudId: string): Promise<DecisionAuditoria | null> {
    const archivo = await leerJson<ArchivoAuditoria>(this.rutaArchivo, ARCHIVO_VACIO);
    const deLaSolicitud = archivo.decisiones.filter(
      (decision) => decision.solicitud_id === solicitudId,
    );
    return deLaSolicitud[deLaSolicitud.length - 1] ?? null;
  }
}
