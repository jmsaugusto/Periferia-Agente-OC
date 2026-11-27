/**
 * Caso de uso: validar una solicitud contra los maestros y los controles.
 *
 * Orquesta I/O (puertos) y delega TODA la logica de decision al dominio puro
 * (`validarSolicitudControles`). Es el unico punto donde se combinan maestros,
 * expediente y ordenes previas.
 */

import { validarSolicitudControles } from '../../domain/controles.js';
import { ErrorDominio } from '../../domain/errors.js';
import type {
  ExpedientesRepository,
  MaestrosRepository,
  OrdenesCompraRepository,
} from '../../domain/ports/index.js';
import type { DecisionValidacion } from '../../domain/types.js';

export interface ResultadoValidacion {
  readonly decision: DecisionValidacion;
  readonly orden_vigente_numero: string | null;
}

export class ValidarSolicitud {
  public constructor(
    private readonly expedientes: ExpedientesRepository,
    private readonly maestros: MaestrosRepository,
    private readonly ordenes: OrdenesCompraRepository,
  ) {}

  public async ejecutar(solicitudId: string): Promise<ResultadoValidacion> {
    const expediente = await this.expedientes.obtener(solicitudId);
    if (expediente === null) {
      throw new ErrorDominio(
        'SOLICITUD_NO_ENCONTRADA',
        `No existe la solicitud ${solicitudId} en la bandeja de compras.`,
      );
    }

    const [maestros, ordenVigente] = await Promise.all([
      this.maestros.obtener(),
      this.ordenes.buscarPorSolicitud(solicitudId),
    ]);

    const decision = validarSolicitudControles({ expediente, maestros, ordenVigente });

    return {
      decision,
      orden_vigente_numero: ordenVigente?.numero_oc ?? null,
    };
  }
}
