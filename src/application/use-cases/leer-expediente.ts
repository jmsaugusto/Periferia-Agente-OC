/**
 * Caso de uso: leer un expediente completo con divulgacion progresiva.
 *
 * Regla 04: en primer plano solo la informacion clave; los documentos crudos
 * (cotizacion/factura) se devuelven truncados y agrupados, no volcados enteros.
 * Regla 03: no se exponen datos internos innecesarios, solo lo que el humano
 * necesita para decidir.
 */

import { ErrorDominio } from '../../domain/errors.js';
import { calcularSubtotal } from '../../domain/money.js';
import type { ExpedientesRepository } from '../../domain/ports/index.js';
import type { Expediente } from '../../domain/types.js';

/** Limite de caracteres de documento crudo expuesto al LLM y a la UI. */
const MAX_CARACTERES_DOCUMENTO = 1800;

export interface DocumentoExpediente {
  readonly nombre: string;
  readonly tipo: 'json' | 'texto';
  readonly presente: boolean;
  readonly contenido: string;
  readonly truncado: boolean;
}

export interface ExpedienteDetallado {
  readonly solicitud_id: string;
  readonly solicitud: Expediente['solicitud'];
  readonly correo: Expediente['correo'];
  readonly aprobacion: Expediente['aprobacion'];
  readonly cotizacion: Expediente['cotizacion_resumen'];
  readonly factura: Expediente['factura'];
  readonly archivos_presentes: readonly string[];
  readonly archivos_faltantes: readonly string[];
  readonly total_estimado_cop: number;
  readonly documentos: readonly DocumentoExpediente[];
}

function truncar(texto: string): { contenido: string; truncado: boolean } {
  if (texto.length <= MAX_CARACTERES_DOCUMENTO) {
    return { contenido: texto, truncado: false };
  }
  return {
    contenido: `${texto.slice(0, MAX_CARACTERES_DOCUMENTO)}\n[... documento truncado para divulgacion progresiva ...]`,
    truncado: true,
  };
}

export class LeerExpediente {
  public constructor(private readonly expedientes: ExpedientesRepository) {}

  public async ejecutar(solicitudId: string): Promise<ExpedienteDetallado> {
    const expediente = await this.expedientes.obtener(solicitudId);
    if (expediente === null) {
      throw new ErrorDominio(
        'SOLICITUD_NO_ENCONTRADA',
        `No existe la solicitud ${solicitudId} en la bandeja de compras.`,
      );
    }

    const documentos: DocumentoExpediente[] = [];
    if (expediente.correo !== null) {
      documentos.push({
        nombre: 'correo.json',
        tipo: 'json',
        presente: true,
        contenido: JSON.stringify(expediente.correo, null, 2),
        truncado: false,
      });
    }
    documentos.push({
      nombre: 'solicitud.json',
      tipo: 'json',
      presente: true,
      contenido: JSON.stringify(expediente.solicitud, null, 2),
      truncado: false,
    });

    if (expediente.cotizacion_resumen !== null) {
      const recorte = truncar(expediente.cotizacion_resumen.crudo);
      documentos.push({
        nombre: 'cotizacion.txt',
        tipo: 'texto',
        presente: true,
        contenido: recorte.contenido,
        truncado: recorte.truncado,
      });
    }
    if (expediente.aprobacion !== null) {
      documentos.push({
        nombre: 'aprobacion.json',
        tipo: 'json',
        presente: true,
        contenido: JSON.stringify(expediente.aprobacion, null, 2),
        truncado: false,
      });
    }
    if (expediente.factura !== null) {
      const recorte = truncar(expediente.factura.crudo);
      documentos.push({
        nombre: 'factura.txt',
        tipo: 'texto',
        presente: true,
        contenido: recorte.contenido,
        truncado: recorte.truncado,
      });
    }

    const totalCotizado = expediente.cotizacion_resumen?.total_cop ?? null;

    return {
      solicitud_id: expediente.solicitud_id,
      solicitud: expediente.solicitud,
      correo: expediente.correo,
      aprobacion: expediente.aprobacion,
      cotizacion: expediente.cotizacion_resumen,
      factura: expediente.factura,
      archivos_presentes: expediente.archivos_presentes,
      archivos_faltantes: expediente.archivos_faltantes,
      total_estimado_cop: totalCotizado ?? calcularSubtotal(expediente.solicitud.items),
      documentos,
    };
  }
}
