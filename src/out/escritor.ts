/**
 * Escritor de artefactos en `out/` (directorio de salida del agente).
 *
 *  - `out/<caso>/trazabilidad.json`  : payload + fuente de cada campo (HU-3).
 *  - `out/<caso>/aprobacion.txt`     : evidencia con encabezados y sha256 (HU-4 P0).
 *  - `out/<caso>/aprobacion.pdf`     : misma evidencia en PDF minimo (HU-4 P1).
 *  - `out/control.csv`               : una fila por intento (HU-5).
 *  - `out/log.jsonl`                 : bitacora JSON-line de todo el ciclo (CA4).
 *
 * Todas las escrituras son atomicas (tmp + rename) y serializadas por archivo.
 */

import { createHash } from 'node:crypto';
import { readFile, rename, writeFile, appendFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { TrazabilidadPayload } from '../domain/types.js';
import { enColaEscritura } from '../infrastructure/repositories/fs-json.js';
import { logger } from '../infrastructure/logging/logger.js';

export interface EvidenciaGenerada {
  readonly ruta_txt: string;
  readonly ruta_pdf: string | null;
  readonly sha256: string;
}

function absoluta(ruta: string): string {
  return resolve(ruta);
}

async function escribirAtomico(ruta: string, contenido: string): Promise<void> {
  const destino = absoluta(ruta);
  await mkdir(dirname(destino), { recursive: true });
  await enColaEscritura(destino, async () => {
    const temporal = `${destino}.tmp`;
    await writeFile(temporal, contenido, 'utf8');
    await rename(temporal, destino);
  });
}

async function escribirBufferAtomico(ruta: string, datos: Buffer): Promise<void> {
  const destino = absoluta(ruta);
  await mkdir(dirname(destino), { recursive: true });
  await enColaEscritura(destino, async () => {
    const temporal = `${destino}.tmp`;
    await writeFile(temporal, datos);
    await rename(temporal, destino);
  });
}

/** sha256 en hex del contenido exacto de un texto. */
export function sha256De(texto: string): string {
  return createHash('sha256').update(texto, 'utf8').digest('hex');
}

/** Relee un archivo y calcula su sha256 (verificacion posterior). */
export async function sha256DeArchivo(ruta: string): Promise<string | null> {
  try {
    const contenido = await readFile(ruta);
    return createHash('sha256').update(contenido).digest('hex');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Trazabilidad (HU-3)
// ---------------------------------------------------------------------------

export async function guardarTrazabilidad(
  outDir: string,
  caso: string,
  trazabilidad: TrazabilidadPayload,
): Promise<string> {
  const ruta = join(outDir, caso, 'trazabilidad.json');
  await escribirAtomico(ruta, `${JSON.stringify(trazabilidad, null, 2)}\n`);
  logger.info('Trazabilidad guardada', { caso, ruta });
  return ruta;
}

// ---------------------------------------------------------------------------
// Evidencia de aprobacion (HU-4): txt (P0) + pdf (P1, sin dependencias)
// ---------------------------------------------------------------------------

function componerEvidencia(fuente: {
  de: string;
  para: string;
  fecha: string;
  asunto: string;
  cuerpo: string;
}): string {
  return [
    `De: ${fuente.de}`,
    `Para: ${fuente.para}`,
    `Fecha: ${fuente.fecha}`,
    `Asunto: ${fuente.asunto}`,
    '',
    fuente.cuerpo.trim(),
    '',
  ].join('\n');
}

/**
 * PDF minimo con el texto dado (fuente estandar Helvetica, WinAnsi).
 * Generado a mano: sin dependencias externas y reproducible.
 */
function componerPdf(texto: string): Buffer {
  const lineas = texto.split('\n');
  const anchoMaximo = 92;
  const trozos: string[] = [];
  for (const linea of lineas) {
    let actual = linea;
    while (actual.length > anchoMaximo) {
      trozos.push(actual.slice(0, anchoMaximo));
      actual = actual.slice(anchoMaximo);
    }
    trozos.push(actual);
  }

  const escapar = (t: string): string =>
    t.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

  const cuerpo = trozos
    .map((trozo, indice) => `BT /F1 10 Tf 56 ${740 - indice * 13} Td (${escapar(trozo)}) Tj ET`)
    .join('\n');

  const objetos: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    `<< /Length ${Buffer.byteLength(cuerpo, 'latin1')} >>\nstream\n${cuerpo}\nendstream`,
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objetos.forEach((objeto, indice) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${indice + 1} 0 obj\n${objeto}\nendobj\n`;
  });

  const inicioTabla = Buffer.byteLength(pdf, 'latin1');
  const total = objetos.length + 1;
  pdf += `xref\n0 ${total}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    pdf += `${offset.toString().padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${inicioTabla}\n%%EOF`;

  return Buffer.from(pdf, 'latin1');
}

/**
 * Genera `out/<caso>/aprobacion.txt` (siempre) y `out/<caso>/aprobacion.pdf`
 * (mejor esfuerzo: si falla el PDF, el txt y el sha256 siguen siendo validos).
 * El `sha256` corresponde al contenido exacto del `.txt` (sin la linea final).
 */
export async function generarEvidencia(
  outDir: string,
  caso: string,
  fuente: { de: string; para: string; fecha: string; asunto: string; cuerpo: string },
): Promise<EvidenciaGenerada> {
  const contenido = componerEvidencia(fuente);
  const sha256 = sha256De(contenido);

  const rutaTxt = join(outDir, caso, 'aprobacion.txt');
  await escribirAtomico(rutaTxt, `${contenido}\nsha256: ${sha256}\n`);

  let rutaPdf: string | null = null;
  try {
    const pdf = componerPdf(contenido);
    rutaPdf = join(outDir, caso, 'aprobacion.pdf');
    await escribirBufferAtomico(rutaPdf, pdf);
  } catch (error) {
    logger.warn('No fue posible generar el PDF de evidencia; queda el .txt', {
      caso,
      motivo: error instanceof Error ? error.message.slice(0, 160) : 'desconocido',
    });
    rutaPdf = null;
  }

  logger.info('Evidencia de aprobacion generada', { caso, sha256 });
  return { ruta_txt: rutaTxt, ruta_pdf: rutaPdf, sha256 };
}

// ---------------------------------------------------------------------------
// Control CSV (HU-5)
// ---------------------------------------------------------------------------

export interface FilaControl {
  readonly solicitud_id: string;
  readonly resultado: string;
  readonly numero_oc: string | null;
  readonly retroactiva: boolean;
  readonly bloqueos: readonly string[];
  readonly confirmaciones: readonly string[];
  readonly ts: string;
}

const CABECERA_CSV = 'solicitud_id,resultado,numero_oc,retroactiva,bloqueos,confirmaciones,ts';

function escaparCsv(valor: string): string {
  return valor.includes(',') || valor.includes('"') || valor.includes('\n')
    ? `"${valor.replace(/"/g, '""')}"`
    : valor;
}

/** Agrega una fila a `out/control.csv` (creandolo con cabecera si no existe). */
export async function agregarFilaControl(outDir: string, fila: FilaControl): Promise<string> {
  const ruta = join(outDir, 'control.csv');
  const destino = absoluta(ruta);
  const linea = [
    escaparCsv(fila.solicitud_id),
    escaparCsv(fila.resultado),
    fila.numero_oc ?? '',
    fila.retroactiva ? 'true' : 'false',
    escaparCsv(fila.bloqueos.join('; ')),
    escaparCsv(fila.confirmaciones.join('; ')),
    fila.ts,
  ].join(',');

  await enColaEscritura(destino, async () => {
    await mkdir(dirname(destino), { recursive: true });
    let contenido = '';
    try {
      contenido = await readFile(destino, 'utf8');
      if (!contenido.startsWith(CABECERA_CSV)) contenido = '';
    } catch {
      contenido = '';
    }
    const conCabecera =
      contenido.length === 0
        ? `${CABECERA_CSV}\n`
        : contenido.endsWith('\n')
          ? contenido
          : `${contenido}\n`;
    await writeFile(destino, `${conCabecera}${linea}\n`, 'utf8');
  });

  return ruta;
}

// ---------------------------------------------------------------------------
// Log JSONL (CA4: toda llamada a herramienta queda en out/log.jsonl)
// ---------------------------------------------------------------------------

export interface EntradaLog {
  readonly ts: string;
  readonly sessionId: string;
  readonly tipo: 'tool_call' | 'agente' | 'error';
  readonly herramienta?: string | undefined;
  readonly argumentos?: unknown;
  readonly resultado_resumen?: string | undefined;
  readonly duracion_ms?: number | undefined;
  readonly [clave: string]: unknown;
}

/** Agrega una entrada a `out/log.jsonl` (una linea JSON por evento). */
export async function agregarEntradaLog(outDir: string, entrada: EntradaLog): Promise<string> {
  const ruta = join(outDir, 'log.jsonl');
  const destino = absoluta(ruta);
  await enColaEscritura(destino, async () => {
    await mkdir(dirname(destino), { recursive: true });
    await appendFile(destino, `${JSON.stringify(entrada)}\n`, 'utf8');
  });
  return ruta;
}


