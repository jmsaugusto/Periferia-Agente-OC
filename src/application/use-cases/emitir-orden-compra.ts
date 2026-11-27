/**
 * Caso de uso: emitir una orden de compra.
 *
 * Invariantes de seguridad (no negociables):
 *  1. `confirmadoPorHumano` debe ser literalmente `true`; en caso contrario se
 *     lanza CONFIRMACION_HUMANA_REQUERIDA antes de tocar SAP.
 *  2. La solicitud se revalida en el momento de la emision (defensa contra
 *     cambios de maestros entre la validacion mostrada al humano y el clic).
 *  3. Solo se emite si el veredicto es LISTO_PARA_OC.
 *  4. La emision es idempotente por clave derivada de la identidad del documento.
 *  5. Toda decision humana se registra en la auditoria, incluso los rechazos.
 */

import { ErrorDominio } from '../../domain/errors.js';
import type {
  AuditoriaRepository,
  ExpedientesRepository,
  OrdenesCompraRepository,
  ResultadoCreacionOrdenCompra,
} from '../../domain/ports/index.js';
import type { DecisionValidacion, DecisionAuditoria } from '../../domain/types.js';
import { logger } from '../../infrastructure/logging/logger.js';
import { SapSimuladoAdapter } from '../../infrastructure/sap/sap-simulado.adapter.js';
import { ValidarSolicitud } from './validar-solicitud.js';

export interface EntradaEmitirOrdenCompra {
  readonly solicitudId: string;
  readonly confirmadoPorHumano: boolean;
  readonly confirmadoPor: string;
}

export interface ResultadoEmision {
  readonly orden: ResultadoCreacionOrdenCompra['orden'];
  readonly idempotente: boolean;
  readonly decision: DecisionValidacion;
}

export class EmitirOrdenCompra {
  public constructor(
    private readonly expedientes: ExpedientesRepository,
    private readonly validar: ValidarSolicitud,
    private readonly ordenes: OrdenesCompraRepository,
    private readonly auditoria: AuditoriaRepository,
  ) {}

  public async ejecutar(entrada: EntradaEmitirOrdenCompra): Promise<ResultadoEmision> {
    if (entrada.confirmadoPorHumano !== true) {
      throw new ErrorDominio(
        'CONFIRMACION_HUMANA_REQUERIDA',
        'La emision de una orden de compra exige confirmacion explicita de un humano. El agente no puede emitir ordenes de forma autonoma.',
      );
    }

    const confirmadoPor = entrada.confirmadoPor.trim();
    if (confirmadoPor.length < 3) {
      throw new ErrorDominio(
        'ENTRADA_INVALIDA',
        'Debe registrarse quien confirma la emision (nombre o documento del aprobador).',
      );
    }

    const { decision } = await this.validar.ejecutar(entrada.solicitudId);
    const expediente = await this.expedientes.obtener(entrada.solicitudId);
    if (expediente === null) {
      throw new ErrorDominio(
        'SOLICITUD_NO_ENCONTRADA',
        `No existe la solicitud ${entrada.solicitudId} en la bandeja de compras.`,
      );
    }

    if (!decision.elegible_para_oc) {
      await this.auditoria.registrar({
        solicitud_id: entrada.solicitudId,
        decision: 'RECHAZAR',
        confirmado_por: confirmadoPor,
        motivo: `Emision bloqueada automaticamente: ${decision.resumen}`,
        fecha: new Date().toISOString(),
        veredicto_al_momento: decision.veredicto,
        numero_oc: null,
      });
      throw new ErrorDominio(
        decision.veredicto === 'BLOQUEO_DESVIO_PROCESO'
          ? 'POLITICA_RETROACTIVA'
          : decision.veredicto === 'ESCALADO'
            ? 'TOPE_APROBACION_EXCEDIDO'
            : 'APROBACION_INSUFICIENTE',
        `No es posible emitir la orden de compra de ${entrada.solicitudId}: ${decision.resumen}`,
        `Controles fallidos: ${decision.controles_fallidos.join(', ') || 'ninguno'}.`,
      );
    }

    const claveIdempotencia = SapSimuladoAdapter.calcularClaveIdempotencia({
      solicitudId: entrada.solicitudId,
      proveedorNit: decision.propuesta_oc?.proveedor_nit ?? '',
      totalCop: decision.totales.total_cop,
      fechaDocumento: expediente.solicitud.fecha_solicitud,
    });

    const resultado = await this.ordenes.crear({
      decision,
      expediente,
      confirmadoPor,
      claveIdempotencia,
      fechaEmision: new Date().toISOString(),
    });

    const registro: DecisionAuditoria = {
      solicitud_id: entrada.solicitudId,
      decision: 'APROBAR',
      confirmado_por: confirmadoPor,
      motivo: resultado.idempotente
        ? `Reintento idempotente sobre la OC ${resultado.orden.numero_oc}.`
        : `Emision confirmada por humano. Aprobacion ${resultado.orden.aprobacion_referencia}.`,
      fecha: new Date().toISOString(),
      veredicto_al_momento: decision.veredicto,
      numero_oc: resultado.orden.numero_oc,
    };

    if (!resultado.idempotente) {
      await this.auditoria.registrar(registro);
    }

    logger.info('Decision humana APROBAR procesada', {
      solicitud_id: entrada.solicitudId,
      numero_oc: resultado.orden.numero_oc,
      idempotente: resultado.idempotente,
    });

    return { orden: resultado.orden, idempotente: resultado.idempotente, decision };
  }
}
