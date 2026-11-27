/**
 * Caso de uso: listar solicitudes con paginacion basada en cursor.
 *
 * Regla 02: prohibido listar sin limite. El cursor es opaco para el cliente
 * (base64 del ultimo `solicitud_id` publicado) y estable ante inserciones, a
 * diferencia de un `offset` numerico.
 */

import { calcularSubtotal } from '../../domain/money.js';
import { logger } from '../../infrastructure/logging/logger.js';
import type {
  ExpedientesRepository,
  AuditoriaRepository,
  OrdenesCompraRepository,
} from '../../domain/ports/index.js';
import type {
  EstadoProceso,
  PaginaSolicitudes,
  ResumenSolicitudBandeja,
} from '../../domain/types.js';

const LIMITE_POR_DEFECTO = 10;
const LIMITE_MAXIMO = 50;

export interface EntradaListarSolicitudes {
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
}

/** Codifica el cursor de forma opaca (base64url del ultimo id publicado). */
export function codificarCursor(solicitudId: string): string {
  return Buffer.from(`cursor:${solicitudId}`, 'utf8').toString('base64url');
}

/** Devuelve `null` si el cursor es invalido (se trata como "desde el inicio"). */
export function decodificarCursor(cursor: string): string | null {
  try {
    const texto = Buffer.from(cursor, 'base64url').toString('utf8');
    if (!texto.startsWith('cursor:')) return null;
    const solicitudId = texto.slice('cursor:'.length);
    return /^sol-\d{3}$/.test(solicitudId) ? solicitudId : null;
  } catch {
    return null;
  }
}

export class ListarSolicitudes {
  public constructor(
    private readonly expedientes: ExpedientesRepository,
    private readonly ordenes: OrdenesCompraRepository,
    private readonly auditoria: AuditoriaRepository,
  ) {}

  public async ejecutar(entrada: EntradaListarSolicitudes): Promise<PaginaSolicitudes> {
    const limite = Math.min(Math.max(entrada.limit ?? LIMITE_POR_DEFECTO, 1), LIMITE_MAXIMO);
    const ids = await this.expedientes.listarIds();

    let inicio = 0;
    if (entrada.cursor !== undefined) {
      const ultimo = decodificarCursor(entrada.cursor);
      if (ultimo === null) {
        logger.warn('Cursor invalido recibido; se reinicia el listado');
      } else {
        const posicion = ids.indexOf(ultimo);
        inicio = posicion >= 0 ? posicion + 1 : 0;
      }
    }

    // Se lee una pagina + 1 para saber si existe siguiente sin recorrer todo.
    const idsPagina = ids.slice(inicio, inicio + limite + 1);
    const haySiguiente = idsPagina.length > limite;
    const idsVisibles = idsPagina.slice(0, limite);

    const items = await Promise.all(idsVisibles.map((id) => this.construirResumen(id)));
    const ultimoId = idsVisibles[idsVisibles.length - 1];

    return {
      items: items.filter((item): item is ResumenSolicitudBandeja => item !== null),
      next_cursor: haySiguiente && ultimoId !== undefined ? codificarCursor(ultimoId) : null,
      total: ids.length,
    };
  }

  private async construirResumen(
    solicitudId: string,
  ): Promise<ResumenSolicitudBandeja | null> {
    const expediente = await this.expedientes.obtener(solicitudId);
    if (expediente === null) return null;

    const [orden, decision] = await Promise.all([
      this.ordenes.buscarPorSolicitud(solicitudId),
      this.auditoria.ultimaPorSolicitud(solicitudId),
    ]);

    const totalCotizado = expediente.cotizacion_resumen?.total_cop ?? null;
    const totalEstimado =
      totalCotizado ?? calcularSubtotal(expediente.solicitud.items);

    return {
      solicitud_id: expediente.solicitud_id,
      fecha_solicitud: expediente.solicitud.fecha_solicitud,
      solicitante: expediente.solicitud.solicitado_por.nombre,
      area: expediente.solicitud.solicitado_por.area,
      centro_costo: expediente.solicitud.centro_costo,
      proveedor_nit: expediente.solicitud.proveedor_nit,
      total_estimado_cop: totalEstimado,
      moneda: expediente.solicitud.moneda,
      asunto_correo: expediente.correo?.asunto ?? '(sin correo asociado)',
      tiene_factura_previa: expediente.factura !== null,
      estado_proceso: derivarEstadoProceso(orden, decision),
    };
  }
}

function derivarEstadoProceso(
  orden: { estado: string } | null,
  decision: { decision: string } | null,
): EstadoProceso {
  if (orden !== null) {
    return orden.estado === 'EMITIDA' ? 'OC_EMITIDA' : 'BLOQUEADA_COMPLIANCE';
  }
  if (decision !== null) {
    return decision.decision === 'APROBAR' ? 'PENDIENTE_VALIDACION' : 'RECHAZADA';
  }
  return 'PENDIENTE_VALIDACION';
}
