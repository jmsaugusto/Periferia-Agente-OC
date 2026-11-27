/**
 * Demo determinista (sin LLM).
 *
 * Audita los 6 casos sol-001..sol-006 invocando DIRECTAMENTE las herramientas de
 * `src/tools/oc.ts`, de modo que el resultado sea reproducible en cualquier
 * entorno (CI, revision del jurado, sin credenciales de modelo).
 *
 * Verifica ademas la idempotencia: emite dos veces sol-001 y sol-002 y comprueba
 * que la segunda llamada devuelve la MISMA orden sin crear duplicados.
 *
 * Codigo de salida: 0 si todos los casos coinciden con lo esperado, 1 si no.
 * Uso: `npm run demo`
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { construirContenedor, type Contenedor } from './src/composition/container.js';
import { formatearCop } from './src/domain/money.js';
import {
  crearOrdenCompraSap,
  leerExpedienteSolicitud,
  listarSolicitudes,
  validarMaestrosYControles,
  type ResultadoValidar,
} from './src/tools/oc.js';

type VeredictoEsperado = 'LISTO_PARA_OC' | 'RECHAZADO' | 'ESCALADO' | 'BLOQUEO_DESVIO_PROCESO';

interface CasoEsperado {
  readonly solicitudId: string;
  readonly descripcion: string;
  readonly veredicto: VeredictoEsperado;
  readonly controlClave: string | null;
  readonly emiteOc: boolean;
}

const CASOS: readonly CasoEsperado[] = [
  {
    solicitudId: 'sol-001',
    descripcion: 'Compra valida: proveedor activo, dentro de tope, con aprobacion',
    veredicto: 'LISTO_PARA_OC',
    controlClave: null,
    emiteOc: true,
  },
  {
    solicitudId: 'sol-002',
    descripcion: 'Compra valida de mayor valor con aprobacion por correo',
    veredicto: 'LISTO_PARA_OC',
    controlClave: null,
    emiteOc: true,
  },
  {
    solicitudId: 'sol-003',
    descripcion: 'Proveedor BLOQUEADO en el maestro SAP',
    veredicto: 'RECHAZADO',
    controlClave: 'C02',
    emiteOc: false,
  },
  {
    solicitudId: 'sol-004',
    descripcion: 'Monto superior al tope de aprobacion del centro de costo',
    veredicto: 'ESCALADO',
    controlClave: 'C06',
    emiteOc: false,
  },
  {
    solicitudId: 'sol-005',
    descripcion: 'Retroactiva: factura emitida antes de la OC',
    veredicto: 'BLOQUEO_DESVIO_PROCESO',
    controlClave: 'C09',
    emiteOc: false,
  },
  {
    solicitudId: 'sol-006',
    descripcion: 'Retroactiva con IVA 5% (IV05): desvio de proceso',
    veredicto: 'BLOQUEO_DESVIO_PROCESO',
    controlClave: 'C09',
    emiteOc: false,
  },
];

interface FilaResultado {
  readonly solicitud: string;
  readonly proveedor: string;
  readonly centroCosto: string;
  readonly total: string;
  readonly veredicto: string;
  readonly fallidos: string;
  readonly oc: string;
  readonly idempotente: string;
  readonly ok: boolean;
}

const ANCHO = {
  solicitud: 8,
  proveedor: 26,
  centro: 6,
  total: 16,
  veredicto: 22,
  fallidos: 12,
  oc: 11,
  idempotente: 11,
  ok: 5,
} as const;

function pad(texto: string, ancho: number): string {
  if (texto.length === ancho) return texto;
  if (texto.length < ancho) return texto.padEnd(ancho, ' ');
  return `${texto.slice(0, Math.max(ancho - 1, 0))}~`;
}

function separador(): string {
  return [
    '-'.repeat(ANCHO.solicitud),
    '-'.repeat(ANCHO.proveedor),
    '-'.repeat(ANCHO.centro),
    '-'.repeat(ANCHO.total),
    '-'.repeat(ANCHO.veredicto),
    '-'.repeat(ANCHO.fallidos),
    '-'.repeat(ANCHO.oc),
    '-'.repeat(ANCHO.idempotente),
    '-'.repeat(ANCHO.ok),
  ].join('-+-');
}

function encabezado(): string {
  return [
    pad('SOLICITUD', ANCHO.solicitud),
    pad('PROVEEDOR', ANCHO.proveedor),
    pad('CC', ANCHO.centro),
    pad('TOTAL COP', ANCHO.total),
    pad('VEREDICTO', ANCHO.veredicto),
    pad('FALLIDOS', ANCHO.fallidos),
    pad('OC', ANCHO.oc),
    pad('IDEMPOTENTE', ANCHO.idempotente),
    pad('OK', ANCHO.ok),
  ].join(' | ');
}

type ValidacionExitosa = Extract<ResultadoValidar, { ok: true }>;

async function auditarCaso(contenedor: Contenedor, caso: CasoEsperado): Promise<FilaResultado> {
  // Paso 1: leer el expediente (verifica la herramienta de lectura).
  const expediente = await leerExpedienteSolicitud(contenedor, {
    solicitud_id: caso.solicitudId,
  });
  if (!expediente.ok) {
    return {
      solicitud: caso.solicitudId,
      proveedor: '(no leible)',
      centroCosto: '-',
      total: '-',
      veredicto: expediente.codigo,
      fallidos: '-',
      oc: '-',
      idempotente: '-',
      ok: false,
    };
  }

  // Paso 2: ejecutar los controles deterministas.
  const validacion = await validarMaestrosYControles(contenedor, {
    solicitud_id: caso.solicitudId,
  });
  if (!validacion.ok) {
    return {
      solicitud: caso.solicitudId,
      proveedor: '(error de validacion)',
      centroCosto: '-',
      total: '-',
      veredicto: validacion.codigo,
      fallidos: '-',
      oc: '-',
      idempotente: '-',
      ok: false,
    };
  }

  // Paso 3: emision condicionada al escenario esperado.
  let oc = '-';
  let idempotente = '-';
  let emisionCoherente = true;

  if (caso.emiteOc) {
    const primera = await crearOrdenCompraSap(contenedor, {
      solicitud_id: caso.solicitudId,
      confirmado_por_humano: true,
      confirmado_por: 'Auditor Demo',
    });
    const segunda = await crearOrdenCompraSap(contenedor, {
      solicitud_id: caso.solicitudId,
      confirmado_por_humano: true,
      confirmado_por: 'Auditor Demo',
    });

    if (primera.ok && segunda.ok) {
      const mismaOrden = primera.numero_oc === segunda.numero_oc;
      emisionCoherente = mismaOrden && primera.idempotente === false && segunda.idempotente;
      oc = primera.numero_oc;
      idempotente = segunda.idempotente ? 'si' : 'no';
    } else {
      emisionCoherente = false;
      oc = primera.ok ? primera.numero_oc : `!${primera.codigo}`;
    }
  } else {
    const intento = await crearOrdenCompraSap(contenedor, {
      solicitud_id: caso.solicitudId,
      confirmado_por_humano: true,
      confirmado_por: 'Auditor Demo',
    });
    emisionCoherente = intento.ok === false;
    oc = intento.ok ? `!!${intento.numero_oc}` : 'bloqueada';
  }

  const veredictoCorrecto = validacion.veredicto === caso.veredicto;
  const controlCorrecto =
    caso.controlClave === null || validacion.controles_fallidos.includes(caso.controlClave);
  const ok = veredictoCorrecto && controlCorrecto && emisionCoherente;

  return {
    solicitud: caso.solicitudId,
    proveedor: validacion.propuesta_oc?.proveedor_nit ?? expediente.solicitud.proveedor_nit,
    centroCosto: expediente.solicitud.centro_costo,
    total: formatearCop(validacion.totales.total_cop),
    veredicto: validacion.veredicto,
    fallidos: validacion.controles_fallidos.join(',') || 'ninguno',
    oc,
    idempotente,
    ok,
  };
}

function imprimirTabla(filas: readonly FilaResultado[]): void {
  console.log('');
  console.log(encabezado());
  console.log(separador());
  for (const fila of filas) {
    console.log(
      [
        pad(fila.solicitud, ANCHO.solicitud),
        pad(fila.proveedor, ANCHO.proveedor),
        pad(fila.centroCosto, ANCHO.centro),
        pad(fila.total, ANCHO.total),
        pad(fila.veredicto, ANCHO.veredicto),
        pad(fila.fallidos, ANCHO.fallidos),
        pad(fila.oc, ANCHO.oc),
        pad(fila.idempotente, ANCHO.idempotente),
        pad(fila.ok ? 'OK' : 'FALLA', ANCHO.ok),
      ].join(' | '),
    );
  }
  console.log(separador());
}

function imprimirDetalle(validaciones: readonly { caso: CasoEsperado; validacion: ValidacionExitosa }[]): void {
  console.log('\nDETALLE DE CONTROLES');
  console.log('='.repeat(110));
  for (const { caso, validacion } of validaciones) {
    console.log(`\n${caso.solicitudId} - ${caso.descripcion}`);
    console.log(`  Veredicto   : ${validacion.veredicto} (escalar a: ${validacion.escalar_a})`);
    console.log(
      `  Totales     : subtotal ${formatearCop(validacion.totales.subtotal_cop)} | ${validacion.totales.indicador_iva} ${formatearCop(validacion.totales.iva_cop)} | total ${formatearCop(validacion.totales.total_cop)}`,
    );
    if (validacion.propuesta_oc !== null) {
      console.log(
        `  Proveedor   : ${validacion.propuesta_oc.proveedor_razon_social} (${validacion.propuesta_oc.condicion_pago})`,
      );
      console.log(
        `  Centro costo: ${validacion.propuesta_oc.centro_costo} - ${validacion.propuesta_oc.centro_costo_nombre}`,
      );
    }
    const fallidos = validacion.controles.filter((control) => control.estado === 'FALLA');
    if (fallidos.length === 0) {
      console.log('  Controles   : ninguno en estado FALLA');
    } else {
      for (const control of fallidos) {
        console.log(`  [FALLA] ${control.codigo} ${control.nombre}: ${control.detalle}`);
      }
    }
  }
  console.log('');
}

async function principal(): Promise<void> {
  console.log('='.repeat(110));
  console.log(' AUDITORIA DETERMINISTA - Agente Conversacional de Ordenes de Compra (SAP simulado)');
  console.log(' Reto 3 | sin LLM | invocacion directa de src/tools/oc.ts');
  console.log('='.repeat(110));

  // Directorio temporal: el demo no contamina data/ ni el estado del servidor.
  const dataTemporal = await mkdtemp(join(tmpdir(), 'agente-oc-demo-'));
  const contenedor = construirContenedor({ dataDir: dataTemporal });

  const filas: FilaResultado[] = [];
  const validaciones: { caso: CasoEsperado; validacion: ValidacionExitosa }[] = [];

  try {
    // Verificacion del listado con paginacion por cursor.
    const primeraPagina = await listarSolicitudes(contenedor, { limit: 4 });
    if (primeraPagina.ok) {
      console.log(
        `\nBandeja: ${primeraPagina.total} solicitudes | pagina de ${primeraPagina.items.length} | next_cursor: ${primeraPagina.next_cursor ?? 'null'}`,
      );
      if (primeraPagina.next_cursor !== null) {
        const segundaPagina = await listarSolicitudes(contenedor, {
          limit: 4,
          cursor: primeraPagina.next_cursor,
        });
        if (segundaPagina.ok) {
          console.log(
            `Bandeja pagina 2: ${segundaPagina.items.length} solicitudes -> ${segundaPagina.items
              .map((item) => item.solicitud_id)
              .join(', ')}`,
          );
        }
      }
    }

    for (const caso of CASOS) {
      const validacion = await validarMaestrosYControles(contenedor, {
        solicitud_id: caso.solicitudId,
      });
      if (validacion.ok) validaciones.push({ caso, validacion });
      filas.push(await auditarCaso(contenedor, caso));
    }

    imprimirTabla(filas);
    imprimirDetalle(validaciones);

    const fallas = filas.filter((fila) => !fila.ok);
    const emitidas = filas.filter((fila) => fila.oc !== '-' && fila.oc !== 'bloqueada');

    console.log('RESUMEN');
    console.log('-'.repeat(110));
    console.log(`  Casos auditados           : ${filas.length}`);
    console.log(`  Casos conformes           : ${filas.length - fallas.length}`);
    console.log(`  Casos con discrepancia    : ${fallas.length}`);
    console.log(
      `  Ordenes de compra emitidas: ${emitidas.length} (${emitidas.map((f) => `${f.solicitud}=${f.oc}`).join(', ') || 'ninguna'})`,
    );
    console.log(`  Emisiones bloqueadas      : ${filas.filter((f) => f.oc === 'bloqueada').length}`);
    console.log(`  Directorio de datos       : ${dataTemporal}`);
    console.log('-'.repeat(110));

    if (fallas.length > 0) {
      console.log('\nCasos con discrepancia respecto a lo esperado:');
      for (const fila of fallas) {
        console.log(`  - ${fila.solicitud}: ${fila.veredicto} / oc=${fila.oc}`);
      }
      process.exitCode = 1;
    } else {
      console.log('\nTodos los casos se comportaron segun la matriz de controles esperada.');
      process.exitCode = 0;
    }
  } finally {
    await rm(dataTemporal, { recursive: true, force: true });
  }
}

await principal();


