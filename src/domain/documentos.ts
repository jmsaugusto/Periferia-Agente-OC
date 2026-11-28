/**
 * Extraccion determinista de campos desde los documentos de texto libre
 * (`cotizacion.txt` y `factura.txt` de los fixtures, PRD 7.1).
 *
 * Es codigo de dominio puro: recibe strings, devuelve estructuras. No lee disco.
 * Se prefiere regex ancladas a etiquetas del documento antes que cualquier
 * interpretacion difusa, para que el resultado sea auditable y reproducible.
 */

import type { Cotizacion, FacturaInfo } from './types.js';

/**
 * Convierte un monto con separadores a numero entero.
 * Acepta "COP 11.400.000", "11,400,000.00", "$ 4.830.000" y "4830000".
 * Devuelve `null` si no hay un numero reconocible.
 */
export function parsearMonto(crudo: string): number | null {
  const limpio = crudo.replace(/[^\d.,-]/g, '').trim();
  if (limpio.length === 0) return null;

  const tieneComa = limpio.includes(',');
  const tienePunto = limpio.includes('.');

  let normalizado: string;
  if (tieneComa && tienePunto) {
    const ultimaComa = limpio.lastIndexOf(',');
    const ultimoPunto = limpio.lastIndexOf('.');
    if (ultimaComa > ultimoPunto) {
      // 1.900.000,00 (europeo) -> 1900000.00
      normalizado = limpio.replace(/\./g, '').replace(',', '.');
    } else {
      // 11,400,000.00 (usa) -> 11400000.00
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
    // "11.400.000" (miles) -> 11400000 ; "4830.50" (decimal) -> 4830.50
    normalizado = partes.length > 2 || ultima.length === 3 ? limpio.replace(/\./g, '') : limpio;
  } else {
    normalizado = limpio;
  }

  const numero = Number(normalizado);
  if (!Number.isFinite(numero)) return null;
  return Math.round(numero);
}

/** Extrae el NIT de una linea tipo "NIT: 900.555.111-2" o "NIT 900555111". */
export function parsearNit(crudo: string): string | null {
  const coincidencia = /(?:NIT|Nit|nit)\s*:?\s*([\d.,-]{5,25})/.exec(crudo);
  if (coincidencia === null) return null;
  const nit = (coincidencia[1] ?? '').replace(/[.\s]/g, '').replace(/-+$/, '').trim();
  return nit.length >= 5 ? nit : null;
}

/** Interpreta `cotizacion.txt`. Nunca lanza: devuelve valores neutros si falta algo. */
export function parsearCotizacion(crudo: string): Cotizacion {
  const lineaProveedor = /^\s*Proveedor\s*:\s*(.+)$/im.exec(crudo);
  const proveedor = (lineaProveedor?.[1] ?? '(proveedor no declarado)').trim();

  const lineaTotal = /TOTAL[^:\n]*:?\s*(?:COP|USD|EUR)?\s*([\d.,]+)/i.exec(crudo);
  const total = lineaTotal?.[1] !== undefined ? parsearMonto(lineaTotal[1]) : null;

  const lineaValidez = /Validez[^:\n]*:?\s*(\d{1,3})\s*d[ií]as/i.exec(crudo);
  const fechaCotizacion = /Fecha\s*:\s*(\d{4}-\d{2}-\d{2})/.exec(crudo)?.[1] ?? null;

  let validezHasta: string | null = null;
  if (lineaValidez?.[1] !== undefined && fechaCotizacion !== null) {
    const base = new Date(`${fechaCotizacion}T12:00:00Z`);
    base.setUTCDate(base.getUTCDate() + Number.parseInt(lineaValidez[1], 10));
    validezHasta = base.toISOString().slice(0, 10);
  }

  return {
    proveedor,
    nit: parsearNit(crudo),
    total: total ?? 0,
    moneda: crudo.includes('USD') ? 'USD' : 'COP',
    validez_hasta: validezHasta,
    texto: crudo,
  };
}

/** Interpreta `factura.txt`. Devuelve `null` si no hay datos reconocibles. */
export function parsearFactura(crudo: string): FacturaInfo | null {
  const lineaNumero = /FACTURA[^:\n]*(?:No\.?|N[uú]mero)\s*:?\s*([\w-]+)/i.exec(crudo);
  const lineaFecha = /Fecha[^:\n]*:\s*(\d{4}-\d{2}-\d{2})/i.exec(crudo);
  const lineaTotal = /TOTAL[^:\n]*:?\s*(?:COP|USD|EUR)?\s*([\d.,]+)/i.exec(crudo);

  const numero = lineaNumero?.[1]?.trim() ?? null;
  const fecha = lineaFecha?.[1] ?? null;
  const total = lineaTotal?.[1] !== undefined ? parsearMonto(lineaTotal[1]) : null;

  if (numero === null && fecha === null && total === null) return null;

  return {
    numero: numero ?? '(sin numero)',
    fecha: fecha ?? '(sin fecha)',
    total: total ?? 0,
  };
}
