/**
 * Pruebas del caso de uso de emision (`EmitirOrdenCompra`) y del rechazo
 * (`RegistrarRechazo`).
 *
 * Garantias verificadas:
 *  1. Sin confirmacion humana explicita NO se emite nada (ni SAP ni auditoria).
 *  2. Con confirmacion humana la emision es idempotente: reintentar devuelve la
 *     misma OC sin duplicados ni registros de auditoria extra.
 *  3. La emision revalida los controles: aunque el humano confirme, una
 *     solicitud con controles fallidos no se emite y deja evidencia en auditoria.
 *  4. Todo rechazo humano queda registrado (segregacion de funciones).
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { construirContenedor, type Contenedor } from '../src/composition/container.js';
import type { Config } from '../src/config/env.js';
import { esErrorDominio } from '../src/domain/errors.js';
import { SapSimuladoAdapter } from '../src/infrastructure/sap/sap-simulado.adapter.js';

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

const dataDir = await mkdtemp(join(tmpdir(), 'agente-oc-emision-'));
const contenedor: Contenedor = construirContenedor({
  dataDir,
  config: configurarPruebas(dataDir),
});

after(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1. Bloqueo sin confirmacion humana
// ---------------------------------------------------------------------------

test('sin confirmacion humana la emision se rechaza y no toca SAP ni auditoria', async () => {
  await assert.rejects(
    contenedor.emitirOrdenCompra.ejecutar({
      solicitudId: 'sol-001',
      confirmadoPorHumano: false,
      confirmadoPor: 'Agente Autonomo',
    }),
    (error: unknown) => {
      if (!esErrorDominio(error)) return false;
      assert.equal(error.codigo, 'CONFIRMACION_HUMANA_REQUERIDA');
      assert.match(error.message, /confirmacion explicita de un humano/);
      return true;
    },
  );

  assert.equal((await contenedor.ordenes.listar()).length, 0);
  assert.equal((await contenedor.auditoria.listar()).length, 0);
});

test('sin confirmadoPor legible la emision se rechaza por entrada invalida', async () => {
  await assert.rejects(
    contenedor.emitirOrdenCompra.ejecutar({
      solicitudId: 'sol-001',
      confirmadoPorHumano: true,
      confirmadoPor: '   ',
    }),
    (error: unknown) => {
      if (!esErrorDominio(error)) return false;
      assert.equal(error.codigo, 'ENTRADA_INVALIDA');
      return true;
    },
  );
  assert.equal((await contenedor.ordenes.listar()).length, 0);
});

// ---------------------------------------------------------------------------
// 2. Emision con confirmacion humana
// ---------------------------------------------------------------------------

test('con confirmacion humana emite la OC, audita la decision y actualiza la bandeja', async () => {
  const resultado = await contenedor.emitirOrdenCompra.ejecutar({
    solicitudId: 'sol-001',
    confirmadoPorHumano: true,
    confirmadoPor: 'Jefa de Compras (UI)',
  });

  assert.equal(resultado.idempotente, false);
  assert.equal(resultado.decision.veredicto, 'LISTO_PARA_OC');
  assert.match(resultado.orden.numero_oc, /^45000\d{5}$/);
  assert.equal(resultado.orden.total_cop, 11900000);
  assert.equal(resultado.orden.proveedor_razon_social, 'Suministros Andinos S.A.S.');
  assert.equal(resultado.orden.centro_costo, 'CC-1001');
  assert.equal(resultado.orden.confirmado_por, 'Jefa de Compras (UI)');
  assert.equal(resultado.orden.aprobacion_referencia, 'WF-APR-2026-004512');
  assert.equal(resultado.orden.origen, 'AGENTE_CONFIRMADO');
  assert.equal(resultado.orden.sap.tax_code, 'I1');

  const ordenes = await contenedor.ordenes.listar();
  assert.equal(ordenes.length, 1);

  const decisiones = await contenedor.auditoria.listar();
  assert.equal(decisiones.length, 1);
  const registro = decisiones[0];
  assert.equal(registro?.decision, 'APROBAR');
  assert.equal(registro?.solicitud_id, 'sol-001');
  assert.equal(registro?.numero_oc, resultado.orden.numero_oc);
  assert.equal(registro?.veredicto_al_momento, 'LISTO_PARA_OC');

  const bandeja = await contenedor.listarSolicitudes.ejecutar({});
  const item = bandeja.items.find((entrada) => entrada.solicitud_id === 'sol-001');
  assert.equal(item?.estado_proceso, 'OC_EMITIDA');
});

// ---------------------------------------------------------------------------
// 3. Idempotencia
// ---------------------------------------------------------------------------

test('reemitir la misma solicitud es idempotente: misma OC, sin duplicados ni auditoria extra', async () => {
  const ordenPrevia = await contenedor.ordenes.buscarPorSolicitud('sol-001');
  assert.ok(ordenPrevia !== null);
  const auditoriaPrevia = (await contenedor.auditoria.listar()).length;

  const repetida = await contenedor.emitirOrdenCompra.ejecutar({
    solicitudId: 'sol-001',
    confirmadoPorHumano: true,
    confirmadoPor: 'Jefa de Compras (UI)',
  });

  assert.equal(repetida.idempotente, true);
  assert.equal(repetida.orden.numero_oc, ordenPrevia.numero_oc);
  assert.equal(repetida.orden.clave_idempotencia, ordenPrevia.clave_idempotencia);

  assert.equal((await contenedor.ordenes.listar()).length, 1);
  assert.equal((await contenedor.auditoria.listar()).length, auditoriaPrevia);
});

test('la clave de idempotencia es determinista y sensible a la identidad del documento', () => {
  const base = {
    solicitudId: 'sol-001',
    proveedorNit: '900123456-1',
    totalCop: 11900000,
    fechaDocumento: '2026-11-18',
  };

  const primera = SapSimuladoAdapter.calcularClaveIdempotencia(base);
  const segunda = SapSimuladoAdapter.calcularClaveIdempotencia({ ...base });
  assert.equal(primera, segunda);
  assert.match(primera, /^[a-f0-9]{64}$/);

  const distinta = SapSimuladoAdapter.calcularClaveIdempotencia({ ...base, totalCop: 12000000 });
  assert.notEqual(primera, distinta);
});

// ---------------------------------------------------------------------------
// 4. La emision revalida los controles aunque el humano confirme
// ---------------------------------------------------------------------------

test('sol-003 (proveedor bloqueado): emision rechazada con evidencia en auditoria', async () => {
  await assert.rejects(
    contenedor.emitirOrdenCompra.ejecutar({
      solicitudId: 'sol-003',
      confirmadoPorHumano: true,
      confirmadoPor: 'Jefa de Compras (UI)',
    }),
    (error: unknown) => {
      if (!esErrorDominio(error)) return false;
      assert.equal(error.codigo, 'APROBACION_INSUFICIENTE');
      assert.match(error.detalle ?? '', /C02/);
      return true;
    },
  );

  const decisiones = await contenedor.auditoria.listar();
  const bloqueo = decisiones.find(
    (registro) => registro.solicitud_id === 'sol-003' && registro.decision === 'RECHAZAR',
  );
  assert.ok(bloqueo !== undefined, 'El bloqueo automatico debio quedar en auditoria.');
  assert.match(bloqueo.motivo, /bloqueada automaticamente/);
  assert.equal(bloqueo.numero_oc, null);
});

test('sol-004 (tope excedido): emision rechazada por escalado', async () => {
  await assert.rejects(
    contenedor.emitirOrdenCompra.ejecutar({
      solicitudId: 'sol-004',
      confirmadoPorHumano: true,
      confirmadoPor: 'Jefa de Compras (UI)',
    }),
    (error: unknown) => {
      if (!esErrorDominio(error)) return false;
      assert.equal(error.codigo, 'TOPE_APROBACION_EXCEDIDO');
      assert.match(error.detalle ?? '', /C06/);
      return true;
    },
  );
});

test('sol-005 (compra retroactiva): emision rechazada por politica hacia Compliance', async () => {
  await assert.rejects(
    contenedor.emitirOrdenCompra.ejecutar({
      solicitudId: 'sol-005',
      confirmadoPorHumano: true,
      confirmadoPor: 'Jefa de Compras (UI)',
    }),
    (error: unknown) => {
      if (!esErrorDominio(error)) return false;
      assert.equal(error.codigo, 'POLITICA_RETROACTIVA');
      assert.match(error.detalle ?? '', /C09/);
      return true;
    },
  );
  assert.equal((await contenedor.ordenes.listar()).length, 1);
});

// ---------------------------------------------------------------------------
// 5. Rechazo humano
// ---------------------------------------------------------------------------

test('el rechazo sin confirmacion humana se rechaza; con ella queda en auditoria', async () => {
  await assert.rejects(
    contenedor.registrarRechazo.ejecutar({
      solicitudId: 'sol-003',
      confirmadoPorHumano: false,
      confirmadoPor: 'Jefa de Compras (UI)',
      motivo: 'Fuera de presupuesto del rubro asignado',
    }),
    (error: unknown) => {
      if (!esErrorDominio(error)) return false;
      assert.equal(error.codigo, 'CONFIRMACION_HUMANA_REQUERIDA');
      return true;
    },
  );

  const registro = await contenedor.registrarRechazo.ejecutar({
    solicitudId: 'sol-003',
    confirmadoPorHumano: true,
    confirmadoPor: 'Jefa de Compras (UI)',
    motivo: 'Fuera de presupuesto del rubro asignado',
  });

  assert.equal(registro.decision, 'RECHAZAR');
  assert.equal(registro.solicitud_id, 'sol-003');
  assert.equal(registro.confirmado_por, 'Jefa de Compras (UI)');
  assert.equal(registro.veredicto_al_momento, 'RECHAZADO');
  assert.equal(registro.numero_oc, null);

  const bandeja = await contenedor.listarSolicitudes.ejecutar({});
  const item = bandeja.items.find((entrada) => entrada.solicitud_id === 'sol-003');
  assert.equal(item?.estado_proceso, 'RECHAZADA');
});

// ---------------------------------------------------------------------------
// 6. Validacion de la solicitud inexistente
// ---------------------------------------------------------------------------

test('validar una solicitud inexistente lanza SOLICITUD_NO_ENCONTRADA', async () => {
  await assert.rejects(
    contenedor.validarSolicitud.ejecutar('sol-999'),
    (error: unknown) => {
      if (!esErrorDominio(error)) return false;
      assert.equal(error.codigo, 'SOLICITUD_NO_ENCONTRADA');
      return true;
    },
  );
});

