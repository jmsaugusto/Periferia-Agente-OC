/**
 * Errores de dominio.
 *
 * Un error de dominio SIEMPRE lleva un `codigo` estable y un mensaje apto para
 * el usuario final. Nunca transporta stack traces ni detalles de infraestructura
 * hacia el LLM o hacia la UI (regla 04: errores amigables, sin trazas tecnicas).
 */

export type CodigoErrorDominio =
  | 'SOLICITUD_NO_ENCONTRADA'
  | 'EXPEDIENTE_INVALIDO'
  | 'EXPEDIENTE_INCOMPLETO'
  | 'PROVEEDOR_NO_EXISTE'
  | 'PROVEEDOR_BLOQUEADO'
  | 'CENTRO_COSTO_NO_EXISTE'
  | 'IVA_NO_EXISTE'
  | 'CONDICION_PAGO_NO_EXISTE'
  | 'CONDICION_PAGO_NO_PERMITIDA'
  | 'TOPE_APROBACION_EXCEDIDO'
  | 'APROBACION_INSUFICIENTE'
  | 'INCONSISTENCIA_COTIZACION'
  | 'POLITICA_RETROACTIVA'
  | 'CONFIRMACION_HUMANA_REQUERIDA'
  | 'ORDEN_COMPRA_DUPLICADA'
  | 'ERROR_SAP_ADAPTADOR'
  | 'ENTRADA_INVALIDA';

export class ErrorDominio extends Error {
  public readonly codigo: CodigoErrorDominio;
  public readonly detalle: string | null;

  public constructor(
    codigo: CodigoErrorDominio,
    mensaje: string,
    detalle: string | null = null,
  ) {
    super(mensaje);
    this.name = 'ErrorDominio';
    this.codigo = codigo;
    this.detalle = detalle;
  }

  public toJSON(): { codigo: CodigoErrorDominio; mensaje: string; detalle: string | null } {
    return { codigo: this.codigo, mensaje: this.message, detalle: this.detalle };
  }
}

export function esErrorDominio(error: unknown): error is ErrorDominio {
  return error instanceof ErrorDominio;
}

/** Normaliza cualquier `unknown` capturado a un mensaje seguro para el cliente. */
export function mensajeSeguro(error: unknown): string {
  if (esErrorDominio(error)) return error.message;
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.length > 300 ? `${error.message.slice(0, 300)}...` : error.message;
  }
  return 'Ocurrio un error inesperado al procesar la solicitud.';
}
