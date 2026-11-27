/**
 * Logger estructurado (JSON por linea) sin dependencias externas.
 *
 * Regla 03: nunca se registran secretos ni PII sensible. El `requestId` permite
 * correlacionar la traza completa de una peticion sin estado en el servidor.
 */

export type NivelLog = 'debug' | 'info' | 'warn' | 'error';

const ORDEN_NIVELES: Readonly<Record<NivelLog, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const NIVEL_MINIMO: NivelLog =
  process.env['NODE_ENV'] === 'test' ? 'error' : process.env['LOG_LEVEL'] === 'debug' ? 'debug' : 'info';

/** Patrones que delatan secretos: se redactan antes de serializar. */
const CLAVES_SENSIBLES = /(api[-_]?key|authorization|password|secret|token|cufe)/i;
const VALOR_API_KEY = /\b(sk-[A-Za-z0-9_-]{8,}|[A-Za-z0-9+/=]{32,})\b/g;

export interface ContextoLog {
  readonly [clave: string]: unknown;
}

function redactar(valor: unknown, profundidad = 0): unknown {
  if (profundidad > 4) return '[truncado]';
  if (valor === null || typeof valor !== 'object') {
    if (typeof valor === 'string') {
      return valor.replace(VALOR_API_KEY, '[redactado]');
    }
    return valor;
  }
  if (Array.isArray(valor)) {
    return valor.slice(0, 50).map((item) => redactar(item, profundidad + 1));
  }
  const salida: Record<string, unknown> = {};
  for (const [clave, contenido] of Object.entries(valor as Record<string, unknown>)) {
    salida[clave] = CLAVES_SENSIBLES.test(clave) ? '[redactado]' : redactar(contenido, profundidad + 1);
  }
  return salida;
}

function emitir(nivel: NivelLog, mensaje: string, contexto?: ContextoLog): void {
  if (ORDEN_NIVELES[nivel] < ORDEN_NIVELES[NIVEL_MINIMO]) return;

  const registro = {
    ts: new Date().toISOString(),
    nivel,
    mensaje,
    ...(contexto === undefined ? {} : (redactar(contexto) as Record<string, unknown>)),
  };

  const linea = JSON.stringify(registro);
  if (nivel === 'error') {
    process.stderr.write(`${linea}\n`);
    return;
  }
  process.stdout.write(`${linea}\n`);
}

export const logger = {
  debug: (mensaje: string, contexto?: ContextoLog): void => emitir('debug', mensaje, contexto),
  info: (mensaje: string, contexto?: ContextoLog): void => emitir('info', mensaje, contexto),
  warn: (mensaje: string, contexto?: ContextoLog): void => emitir('warn', mensaje, contexto),
  error: (mensaje: string, contexto?: ContextoLog): void => emitir('error', mensaje, contexto),
};
