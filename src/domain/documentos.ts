/**
 * Extraccion determinista de campos desde los documentos de texto libre
 * (`cotizacion.txt` y `factura.txt`).
 *
 * Es codigo de dominio puro: recibe strings, devuelve estructuras. No lee disco.
 * Se prefiere regex ancladas a etiquetas del documento antes que cualquier
 * interpretacion difusa, para que el resultado sea auditable y reproducible.
 */

import type { CotizacionResumen, FacturaResumen } from './types.js';

/**
 * Convierte un monto con separadores de miles colombianos a entero COP.
 * Acepta "11,900,000.00", "1.900.000", "$ 4.830.000" y "4830000".
 * Devuelve `null` si no hay un numero reconocible.
 */
export function parsearMontoCop(crudo: string): number | null {
  const limpio = crudo.replace(/[^\d.,-]/g, '').trim();
  if (limpio.length === 0) return null;

  const tieneComa = limpio.includes(',');
  const tienePunto = limpio.includes('.');

  let normalizado: string;
  if (tieneComa && tienePunto) {
    // Formato colombiano: 11,900,000.00 -> punto decimal, coma de miles.
    // Pero tambien puede venir 1.900.000,00 (europeo): se detecta por el ultimo separador.
    const ultimaComa = limpio.lastIndexOf(',');
    const ultimoPunto = limpio.lastIndexOf('.');
    if (ultimaComa > ultimoPunto) {
      normalizado = limpio.replace(/\./g, '').replace(',', '.');
    } else {
      normalizado = limpio.replace(/,/g, '');
    }
  } else if (tieneComa) {
    const partes = limpio.split(',');
    const ultima = partes[partes.length - 1] ?? '';
    // "4830,00" -> decimal ; "4,830" -> separador de miles
    normalizado = ultima.length === 3 ? limpio.replace(/,/g, '') : limpio.replace(',', '.');
  } else if (tienePunto) {
    const partes = limpio.split('.');
    const ultima = partes[partes.length - 1] ?? '';
    normalizado = partes.length > 2 || ultima.length === 3
      ? limpio.replace(/\./g, '')
      : limpio;
  } else {
    normalizado = limpio;
  }

  const numero = Number(normalizado);
  if (!Number.isFinite(numero)) return null;
  return Math.round(numero);
}

/** Busca el primer monto que aparece despues de una etiqueta dada. */
function montoTrasEtiqueta(texto: string, ...etiquetas: readonly string[]): number | null {
  for (const etiqueta of etiquetas) {
    const escapada = etiqueta.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const patron = new RegExp(`${escapada}[^\\d\\n]{0,40}([\\d.,]+)`, 'i');
    const coincidencia = patron.exec(texto);
    const grupo = coincidencia?.[1];
    if (grupo !== undefined) {
      const monto = parsearMontoCop(grupo);
      if (monto !== null) return monto;
    }
  }
  return null;
}

/** Extrae "2026-11-17" desde una linea con formato dd/mm/yyyy o yyyy-mm-dd. */
function fechaTrasEtiqueta(texto: string, ...etiquetas: readonly string[]): string | null {
  for (const etiqueta of etiquetas) {
    const escapada = etiqueta.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const patron = new RegExp(
      `${escapada}[^\\d\\n]{0,20}(\\d{4}-\\d{2}-\\d{2}|\\d{2}/\\d{2}/\\d{4})`,
      'i',
    );
    const coincidencia = patron.exec(texto);
    const grupo = coincidencia?.[1];
    if (grupo === undefined) continue;
    if (/^\d{4}-\d{2}-\d{2}$/.test(grupo)) return grupo;
    const [dia, mes, anio] = grupo.split('/');
    if (dia !== undefined && mes !== undefined && anio !== undefined) {
      return `${anio}-${mes}-${dia}`;
    }
  }
  return null;
}

function textoTrasEtiqueta(
  texto: string,
  ...etiquetas: readonly string[]
): string | null {
  for (const etiqueta of etiquetas) {
    const escapada = etiqueta.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const patron = new RegExp(`${escapada}\\s*:?\\s*([^\\n]{1,120})`, 'i');
    const coincidencia = patron.exec(texto);
    const grupo = coincidencia?.[1]?.trim();
    if (grupo !== undefined && grupo.length > 0) return grupo;
  }
  return null;
}

/** Interpreta `cotizacion.txt`. Nunca lanza: devuelve `null` en los campos no hallados. */
export function parsearCotizacion(crudo: string): CotizacionResumen {
  const validez = /(\d{1,3})\s*dias/i.exec(crudo);

  return {
    numero: textoTrasEtiqueta(crudo, 'COTIZACION No.', 'Cotizacion No.'),
    fecha_emision: fechaTrasEtiqueta(
      crudo,
      'Fecha de emision',
      'Fecha de emisión',
      'Fecha',
    ),
    validez_dias: validez?.[1] !== undefined ? Number.parseInt(validez[1], 10) : null,
    subtotal_cop: montoTrasEtiqueta(crudo, 'SUBTOTAL', 'Subtotal'),
    iva_cop: montoTrasEtiqueta(crudo, 'IVA 19%', 'IVA 5%', 'IVA 0%', 'IVA'),
    total_cop: montoTrasEtiqueta(
      crudo,
      'TOTAL A PAGAR',
      'TOTAL',
      'Total a pagar',
    ),
    crudo,
  };
}

/** Interpreta `factura.txt`. Nunca lanza: devuelve `null` en los campos no hallados. */
export function parsearFactura(crudo: string): FacturaResumen {
  const referenciaOc = textoTrasEtiqueta(crudo, 'Orden de compra');

  return {
    numero: textoTrasEtiqueta(
      crudo,
      'FACTURA ELECTRONICA DE VENTA No.',
      'FACTURA No.',
      'Factura No.',
    ),
    fecha_emision: fechaTrasEtiqueta(
      crudo,
      'Fecha de emision',
      'Fecha de emisión',
      'Fecha',
    ),
    total_cop: montoTrasEtiqueta(crudo, 'TOTAL A PAGAR', 'TOTAL', 'Total a pagar'),
    orden_compra_referencia: referenciaOc,
    crudo,
  };
}

/** `true` si la referencia de OC de la factura indica que no existia orden al facturar. */
export function facturaSinOrdenCompra(factura: FacturaResumen): boolean {
  const referencia = factura.orden_compra_referencia;
  if (referencia === null) return true;
  return /no\s+registrada|sin\s+(orden|referencia)|n\/?a|ninguna/i.test(referencia);
}
