/**
 * Aritmetica monetaria sin floats ambiguos.
 *
 * Regla de dominio: los montos de los fixtures llegan como numeros enteros
 * (COP/USD sin decimales). Este modulo solo normaliza y compara.
 */

/** Redondeo comercial (half-up) de un numero a entero. */
export function redondear(valor: number): number {
  if (!Number.isFinite(valor)) {
    throw new RangeError(`Valor monetario no finito: ${String(valor)}`);
  }
  return valor < 0 ? -Math.round(-valor) : Math.round(valor);
}

/** Desviacion relativa entre dos montos (0.01 = 1 %). Infinity si base <= 0. */
export function desviacionRelativa(base: number, comparado: number): number {
  if (base <= 0) return Number.POSITIVE_INFINITY;
  return Math.abs(comparado - base) / base;
}

/** Formato legible para consola y UI: 11400000 -> "$ 11.400.000". */
export function formatearMoneda(valor: number, moneda = 'COP'): string {
  const signo = valor < 0 ? '-' : '';
  const digitos = Math.abs(redondear(valor)).toString();
  const conSeparadores = digitos.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${signo}$ ${conSeparadores}${moneda === 'USD' ? ' USD' : ''}`;
}

