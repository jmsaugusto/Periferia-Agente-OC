/**
 * Caso de uso: registrar la decision humana de RECHAZAR una solicitud.
 *
 * Se separa de `EmitirOrdenCompra` porque rechazar es una accion con efectos
 * distintos (no toca SAP, solo auditoria) y su confirmacion es igual de exigible.
 */

import { ErrorDominio } from '../../domain/errors.js';
import type { AuditoriaRepository } from '../../domain/ports/index.js';
import type { DecisionAuditoria, Veredicto } from '../../domain/types.js';
import { logger } from '../../infrastructure/logging/logger.js';
import { ValidarSolicitud } from './validar-solicitud.js';

export interface EntradaRegistrarRechazo {
  readonly solicitudId: string;
  readonly confirmadoPorHumano: boolean;
  readonly confirmadoPor: string;
  readonly motivo: string;
}

export class RegistrarRechazo {
  public constructor(
    private readonly validar: ValidarSolicitud,
    private readonly auditoria: AuditoriaRepository,
  ) {}

  public async ejecutar(entrada: EntradaRegistrarRechazo): Promise<DecisionAuditoria> {
    if (entrada.confirmadoPorHumano !== true) {
      throw new ErrorDominio(
        'CONFIRMACION_HUMANA_REQUERIDA',
        'El rechazo de una solicitud exige confirmacion explicita de un humano.',
      );
    }

    const motivo = entrada.motivo.trim();
    if (motivo.length < 3) {
      throw new ErrorDominio('ENTRADA_INVALIDA', 'Debe indicarse el motivo del rechazo.');
    }

    let veredicto: Veredicto = 'LISTO_PARA_OC';
    try {
      const { decision } = await this.validar.ejecutar(entrada.solicitudId);
      veredicto = decision.veredicto;
    } catch (error) {
      if (error instanceof ErrorDominio && error.codigo === 'SOLICITUD_NO_ENCONTRADA') {
        throw error;
      }
      logger.warn('No fue posible revalidar al rechazar; se registra igualmente', {
        solicitud_id: entrada.solicitudId,
      });
    }

    const registro: DecisionAuditoria = {
      solicitud_id: entrada.solicitudId,
      decision: 'RECHAZAR',
      confirmado_por: entrada.confirmadoPor.trim(),
      motivo,
      fecha: new Date().toISOString(),
      veredicto_al_momento: veredicto,
      numero_oc: null,
    };

    await this.auditoria.registrar(registro);
    logger.info('Decision humana RECHAZAR registrada', {
      solicitud_id: entrada.solicitudId,
      veredicto,
    });
    return registro;
  }
}
