/**
 * Persistencia de archivos JSON con escritura atomica y exclusion mutua.
 *
 * Garantias:
 *  - Escritura atomica: se escribe en `<archivo>.tmp` y se renombra, de modo que
 *    un crash nunca deja un JSON truncado.
 *  - Cola por ruta: operaciones concurrentes sobre el mismo archivo se serializan
 *    en memoria (suficiente para un proceso; en produccion el lock vive en SAP).
 *  - Lectura tolerante: si el archivo no existe o esta corrupto, se devuelve el
 *    valor por defecto y se emite un warning (nunca se propaga un stack trace).
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { logger } from '../logging/logger.js';

const colas = new Map<string, Promise<unknown>>();

function rutaAbsoluta(ruta: string): string {
  return resolve(ruta);
}

/** Serializa operaciones por archivo para evitar intercalados. */
async function enCola<T>(ruta: string, operacion: () => Promise<T>): Promise<T> {
  const clave = rutaAbsoluta(ruta);
  const anterior = colas.get(clave) ?? Promise.resolve();
  const siguiente = anterior.then(operacion, operacion);
  colas.set(
    clave,
    siguiente.then(
      () => undefined,
      () => undefined,
    ),
  );
  return siguiente;
}

/**
 * Variante publica para adaptadores (p. ej. SAP simulado con JSONL) que
 * necesitan su propia seccion critica por archivo.
 */
export function enColaEscritura<T>(ruta: string, operacion: () => Promise<T>): Promise<T> {
  return enCola(ruta, operacion);
}

export async function asegurarDirectorio(rutaArchivo: string): Promise<void> {
  await mkdir(dirname(rutaAbsoluta(rutaArchivo)), { recursive: true });
}

/**
 * Lee un JSON tipado. `porDefecto` se devuelve si el archivo no existe o si el
 * contenido no es JSON valido. El llamador es responsable de validar la forma
 * con zod (defensa en profundidad).
 */
export async function leerJson<T>(ruta: string, porDefecto: T): Promise<T> {
  try {
    const contenido = await readFile(rutaAbsoluta(ruta), 'utf8');
    if (contenido.trim().length === 0) return porDefecto;
    return JSON.parse(contenido) as T;
  } catch (error) {
    const codigo = (error as NodeJS.ErrnoException).code;
    if (codigo === 'ENOENT') return porDefecto;
    logger.warn('No fue posible leer el archivo JSON; se usa el valor por defecto', {
      archivo: ruta,
      codigo: codigo ?? 'DESCONOCIDO',
    });
    return porDefecto;
  }
}

/** Lee un archivo de texto plano. Devuelve `null` si no existe. */
export async function leerTexto(ruta: string): Promise<string | null> {
  try {
    return await readFile(rutaAbsoluta(ruta), 'utf8');
  } catch (error) {
    const codigo = (error as NodeJS.ErrnoException).code;
    if (codigo === 'ENOENT') return null;
    throw error;
  }
}

/** Comprueba existencia sin abrir el contenido completo. */
export async function existeArchivo(ruta: string): Promise<boolean> {
  try {
    await readFile(rutaAbsoluta(ruta), 'utf8');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return false;
  }
}

/** Escritura atomica serializada por archivo. */
export async function escribirJsonAtomico(ruta: string, datos: unknown): Promise<void> {
  const destino = rutaAbsoluta(ruta);
  const temporal = `${destino}.tmp`;
  const serializado = `${JSON.stringify(datos, null, 2)}\n`;

  await enCola(destino, async () => {
    await asegurarDirectorio(destino);
    await writeFile(temporal, serializado, 'utf8');
    await rename(temporal, destino);
  });
}

/** Variante con valor previo, ejecutada dentro de la seccion critica del archivo. */
export async function actualizarJsonAtomico<T>(
  ruta: string,
  porDefecto: T,
  actualizador: (actual: T) => T,
): Promise<T> {
  const destino = rutaAbsoluta(ruta);
  return enCola(destino, async () => {
    const actual = await leerJson<T>(ruta, porDefecto);
    const siguiente = actualizador(actual);
    const temporal = `${destino}.tmp`;
    await asegurarDirectorio(destino);
    await writeFile(temporal, `${JSON.stringify(siguiente, null, 2)}\n`, 'utf8');
    await rename(temporal, destino);
    return siguiente;
  });
}
