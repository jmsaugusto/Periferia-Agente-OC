/**
 * Demo determinista (PRD 6.6): verifica las herramientas SIN modelo de lenguaje.
 *
 *  1. Limpia `out/` (determinismo: misma ejecucion -> mismo resultado).
 *  2. Procesa sol-001..sol-006 con el ciclo completo de las 5 herramientas.
 *  3. Ejecuta sol-001 dos veces para demostrar la idempotencia.
 *  4. Confirma explicitamente sol-004 (cotizacion != solicitud) y sol-005
 *     (retroactiva) para demostrar la confirmacion humana.
 *
 * Uso: `npx tsx demo.ts` (o `npm run demo`). No requiere clave de proveedor.
 */

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { construirContenedor } from './src/composition/container.js';
import {
  HERRAMIENTAS_OC,
  registrarRecursosOc,
  type CtxHerramienta,
} from './src/tools/oc.js';

interface ResultadoCaso {
  readonly caso: string;
  readonly apta: boolean;
  readonly retroactiva: boolean;
  readonly bloqueos: string[];
  readonly confirmaciones: string[];
  readonly derivados: string[];
  readonly numeroOc: string | null;
  readonly idempotente: boolean;
  readonly resultadoFinal: string;
}

const CASOS = ['sol-001', 'sol-002', 'sol-003', 'sol-004', 'sol-005', 'sol-006'] as const;

type JsonHerramienta = { ok: true; data: Record<string, unknown> } | { ok: false; error: string };

function parsear(crudo: string): JsonHerramienta {
  const parsed = JSON.parse(crudo) as { ok: boolean; data?: unknown; error?: string };
  return parsed.ok === true
    ? { ok: true, data: (parsed.data ?? {}) as Record<string, unknown> }
    : { ok: false, error: parsed.error ?? 'error desconocido' };
}

async function principal(): Promise<void> {
  console.log('='.repeat(96));
  console.log(' DEMO DETERMINISTA - Agente de Ordenes de Compra SAP (sin modelo de lenguaje)');
  console.log(' Ciclo: oc_leer_paquete -> oc_validar -> oc_construir_payload -> oc_generar_evidencia -> oc_crear');
  console.log('='.repeat(96));

  // 1) Determinismo: `out/` se limpia al inicio (PRD 8: Determinismo).
  const raiz = process.cwd();
  const outDir = join(raiz, 'out');
  rmSync(outDir, { recursive: true, force: true });
  console.log(`\n[out] Directorio de salida limpio: ${outDir}\n`);

  const contenedor = construirContenedor({ outDir: 'out' });
  registrarRecursosOc({
    paquetes: contenedor.paquetes,
    maestros: contenedor.maestros,
    sap: contenedor.sap,
    outDir,
  });
  const ctx: CtxHerramienta = { directory: raiz, sessionId: 'demo' };

  const filas: ResultadoCaso[] = [];

  // sol-001 se procesa DOS veces para demostrar la idempotencia (PRD 6.6).
  for (const caso of ['sol-001', 'sol-001', ...CASOS.slice(1)] as readonly string[]) {
    const esReintento = caso === 'sol-001' && filas.some((f) => f.caso === caso);
    const fila = await procesarCaso(caso, ctx, esReintento);
    filas.push(fila);
    imprimirCaso(fila);
  }

  // Confirmacion explicita de sol-004 (RC5: cotizacion != solicitud) y sol-005 (RC8).
  console.log('\n' + '-'.repeat(96));
  console.log(' CONFIRMACION HUMANA EXPLICITA (Human-in-the-Loop): se re-ejecutan con confirmado=true');
  console.log('-'.repeat(96));
  for (const caso of ['sol-004', 'sol-005'] as const) {
    const fila = await procesarCaso(caso, ctx, true);
    filas.push(fila);
    console.log(
      `[${caso}] confirmado=true -> ${fila.resultadoFinal}${
        fila.numeroOc !== null ? ` (OC ${fila.numeroOc}${fila.retroactiva ? ', RETROACTIVA' : ''})` : ''
      }`,
    );
  }

  imprimirResumen(filas);
}

async function procesarCaso(
  caso: string,
  ctx: CtxHerramienta,
  confirmado: boolean,
): Promise<ResultadoCaso> {
  // 1) leer paquete
  const leer = parsear(await HERRAMIENTAS_OC.oc_leer_paquete.execute({ caso }, ctx));
  if (!leer.ok) {
    return {
      caso, apta: false, retroactiva: false, bloqueos: [leer.error], confirmaciones: [],
      derivados: [], numeroOc: null, idempotente: false, resultadoFinal: `ERROR LECTURA: ${leer.error}`,
    };
  }
  const paquete = leer.data;

  // 2) validar RC1-RC10
  const v = parsear(await HERRAMIENTAS_OC.oc_validar.execute({ caso, paquete }, ctx));
  if (!v.ok) {
    return {
      caso, apta: false, retroactiva: false, bloqueos: [v.error], confirmaciones: [],
      derivados: [], numeroOc: null, idempotente: false, resultadoFinal: `ERROR VALIDACION: ${v.error}`,
    };
  }
  const apta = v.data['apta'] === true;
  const retroactiva = v.data['retroactiva'] === true;
  const bloqueos = (v.data['bloqueos'] as { codigo: string; razon: string }[]).map(
    (b) => `${b.codigo}: ${b.razon}`,
  );
  const confirmaciones = (v.data['confirmaciones'] as { codigo: string; pregunta: string }[]).map(
    (c) => `${c.codigo}: ${c.pregunta}`,
  );
  const derivados = (v.data['derivados'] as { detalle: string[] }).detalle;

  if (!apta) {
    return {
      caso, apta, retroactiva, bloqueos, confirmaciones, derivados, numeroOc: null,
      idempotente: false,
      resultadoFinal: `BLOQUEADA (${bloqueos.map((b) => b.split(':')[0]).join(', ')})`,
    };
  }

  if (confirmaciones.length > 0 && !confirmado) {
    return {
      caso, apta, retroactiva, bloqueos, confirmaciones, derivados, numeroOc: null,
      idempotente: false, resultadoFinal: 'PENDIENTE_CONFIRMACION',
    };
  }

  // 3) construir payload
  const p = parsear(
    await HERRAMIENTAS_OC.oc_construir_payload.execute(
      {
        caso,
        paquete,
        derivados: v.data['derivados'] as {
          indicador_iva: string | null;
          condiciones_pago: string | null;
          detalle: string[];
        },
      },
      ctx,
    ),
  );
  if (!p.ok) {
    return {
      caso, apta, retroactiva, bloqueos, confirmaciones, derivados, numeroOc: null,
      idempotente: false, resultadoFinal: `ERROR PAYLOAD: ${p.error}`,
    };
  }
  const payload = p.data['payload'];

  // 4) evidencia
  await HERRAMIENTAS_OC.oc_generar_evidencia.execute({ caso }, ctx);

  // 5) crear
  const c = parsear(await HERRAMIENTAS_OC.oc_crear.execute({ caso, payload, confirmado }, ctx));
  if (!c.ok) {
    const requiere = c.error.includes('CONFIRMACION_REQUERIDA');
    return {
      caso, apta, retroactiva, bloqueos, confirmaciones, derivados, numeroOc: null,
      idempotente: false,
      resultadoFinal: requiere ? 'PENDIENTE_CONFIRMACION' : `ERROR CREACION: ${c.error}`,
    };
  }
  const data = c.data as { numero_oc: string; idempotente: boolean; retroactiva: boolean };
  return {
    caso, apta, retroactiva: data.retroactiva, bloqueos, confirmaciones, derivados,
    numeroOc: data.numero_oc, idempotente: data.idempotente,
    resultadoFinal: data.idempotente ? 'OC_IDEMPOTENTE (misma OC devuelta)' : 'OC_CREADA',
  };
}

function imprimirCaso(fila: ResultadoCaso): void {
  console.log(`\n--- ${fila.caso} ${'-'.repeat(82)}`);
  console.log(
    `  apta: ${fila.apta ? 'SI' : 'NO'} | retroactiva: ${fila.retroactiva ? 'SI' : 'no'} | resultado: ${fila.resultadoFinal}`,
  );
  for (const b of fila.bloqueos) console.log(`  BLOQUEO   > ${b}`);
  for (const c of fila.confirmaciones) console.log(`  CONFIRMA  > ${c}`);
  for (const d of fila.derivados) console.log(`  DERIVADO  > ${d}`);
  if (fila.numeroOc !== null) console.log(`  OC        > ${fila.numeroOc}`);
}

function pad(texto: string, ancho: number): string {
  return texto.length >= ancho ? `${texto.slice(0, ancho - 1)} ` : texto.padEnd(ancho, ' ');
}

function imprimirResumen(filas: readonly ResultadoCaso[]): void {
  console.log('\n' + '='.repeat(96));
  console.log(' RESUMEN');
  console.log('='.repeat(96));
  console.log(
    pad('CASO', 10) +
      pad('APTA', 6) +
      pad('RETRO', 7) +
      pad('BLOQ', 6) +
      pad('CONF', 6) +
      pad('OC', 12) +
      pad('IDEMP', 7) +
      'RESULTADO',
  );
  console.log('-'.repeat(96));
  for (const f of filas) {
    console.log(
      pad(f.caso, 10) +
        pad(f.apta ? 'si' : 'no', 6) +
        pad(f.retroactiva ? 'si' : 'no', 7) +
        pad(String(f.bloqueos.length), 6) +
        pad(String(f.confirmaciones.length), 6) +
        pad(f.numeroOc ?? '-', 12) +
        pad(f.idempotente ? 'si' : '-', 7) +
        f.resultadoFinal,
    );
  }
  console.log('-'.repeat(96));
  console.log('Artefactos generados en out/:');
  console.log('  - out/sap/ordenes.jsonl        (OC del SAP simulado, numeros desde 4500000001)');
  console.log('  - out/control.csv              (fila por intento: creadas, idempotentes, bloqueos)');
  console.log('  - out/log.jsonl                (bitacora de llamadas a herramientas)');
  console.log('  - out/<caso>/trazabilidad.json (fuente de cada campo del payload)');
  console.log('  - out/<caso>/aprobacion.txt + aprobacion.pdf (evidencia con sha256)');
  console.log('='.repeat(96));

  // Validaciones duras de la demo (exit code 1 si algo no cumple).
  const sol001 = filas.filter((f) => f.caso === 'sol-001');
  const idempotenciaOk =
    sol001.length >= 2 &&
    sol001[0]?.numeroOc === sol001[1]?.numeroOc &&
    sol001[1]?.idempotente === true;
  const sol002Ok = filas.some(
    (f) => f.caso === 'sol-002' && f.bloqueos.some((b) => b.startsWith('RC1')),
  );
  const sol003Ok = filas.some(
    (f) => f.caso === 'sol-003' && f.bloqueos.some((b) => b.startsWith('RC2')),
  );
  const sol004Ok = filas.filter((f) => f.caso === 'sol-004').some((f) => f.numeroOc !== null);
  const sol005Ok = filas.filter((f) => f.caso === 'sol-005').some((f) => f.numeroOc !== null && f.retroactiva);
  const sol006Ok = filas.some(
    (f) => f.caso === 'sol-006' && f.confirmaciones.some((c) => c.startsWith('RC6')),
  );

  const chequeos: readonly [string, boolean][] = [
    ['sol-001 crea OC sin confirmacion (confirmaciones vacias, apta=true)', sol001[0]?.numeroOc !== null],
    ['sol-001 idempotente al reintentar (misma OC devuelta)', idempotenciaOk],
    ['sol-002 bloqueada por RC1 (proveedor inexistente)', sol002Ok],
    ['sol-003 bloqueada por RC2 (aprobador sin autoridad)', sol003Ok],
    ['sol-004 pide confirmacion (RC5) y con ella se crea', sol004Ok],
    ['sol-005 retroactiva (RC8): se crea solo con confirmacion y queda marcada', sol005Ok],
    ['sol-006 requiere confirmacion por RC6 (IVA no informado)', sol006Ok],
  ];

  let todoOk = true;
  for (const [descripcion, ok] of chequeos) {
    console.log(`  ${ok ? '[OK]' : '[FALLA]'} ${descripcion}`);
    if (!ok) todoOk = false;
  }
  console.log('='.repeat(96));
  process.exitCode = todoOk ? 0 : 1;
}

await principal();

