/**
 * Pruebas de las herramientas del agente (`src/tools/oc.ts`).
 *
 * Se ejecutan contra el contenedor real (fixtures de `fixtures/reto-03`), con
 * un `dataDir` temporal para que el SAP simulado y la auditoria no contaminen
 * el estado del servidor. Verifica el contrato de cada herramienta:
 *  - nunca lanzan: devuelven `{ok:true,...}` o `{ok:false,codigo,mensaje}`,
 *  - validan la entrada con zod `.strict()` (rechaza campos no declarados),
 *  - el ciclo de tool calling (`ejecutarHerramienta`) despacha por nombre.
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { construirContenedor, type Contenedor } from '../src/composition/container.js';
import type { Config } from '../src/config/env.js';
import {
  TOOLS_OPENAI,
  crearOrdenCompraSap,
  ejecutarHerramienta,
  leerExpedienteSolicitud,
  listarSolicitudes,
  validarMaestrosYControles,
} from '../src/tools/oc.js';

// ---------------------------------------------------------------------------
// Contenedor de pruebas (fixtures reales, datos en directorio temporal)
// ---------------------------------------------------------------------------

function configurarPruebas(dataDir: string): Config {
  return {
    puerto: 0,
    llmBaseUrl: 'https://llm.invalid/v1',
    llmApiKey: null,
    llmModelo: 'modelo-de-prueba',
    fixturesDir: 'fixtures/reto-03',
    dataDir,
    promptPath: 'agent/prompt.md',
    publicDir: 'public',
    maxBodyBytes: 1048576,
    llmTimeoutMs: 1000,
    maxToolIterations: 6,
    entorno: 'test',
  };
}

const dataDir = await mkdtemp(join(tmpdir(), 'agente-oc-tools-'));
const contenedor: Contenedor = construirContenedor({
  dataDir,
  config: configurarPruebas(dataDir),
});

after(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// listar_solicitudes
// ---------------------------------------------------------------------------

test('listar_solicitudes: devuelve la bandeja completa (6 solicitudes) sin cursor', async () => {
  const pagina = await listarSolicitudes(contenedor, {});
  if (!pagina.ok) assert.fail(`listar_solicitudes fallo: ${pagina.mensaje}`);

  assert.equal(pagina.total, 6);
  assert.equal(pagina.items.length, 6);
  assert.equal(pagina.next_cursor, null);
  assert.match(pagina.paginacion, /No hay mas paginas disponibles/);

  const primera = pagina.items[0];
  assert.equal(primera?.solicitud_id, 'sol-001');
  assert.equal(primera?.centro_costo, 'CC-1001');
  assert.equal(primera?.total_estimado_cop, 11900000);
  assert.equal(primera?.tiene_factura_previa, false);

  const sol005 = pagina.items.find((item) => item.solicitud_id === 'sol-005');
  assert.equal(sol005?.tiene_factura_previa, true);
});

test('listar_solicitudes: paginacion por cursor de 4 en 4', async () => {
  const primera = await listarSolicitudes(contenedor, { limit: 4 });
  if (!primera.ok) assert.fail('La primera pagina debio responder ok:true.');
  assert.equal(primera.items.length, 4);
  assert.notEqual(primera.next_cursor, null);
  assert.match(primera.paginacion, /cursor="/);

  const cursor = primera.next_cursor;
  assert.ok(typeof cursor === 'string');

  const segunda = await listarSolicitudes(contenedor, { limit: 4, cursor });
  if (!segunda.ok) assert.fail('La segunda pagina debio responder ok:true.');
  assert.deepEqual(
    segunda.items.map((item) => item.solicitud_id),
    ['sol-005', 'sol-006'],
  );
  assert.equal(segunda.next_cursor, null);
});

test('listar_solicitudes: rechaza entrada invalida (limit fuera de rango y campos extra)', async () => {
  const limiteAlto = await listarSolicitudes(contenedor, { limit: 999 });
  assert.equal(limiteAlto.ok, false);
  if (!limiteAlto.ok) assert.equal(limiteAlto.codigo, 'ENTRADA_INVALIDA');

  const campoExtra = await listarSolicitudes(contenedor, { extra: 1 });
  assert.equal(campoExtra.ok, false);
  if (!campoExtra.ok) assert.equal(campoExtra.codigo, 'ENTRADA_INVALIDA');
});

// ---------------------------------------------------------------------------
// leer_expediente_solicitud
// ---------------------------------------------------------------------------

test('leer_expediente_solicitud: expediente completo de sol-001 sin factura', async () => {
  const expediente = await leerExpedienteSolicitud(contenedor, { solicitud_id: 'sol-001' });
  if (!expediente.ok) assert.fail(`leer_expediente fallo: ${expediente.mensaje}`);

  assert.equal(expediente.solicitud_id, 'sol-001');
  assert.equal(expediente.solicitud.proveedor_nit, '900123456-1');
  assert.equal(expediente.factura, null);
  assert.match(expediente.nota, /NO contiene factura del proveedor/);
  assert.equal(expediente.total_estimado_cop, 11900000);
  assert.equal(expediente.cotizacion?.total_cop, 11900000);
  assert.equal(expediente.aprobacion?.referencia, 'WF-APR-2026-004512');
  assert.deepEqual(expediente.archivos_faltantes, []);
});

test('leer_expediente_solicitud: sol-005 incluye la factura previa (compra retroactiva)', async () => {
  const expediente = await leerExpedienteSolicitud(contenedor, { solicitud_id: 'sol-005' });
  if (!expediente.ok) assert.fail('leer_expediente de sol-005 debio responder ok:true.');

  assert.notEqual(expediente.factura, null);
  assert.equal(expediente.factura?.fecha_emision, '2026-11-11');
  assert.match(expediente.factura?.orden_compra_referencia ?? '', /NO REGISTRADA/);
  assert.match(expediente.nota, /retroactividad/);
});

test('leer_expediente_solicitud: solicitud inexistente devuelve fallo seguro', async () => {
  const expediente = await leerExpedienteSolicitud(contenedor, { solicitud_id: 'sol-999' });
  assert.equal(expediente.ok, false);
  if (!expediente.ok) {
    assert.equal(expediente.codigo, 'SOLICITUD_NO_ENCONTRADA');
    assert.match(expediente.mensaje, /sol-999/);
  }
});

// ---------------------------------------------------------------------------
// validar_maestros_y_controles: matriz de casos del reto
// ---------------------------------------------------------------------------

test('validar_maestros_y_controles: matriz de veredictos sol-001..sol-006', async () => {
  const CASOS = [
    { id: 'sol-001', veredicto: 'LISTO_PARA_OC', fallidos: [] },
    { id: 'sol-002', veredicto: 'LISTO_PARA_OC', fallidos: [] },
    { id: 'sol-003', veredicto: 'RECHAZADO', fallidos: ['C02'] },
    { id: 'sol-004', veredicto: 'ESCALADO', fallidos: ['C06'] },
    { id: 'sol-005', veredicto: 'BLOQUEO_DESVIO_PROCESO', fallidos: ['C09'] },
    { id: 'sol-006', veredicto: 'BLOQUEO_DESVIO_PROCESO', fallidos: ['C09'] },
  ] as const;

  for (const caso of CASOS) {
    const resultado = await validarMaestrosYControles(contenedor, { solicitud_id: caso.id });
    if (!resultado.ok) assert.fail(`La validacion de ${caso.id} debio responder ok:true.`);

    assert.equal(resultado.veredicto, caso.veredicto, `Veredicto inesperado para ${caso.id}`);
    for (const codigo of caso.fallidos) {
      assert.ok(
        resultado.controles_fallidos.includes(codigo),
        `${caso.id} debia fallar el control ${codigo}; fallidos: ${resultado.controles_fallidos.join(',')}`,
      );
    }

    const controlFallidoDetalle = resultado.controles.find(
      (control) => control.estado === 'FALLA',
    );
    if (caso.veredicto !== 'LISTO_PARA_OC') {
      assert.notEqual(controlFallidoDetalle, undefined, `${caso.id} debia tener controles en FALLA.`);
    }
  }
});

test('validar_maestros_y_controles: sol-001 elegible exige confirmacion humana explicita', async () => {
  const resultado = await validarMaestrosYControles(contenedor, { solicitud_id: 'sol-001' });
  if (!resultado.ok) assert.fail('La validacion de sol-001 debio responder ok:true.');

  assert.deepEqual(resultado.controles_fallidos, []);
  assert.equal(resultado.elegible_para_oc, true);
  assert.equal(resultado.requiere_confirmacion_humana, true);
  assert.match(resultado.instruccion, /confirmacion explicita/);
  assert.match(resultado.instruccion, /ANTES de invocar crear_orden_compra_sap/);

  assert.notEqual(resultado.propuesta_oc, null);
  assert.equal(resultado.propuesta_oc?.proveedor_razon_social, 'Suministros Andinos S.A.S.');
  assert.equal(resultado.propuesta_oc?.condicion_pago, 'CP30');
  assert.equal(resultado.totales.total_cop, 11900000);
});

test('validar_maestros_y_controles: caso bloqueado indica que NO se invoque la creacion', async () => {
  const resultado = await validarMaestrosYControles(contenedor, { solicitud_id: 'sol-003' });
  if (!resultado.ok) assert.fail('La validacion de sol-003 debio responder ok:true.');

  assert.equal(resultado.elegible_para_oc, false);
  assert.match(resultado.instruccion, /NO es posible emitir orden de compra/);
  // La propuesta se construye con los maestros aunque el veredicto sea RECHAZADO;
  // lo que no debe ocurrir nunca es la emision (ver tests de crear_orden_compra_sap).
  assert.equal(resultado.propuesta_oc?.proveedor_nit, '900789123-3');
  assert.equal(resultado.propuesta_oc?.total_cop, 4069800);
});

test('validar_maestros_y_controles: solicitud inexistente devuelve fallo seguro', async () => {
  const resultado = await validarMaestrosYControles(contenedor, { solicitud_id: 'sol-999' });
  assert.equal(resultado.ok, false);
  if (!resultado.ok) assert.equal(resultado.codigo, 'SOLICITUD_NO_ENCONTRADA');
});

// ---------------------------------------------------------------------------
// crear_orden_compra_sap: doble candado de confirmacion humana
// ---------------------------------------------------------------------------

test('crear_orden_compra_sap: sin confirmado_por_humano:true no emite y no toca SAP', async () => {
  const conFalse = await crearOrdenCompraSap(contenedor, {
    solicitud_id: 'sol-001',
    confirmado_por_humano: false,
    confirmado_por: 'Agente Autonomo',
  });
  assert.equal(conFalse.ok, false);
  if (!conFalse.ok) assert.equal(conFalse.codigo, 'CONFIRMACION_HUMANA_REQUERIDA');

  const sinCampo = await crearOrdenCompraSap(contenedor, {
    solicitud_id: 'sol-001',
    confirmado_por: 'Agente Autonomo',
  });
  assert.equal(sinCampo.ok, false);
  if (!sinCampo.ok) {
    assert.equal(sinCampo.codigo, 'CONFIRMACION_HUMANA_REQUERIDA');
    assert.match(sinCampo.mensaje, /confirmacion explicita de un humano/);
  }

  assert.equal((await contenedor.ordenes.listar()).length, 0);
});

test('crear_orden_compra_sap: con confirmacion humana emite la OC en SAP simulado', async () => {
  const resultado = await crearOrdenCompraSap(contenedor, {
    solicitud_id: 'sol-001',
    confirmado_por_humano: true,
    confirmado_por: 'Jefa de Compras (UI)',
  });
  if (!resultado.ok) assert.fail(`La emision de sol-001 fallo: ${resultado.mensaje}`);

  assert.match(resultado.numero_oc, /^45000\d{5}$/);
  assert.equal(resultado.solicitud_id, 'sol-001');
  assert.equal(resultado.idempotente, false);
  assert.equal(resultado.total_cop, 11900000);
  assert.equal(resultado.proveedor_razon_social, 'Suministros Andinos S.A.S.');
  assert.equal(resultado.confirmado_por, 'Jefa de Compras (UI)');
  assert.match(resultado.mensaje, /creada en SAP/);

  const orden = (await contenedor.ordenes.listar())[0];
  assert.equal(orden?.numero_oc, resultado.numero_oc);
  assert.equal(orden?.sap.doc_type, 'NB');
  assert.equal(orden?.sap.cost_center, 'CC-1001');
  assert.equal(orden?.sap.pmt_terms, 'CP30');
  assert.equal(orden?.sap.tax_code, 'I1');
  assert.equal(orden?.sap.vendor, '9001234561');
});

test('crear_orden_compra_sap: reintento idempotente devuelve la MISMA orden', async () => {
  const primera = (await contenedor.ordenes.listar())[0];
  assert.ok(primera !== undefined);

  const repetida = await crearOrdenCompraSap(contenedor, {
    solicitud_id: 'sol-001',
    confirmado_por_humano: true,
    confirmado_por: 'Jefa de Compras (UI)',
  });
  if (!repetida.ok) assert.fail('El reintento debio responder ok:true.');

  assert.equal(repetida.idempotente, true);
  assert.equal(repetida.numero_oc, primera.numero_oc);
  assert.equal((await contenedor.ordenes.listar()).length, 1);
  assert.match(repetida.mensaje, /idempotente/);
});

test('crear_orden_compra_sap: sol-003 (proveedor bloqueado) se rechaza pese a la confirmacion', async () => {
  const resultado = await crearOrdenCompraSap(contenedor, {
    solicitud_id: 'sol-003',
    confirmado_por_humano: true,
    confirmado_por: 'Jefa de Compras (UI)',
  });
  assert.equal(resultado.ok, false);
  if (!resultado.ok) {
    assert.equal(resultado.codigo, 'APROBACION_INSUFICIENTE');
    assert.match(resultado.detalle ?? '', /C02/);
  }
  assert.equal((await contenedor.ordenes.listar()).length, 1);
});

test('crear_orden_compra_sap: sol-005 (retroactiva) se rechaza por politica', async () => {
  const resultado = await crearOrdenCompraSap(contenedor, {
    solicitud_id: 'sol-005',
    confirmado_por_humano: true,
    confirmado_por: 'Jefa de Compras (UI)',
  });
  assert.equal(resultado.ok, false);
  if (!resultado.ok) {
    assert.equal(resultado.codigo, 'POLITICA_RETROACTIVA');
    assert.match(resultado.detalle ?? '', /C09/);
  }
  assert.equal((await contenedor.ordenes.listar()).length, 1);
});

// ---------------------------------------------------------------------------
// Despachador y descriptor OpenAI
// ---------------------------------------------------------------------------

test('ejecutarHerramienta: despacha por nombre y rechaza herramientas desconocidas', async () => {
  const leer = (await ejecutarHerramienta(contenedor, 'leer_expediente_solicitud', {
    solicitud_id: 'sol-002',
  })) as { ok: boolean; solicitud_id?: string };
  assert.equal(leer.ok, true);
  assert.equal(leer.solicitud_id, 'sol-002');

  const desconocida = await ejecutarHerramienta(contenedor, 'borrar_base_de_datos', {});
  const fallo = desconocida as { ok: boolean; codigo: string; mensaje: string };
  assert.equal(fallo.ok, false);
  assert.equal(fallo.codigo, 'HERRAMIENTA_DESCONOCIDA');
  assert.match(fallo.mensaje, /crear_orden_compra_sap/);
});

test('TOOLS_OPENAI: cuatro herramientas con el candado de confirmacion humana', () => {
  assert.equal(TOOLS_OPENAI.length, 4);
  assert.deepEqual(
    TOOLS_OPENAI.map((herramienta) => herramienta.function.name),
    [
      'listar_solicitudes',
      'leer_expediente_solicitud',
      'validar_maestros_y_controles',
      'crear_orden_compra_sap',
    ],
  );

  const crear = TOOLS_OPENAI.find(
    (herramienta) => herramienta.function.name === 'crear_orden_compra_sap',
  );
  if (crear === undefined || crear.function.name !== 'crear_orden_compra_sap') {
    assert.fail('crear_orden_compra_sap debe estar declarada en TOOLS_OPENAI.');
  }
  assert.deepEqual(
    [...crear.function.parameters.required],
    ['solicitud_id', 'confirmado_por_humano', 'confirmado_por'],
  );
  assert.deepEqual(crear.function.parameters.properties.confirmado_por_humano.enum, [true]);
  assert.equal(crear.function.parameters.properties.confirmado_por_humano.type, 'boolean');
  assert.match(crear.function.description, /confirmacion/);
});

