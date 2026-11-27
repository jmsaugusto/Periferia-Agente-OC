/**
 * Aritmetica monetaria en COP con enteros.
 *
 * Regla de dominio: ningun monto circula como `float`. Se trabaja en pesos
 * enteros y el IVA se redondea una sola vez, a la mitad hacia arriba, para que
 * el resultado sea reproducible entre el agente, la UI y el demo.
 */

import type { ItemSolicitud, TotalesOrden, ItemPropuestaOrdenCompra } from './types.js';

/** Redondeo comercial (half-up) de un numero a entero, sin errores de coma flotante. */
export function redondearPeso(valor: number): number {
  if (!Number.isFinite(valor)) {
    throw new RangeError(`Valor monetario no finito: ${String(valor)}`);
  }
  return valor < 0 ? -Math.round(-valor) : Math.round(valor);
}

/** Convierte a entero validando que el origen ya sea un monto entero en COP. */
export function comoPesoEntero(valor: number, campo: string): number {
  if (!Number.isInteger(valor)) {
    throw new RangeError(`${campo} debe ser un entero en COP (recibido: ${valor})`);
  }
  if (valor < 0) {
    throw new RangeError(`${campo} no puede ser negativo (recibido: ${valor})`);
  }
  return valor;
}

/** Subtotal de la solicitud: suma de cantidad x valor unitario, en pesos enteros. */
export function calcularSubtotal(items: readonly ItemSolicitud[]): number {
  let subtotal = 0;
  for (const item of items) {
    if (!Number.isInteger(item.cantidad) || item.cantidad <= 0) {
      throw new RangeError(
        `Cantidad invalida en la posicion ${item.posicion}: ${item.cantidad}`,
      );
    }
    const valorUnitario = comoPesoEntero(
      item.valor_unitario_cop,
      `valor_unitario_cop (posicion ${item.posicion})`,
    );
    subtotal += item.cantidad * valorUnitario;
  }
  return subtotal;
}

/** Calcula IVA y total a partir del subtotal y la tarifa del indicador (0.19, 0.05, 0). */
export function calcularTotales(
  subtotalCop: number,
  indicadorIva: string,
  tarifa: number,
): TotalesOrden {
  const subtotal = comoPesoEntero(subtotalCop, 'subtotal_cop');
  if (!Number.isFinite(tarifa) || tarifa < 0 || tarifa > 1) {
    throw new RangeError(`Tarifa de IVA fuera de rango: ${String(tarifa)}`);
  }
  const iva = redondearPeso(subtotal * tarifa);
  return {
    subtotal_cop: subtotal,
    iva_cop: iva,
    total_cop: subtotal + iva,
    indicador_iva: indicadorIva,
    tarifa_iva: tarifa,
  };
}

/** Expande los items de la solicitud a lineas de OC con su valor total. */
export function calcularLineas(
  items: readonly ItemSolicitud[],
): readonly ItemPropuestaOrdenCompra[] {
  return items.map((item) => ({
    posicion: item.posicion,
    material: item.material,
    descripcion: item.descripcion,
    cantidad: item.cantidad,
    unidad: item.unidad,
    valor_unitario_cop: item.valor_unitario_cop,
    valor_total_cop: item.cantidad * item.valor_unitario_cop,
  }));
}

/** Desviacion relativa entre dos montos (0.01 = 1%). Devuelve Infinity si base <= 0. */
export function desviacionRelativa(base: number, comparado: number): number {
  if (base <= 0) return Number.POSITIVE_INFINITY;
  return Math.abs(comparado - base) / base;
}

/** Formato legible para consola y UI: 11900000 -> "$ 11.900.000". */
export function formatearCop(valor: number): string {
  const signo = valor < 0 ? '-' : '';
  const digitos = Math.abs(redondearPeso(valor)).toString();
  const conSeparadores = digitos.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${signo}$ ${conSeparadores}`;
}
