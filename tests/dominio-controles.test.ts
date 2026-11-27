/**
 * Pruebas unitarias del motor de controles (dominio puro).
 *
 * `validarSolicitudControles` es una funcion pura: no lee disco ni llama a
 * servicios, por lo que las pruebas construyen expedientes y maestros en
 * memoria (inspirados en los fixtures de `fixtures/reto-03`) y verifican la
 * matriz de controles C01..C10, la precedencia de veredictos y la aritmetica
 * monetaria entera en COP.
 *
 * Ejecucion: `npm test` (node:test via tsx).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { validarSolicitudControles, type EntradaValidacion } from '../src/domain/controles.js';
import { calcularSubtotal, calcularTotales, formatearCop } from '../src/domain/money.js';
import type {
  Aprobacion,
  ArchivoExpediente,
  CentroCosto,
  CodigoControl,
  CondicionPago,
  CotizacionResumen,
  DecisionValidacion,
  Expediente,
  FacturaResumen,
  IndicadorIva,
  MaestrosSap,
  OrdenCompra,
  Proveedor,
  ResultadoControl,
  Solicitud,
} from '../src/domain/types.js';

// ---------------------------------------------------------------------------
// Datos base (equivalentes a los fixtures de sol-001)
// ---------------------------------------------------------------------------

const PROVEEDOR_ACTIVO: Proveedor = {
  nit: '900123456-1',
  razon_social: 'Suministros Andinos S.A.S.',
  estado: 'ACTIVO',
  motivo_bloqueo: null,
  pais: 'CO',
  ciudad: 'Bogota D.C.',
  contacto_comercial: 'comercial@suministrosandinos.com.co',
  condiciones_pago_permitidas: ['CP00', 'CP30'],
  evaluacion_desempeno: 92,
};

const PROVEEDOR_BLOQUEADO: Proveedor = {
  nit: '900789123-3',
  razon_social: 'Papeleria El Progreso S.A.S.',
  estado: 'BLOQUEADO',
  motivo_bloqueo: 'Incumplimiento reiterado de plazos (acta COM-2026-041).',
  pais: 'CO',
  ciudad: 'Medellin',
  contacto_comercial: 'pedidos@elprogreso.com.co',
  condiciones_pago_permitidas: ['CP00'],
  evaluacion_desempeno: 58,
};

const CENTRO_TECNOLOGIA: CentroCosto = {
  codigo: 'CC-1001',
  nombre: 'Tecnologia y Operaciones',
  centro_beneficio: 'CB-1000',
  sociedad: 'PE01',
  lider: {
    documento: '1020456789',
    nombre: 'Laura Marcela Restrepo',
    cargo: 'Jefe de Tecnologia',
    email: 'laura.restrepo@periferia.com.co',
  },
  tope_aprobacion_cop: 20000000,
};

const IVA_19: IndicadorIva = {
  codigo: 'IV19',
  descripcion: 'IVA 19%',
  tarifa: 0.19,
  porcentaje: 19,
  cuenta_contable: '2408050001',
  indicador_sap: 'I1',
  pais: 'CO',
};

const IVA_05: IndicadorIva = {
  codigo: 'IV05',
  descripcion: 'IVA 5%',
  tarifa: 0.05,
  porcentaje: 5,
  cuenta_contable: '2408050002',
  indicador_sap: 'I2',
  pais: 'CO',
};

const CONDICIONES_PAGO: readonly CondicionPago[] = [
  { codigo: 'CP00', descripcion: 'Contado', dias_credito: 0, dias_vencimiento: 0, anticipo_porcentaje: 0 },
  { codigo: 'CP15', descripcion: 'Credito a 15 dias', dias_credito: 15, dias_vencimiento: 15, anticipo_porcentaje: 0 },
  { codigo: 'CP30', descripcion: 'Credito a 30 dias', dias_credito: 30, dias_vencimiento: 30, anticipo_porcentaje: 0 },
];

const SOLICITUD_BASE: Solicitud = {
  solicitud_id: 'sol-001',
  fecha_solicitud: '2026-11-18',
  solicitado_por: {
    documento: '1015447788',
    nombre: 'Andres Felipe Gomez',
    cargo: 'Analista de Infraestructura',
    area: 'Tecnologia',
  },
  centro_costo: 'CC-1001',
  proveedor_nit: '900123456-1',
  moneda: 'COP',
  indicador_iva: 'IV19',
  condicion_pago: 'CP30',
  items: [
    {
      posicion: 10,
      material: 'MAT-MON-4K-27',
      descripcion: 'Monitor 4K 27 pulgadas IPS con altura ajustable',
      cantidad: 10,
      unidad: 'UN',
      valor_unitario_cop: 780000,
    },
    {
      posicion: 20,
      material: 'MAT-DOCK-USBC',
      descripcion: 'Estacion de acople USB-C 100W con salida DisplayPort',
      cantidad: 10,
      unidad: 'UN',
      valor_unitario_cop: 220000,
    },
  ],
  justificacion: 'Renovacion de puestos de trabajo del area de Tecnologia.',
  requiere_entrega_antes_de: '2026-11-30',
};

const APROBACION_BASE: Aprobacion = {
  aprobada_por: {
    documento: '1020456789',
    nombre: 'Laura Marcela Restrepo',
    cargo: 'Jefe de Tecnologia',
  },
  fecha_aprobacion: '2026-11-18',
  monto_aprobado_cop: 11900000,
  medio: 'SAP_WORKFLOW',
  referencia: 'WF-APR-2026-004512',
  centro_costo: 'CC-1001',
  observaciones: 'Aprobado segun disponibilidad presupuestal del rubro 5120-IT-HARDWARE.',
};

const COTIZACION_BASE: CotizacionResumen = {
  numero: 'COT-2026-11842',
  fecha_emision: '2026-11-17',
  validez_dias: 30,
  subtotal_cop: 10000000,
  iva_cop: 1900000,
  total_cop: 11900000,
  crudo: 'COTIZACION No. COT-2026-11842\nSUBTOTAL 10,000,000.00\nIVA 19% 1,900,000.00\nTOTAL A PAGAR 11,900,000.00',
};

/** Factura previa a la solicitud sin OC (caso sol-005 del reto). */
const FACTURA_RETROACTIVA: FacturaResumen = {
  numero: 'FV-2026-0044821',
  fecha_emision: '2026-11-11',
  total_cop: 6426000,
  orden_compra_referencia: 'NO REGISTRADA AL MOMENTO DE LA EMISION',
  crudo: 'FACTURA ELECTRONICA DE VENTA No. FV-2026-0044821 | Orden de compra: NO REGISTRADA AL MOMENTO DE LA EMISION',
};


const MAESTROS_BASE: MaestrosSap = {
  proveedores: [PROVEEDOR_ACTIVO, PROVEEDOR_BLOQUEADO],
  centros_costo: [CENTRO_TECNOLOGIA],
  indicadores_iva: [IVA_19, IVA_05],
  condiciones_pago: [...CONDICIONES_PAGO],
};

// ---------------------------------------------------------------------------
// Constructores (builders) de entrada
// ---------------------------------------------------------------------------

interface AjustesExpediente {
  readonly solicitud?: Partial<Solicitud>;
  readonly aprobacion?: Aprobacion | null;
  readonly cotizacion?: CotizacionResumen | null;
  readonly factura?: FacturaResumen | null;
  readonly archivos_faltantes?: readonly ArchivoExpediente[];
}

function construirExpediente(ajustes: AjustesExpediente = {}): Expediente {
  const solicitud: Solicitud = { ...SOLICITUD_BASE, ...ajustes.solicitud };
  const aprobacion = ajustes.aprobacion === undefined ? APROBACION_BASE : ajustes.aprobacion;
  const cotizacion = ajustes.cotizacion === undefined ? COTIZACION_BASE : ajustes.cotizacion;
  const factura = ajustes.factura === undefined ? null : ajustes.factura;

  const presentes: ArchivoExpediente[] = [
    'correo.json',
    'solicitud.json',
    'cotizacion.txt',
    'aprobacion.json',
  ];
  if (factura !== null) presentes.push('factura.txt');

  return {
    solicitud_id: solicitud.solicitud_id,
    solicitud,
    correo: null,
    cotizacion_resumen: cotizacion,
    aprobacion,
    factura,
    archivos_presentes: presentes,
    archivos_faltantes: ajustes.archivos_faltantes ?? [],
  };
}

function construirMaestros(ajustes: Partial<MaestrosSap> = {}): MaestrosSap {
  return { ...MAESTROS_BASE, ...ajustes };
}

function construirOrdenVigente(): OrdenCompra {
  return {
    numero_oc: '4500000001',
    solicitud_id: 'sol-001',
    estado: 'EMITIDA',
    proveedor_nit: '900123456-1',
    proveedor_razon_social: 'Suministros Andinos S.A.S.',
    centro_costo: 'CC-1001',
    sociedad: 'PE01',
    moneda: 'COP',
    indicador_iva: 'IV19',
    condicion_pago: 'CP30',
    subtotal_cop: 10000000,
    iva_cop: 1900000,
    total_cop: 11900000,
    fecha_emision: '2026-11-18T10:00:00.000Z',
    fecha_documento: '2026-11-18',
    confirmado_por: 'Jefa de Compras (UI)',
    aprobacion_referencia: 'WF-APR-2026-004512',
    clave_idempotencia: 'clave-de-prueba',
    origen: 'AGENTE_CONFIRMADO',
    sap: {
      doc_type: 'NB',
      purch_org: 'PE01',
      purch_group: '001',
      company_code: 'PE01',
      vendor: '9001234561',
      cost_center: 'CC-1001',
      pmt_terms: 'CP30',
      tax_code: 'I1',
      message_id: 'mensaje-1',
    },
    items: [],
  };
}

function validar(
  opciones: {
    expediente?: Expediente;
    maestros?: MaestrosSap;
    ordenVigente?: OrdenCompra | null;
  } = {},
): DecisionValidacion {
  const entrada: EntradaValidacion = {
    expediente: opciones.expediente ?? construirExpediente(),
    maestros: opciones.maestros ?? construirMaestros(),
    ordenVigente: opciones.ordenVigente ?? null,
  };
  return validarSolicitudControles(entrada);
}

function controlPorCodigo(decision: DecisionValidacion, codigo: CodigoControl): ResultadoControl {
  const control = decision.controles.find((item) => item.codigo === codigo);
  assert.ok(control !== undefined, `La decision no incluye el control ${codigo}.`);
  return control;
}

// ---------------------------------------------------------------------------
// Caso feliz y estructura de la decision
// ---------------------------------------------------------------------------

test('caso feliz: LISTO_PARA_OC con los 10 controles en orden C01..C10', () => {
  const decision = validar();

  assert.equal(decision.solicitud_id, 'sol-001');
  assert.equal(decision.veredicto, 'LISTO_PARA_OC');
  assert.equal(decision.elegible_para_oc, true);
  assert.equal(decision.requiere_confirmacion_humana, true);
  assert.equal(decision.escalar_a, 'NO_REQUIERE');
  assert.deepEqual(decision.controles_fallidos, []);
  assert.equal(decision.controles.length, 10);
  assert.deepEqual(
    decision.controles.map((control) => control.codigo),
    ['C01', 'C02', 'C03', 'C04', 'C05', 'C06', 'C07', 'C08', 'C09', 'C10'],
  );

  assert.equal(controlPorCodigo(decision, 'C01').estado, 'OK');
  assert.equal(controlPorCodigo(decision, 'C02').estado, 'OK');
  assert.equal(controlPorCodigo(decision, 'C03').estado, 'OK');
  assert.equal(controlPorCodigo(decision, 'C04').estado, 'OK');
  assert.equal(controlPorCodigo(decision, 'C05').estado, 'OK');
  assert.equal(controlPorCodigo(decision, 'C06').estado, 'OK');
  assert.equal(controlPorCodigo(decision, 'C07').estado, 'OK');
  assert.equal(controlPorCodigo(decision, 'C08').estado, 'OK');
  // Sin factura en el expediente el control de retroactividad no aplica.
  assert.equal(controlPorCodigo(decision, 'C09').estado, 'NO_APLICA');
  assert.equal(controlPorCodigo(decision, 'C10').estado, 'OK');
});

test('caso feliz: propuesta de OC con totales enteros en COP', () => {
  const propuesta = validar().propuesta_oc;
  assert.ok(propuesta !== null);
  assert.equal(propuesta.solicitud_id, 'sol-001');
  assert.equal(propuesta.proveedor_nit, '900123456-1');
  assert.equal(propuesta.proveedor_razon_social, 'Suministros Andinos S.A.S.');
  assert.equal(propuesta.centro_costo, 'CC-1001');
  assert.equal(propuesta.sociedad, 'PE01');
  assert.equal(propuesta.indicador_iva, 'IV19');
  assert.equal(propuesta.tarifa_iva, 0.19);
  assert.equal(propuesta.condicion_pago, 'CP30');
  assert.equal(propuesta.subtotal_cop, 10000000);
  assert.equal(propuesta.iva_cop, 1900000);
  assert.equal(propuesta.total_cop, 11900000);
  assert.equal(propuesta.items.length, 2);
  assert.equal(propuesta.items[0]?.valor_total_cop, 7800000);
});

test('la decision siempre exige confirmacion humana, incluso cuando rechaza', () => {
  const rechazada = validar({
    maestros: construirMaestros({ proveedores: [PROVEEDOR_BLOQUEADO] }),
  });
  assert.equal(rechazada.veredicto, 'RECHAZADO');
  assert.equal(rechazada.requiere_confirmacion_humana, true);
  assert.equal(rechazada.elegible_para_oc, false);
});

// ---------------------------------------------------------------------------
// C01 - Integridad documental
// ---------------------------------------------------------------------------

test('C01: falla cuando falta un documento obligatorio', () => {
  const decision = validar({
    expediente: construirExpediente({ archivos_faltantes: ['cotizacion.txt'] }),
  });

  const control = controlPorCodigo(decision, 'C01');
  assert.equal(control.estado, 'FALLA');
  assert.match(control.detalle, /Faltan documentos obligatorios/);
  assert.match(control.detalle, /cotizacion\.txt/);
  assert.deepEqual(decision.controles_fallidos, ['C01']);
  assert.equal(decision.veredicto, 'RECHAZADO');
});

test('C01: la factura es opcional y su ausencia no genera falla', () => {
  const decision = validar({
    expediente: construirExpediente({ archivos_faltantes: ['factura.txt'] }),
  });
  assert.equal(controlPorCodigo(decision, 'C01').estado, 'OK');
  assert.equal(decision.veredicto, 'LISTO_PARA_OC');
});

// ---------------------------------------------------------------------------
// C02 - Proveedor activo
// ---------------------------------------------------------------------------

test('C02: falla con proveedor BLOQUEADO y el veredicto es RECHAZADO', () => {
  const decision = validar({
    expediente: construirExpediente({
      solicitud: { proveedor_nit: '900789123-3', condicion_pago: 'CP00' },
    }),
  });

  const control = controlPorCodigo(decision, 'C02');
  assert.equal(control.estado, 'FALLA');
  assert.equal(control.severidad, 'BLOQUEANTE');
  assert.match(control.detalle, /BLOQUEADO/);
  assert.match(control.detalle, /COM-2026-041/);
  assert.equal(decision.veredicto, 'RECHAZADO');
  assert.equal(decision.escalar_a, 'NO_REQUIERE');
  assert.ok(decision.controles_fallidos.includes('C02'));
});

test('C02: falla cuando el proveedor no existe en el maestro', () => {
  const decision = validar({ maestros: construirMaestros({ proveedores: [] }) });

  const control = controlPorCodigo(decision, 'C02');
  assert.equal(control.estado, 'FALLA');
  assert.match(control.detalle, /no existe en el maestro/);
  assert.equal(decision.veredicto, 'RECHAZADO');
});

// ---------------------------------------------------------------------------
// C03 - Centro de costo
// ---------------------------------------------------------------------------

test('C03: falla cuando el centro de costo no existe y C06 no aplica', () => {
  const decision = validar({ maestros: construirMaestros({ centros_costo: [] }) });

  assert.equal(controlPorCodigo(decision, 'C03').estado, 'FALLA');
  assert.match(controlPorCodigo(decision, 'C03').detalle, /no existe en el maestro/);
  const tope = controlPorCodigo(decision, 'C06');
  assert.equal(tope.estado, 'NO_APLICA');
  assert.equal(decision.veredicto, 'RECHAZADO');
});

// ---------------------------------------------------------------------------
// C04 - Indicador de IVA
// ---------------------------------------------------------------------------

test('C04: falla cuando el indicador de IVA no existe en el maestro', () => {
  const decision = validar({ maestros: construirMaestros({ indicadores_iva: [] }) });

  const control = controlPorCodigo(decision, 'C04');
  assert.equal(control.estado, 'FALLA');
  assert.match(control.detalle, /no existe en el maestro/);
  assert.ok(decision.controles_fallidos.includes('C04'));
  assert.equal(decision.veredicto, 'RECHAZADO');
});

test('C04: falla cuando el indicador no aplica al pais de la operacion', () => {
  const decision = validar({
    maestros: construirMaestros({ indicadores_iva: [{ ...IVA_19, pais: 'PE' }] }),
  });

  const control = controlPorCodigo(decision, 'C04');
  assert.equal(control.estado, 'FALLA');
  assert.match(control.detalle, /no aplica al pais/);
});

// ---------------------------------------------------------------------------
// C05 - Condicion de pago
// ---------------------------------------------------------------------------

test('C05: falla cuando la condicion de pago no esta habilitada para el proveedor', () => {
  // CP15 existe en el maestro pero Suministros Andinos solo permite CP00/CP30.
  const decision = validar({
    expediente: construirExpediente({ solicitud: { condicion_pago: 'CP15' } }),
  });

  const control = controlPorCodigo(decision, 'C05');
  assert.equal(control.estado, 'FALLA');
  assert.match(control.detalle, /no esta habilitada para Suministros Andinos/);
  assert.match(control.detalle, /CP00, CP30/);
  assert.equal(decision.veredicto, 'RECHAZADO');
});

test('C05: falla cuando la condicion de pago no existe en el maestro', () => {
  const decision = validar({
    expediente: construirExpediente({ solicitud: { condicion_pago: 'CP99' } }),
  });

  const control = controlPorCodigo(decision, 'C05');
  assert.equal(control.estado, 'FALLA');
  assert.match(control.detalle, /no existe en el maestro/);
});

// ---------------------------------------------------------------------------
// C06 - Tope de aprobacion
// ---------------------------------------------------------------------------

test('C06: falla con severidad ESCALAMIENTO cuando el total excede el tope', () => {
  const decision = validar({
    expediente: construirExpediente({
      solicitud: {
        items: [
          {
            posicion: 10,
            material: 'MAT-SRV-INTE',
            descripcion: 'Servicio de integracion y puesta en produccion',
            cantidad: 20,
            unidad: 'UN',
            valor_unitario_cop: 1000000,
          },
        ],
      },
      aprobacion: { ...APROBACION_BASE, monto_aprobado_cop: 24000000 },
      cotizacion: {
        ...COTIZACION_BASE,
        subtotal_cop: 20000000,
        iva_cop: 3800000,
        total_cop: 23800000,
      },
    }),
  });

  const control = controlPorCodigo(decision, 'C06');
  assert.equal(control.estado, 'FALLA');
  assert.equal(control.severidad, 'ESCALAMIENTO');
  assert.match(control.detalle, /excede el tope de 20000000 COP/);
  assert.match(control.detalle, /Requiere aprobacion del nivel superior/);
  assert.deepEqual(decision.controles_fallidos, ['C06']);
  assert.equal(decision.veredicto, 'ESCALADO');
  assert.equal(decision.escalar_a, 'NIVEL_SUPERIOR_CENTRO_COSTO');
  assert.equal(decision.elegible_para_oc, false);
});

test('C06: dentro del tope reporta el disponible', () => {
  const control = controlPorCodigo(validar(), 'C06');
  assert.equal(control.estado, 'OK');
  assert.match(control.detalle, /disponible 8100000 COP/);
});

// ---------------------------------------------------------------------------
// C07 - Aprobacion del lider
// ---------------------------------------------------------------------------

test('C07: falla cuando el aprobador no es el lider vigente del centro', () => {
  const decision = validar({
    expediente: construirExpediente({
      aprobacion: {
        ...APROBACION_BASE,
        aprobada_por: {
          documento: '79456123',
          nombre: 'Carlos Andres Vega',
          cargo: 'Gerente Comercial',
        },
      },
    }),
  });

  const control = controlPorCodigo(decision, 'C07');
  assert.equal(control.estado, 'FALLA');
  assert.match(control.detalle, /no es el lider vigente del centro CC-1001/);
  assert.ok(decision.controles_fallidos.includes('C07'));
});

test('C07: falla cuando la aprobacion referencia otro centro de costo', () => {
  const decision = validar({
    expediente: construirExpediente({
      aprobacion: { ...APROBACION_BASE, centro_costo: 'CC-2001' },
    }),
  });

  const control = controlPorCodigo(decision, 'C07');
  assert.equal(control.estado, 'FALLA');
  assert.match(control.detalle, /referencia el centro CC-2001/);
});

test('C07: falla cuando el monto aprobado es menor al total de la solicitud', () => {
  const decision = validar({
    expediente: construirExpediente({
      aprobacion: { ...APROBACION_BASE, monto_aprobado_cop: 1000000 },
    }),
  });

  const control = controlPorCodigo(decision, 'C07');
  assert.equal(control.estado, 'FALLA');
  assert.match(control.detalle, /menor al total de la solicitud/);
});

test('C07: falla cuando la aprobacion es anterior a la solicitud', () => {
  const decision = validar({
    expediente: construirExpediente({
      aprobacion: { ...APROBACION_BASE, fecha_aprobacion: '2026-11-17' },
    }),
  });

  const control = controlPorCodigo(decision, 'C07');
  assert.equal(control.estado, 'FALLA');
  assert.match(control.detalle, /anterior a la solicitud/);
});

test('C07: falla cuando el expediente no contiene aprobacion', () => {
  const decision = validar({
    expediente: construirExpediente({ aprobacion: null }),
  });

  const control = controlPorCodigo(decision, 'C07');
  assert.equal(control.estado, 'FALLA');
  assert.match(control.detalle, /no contiene el documento de aprobacion/);
});

// ---------------------------------------------------------------------------
// C08 - Consistencia aritmetica
// ---------------------------------------------------------------------------

test('C08: falla cuando el total cotizado difiere del calculado', () => {
  const decision = validar({
    expediente: construirExpediente({
      cotizacion: { ...COTIZACION_BASE, total_cop: 12500000 },
    }),
  });

  const control = controlPorCodigo(decision, 'C08');
  assert.equal(control.estado, 'FALLA');
  assert.match(control.detalle, /Inconsistencia detectada/);
  assert.match(control.detalle, /total 12500000 vs calculado 11900000/);
  assert.ok(decision.controles_fallidos.includes('C08'));
});

test('C08: acepta diferencias dentro de la tolerancia (1000 COP)', () => {
  const decision = validar({
    expediente: construirExpediente({
      cotizacion: { ...COTIZACION_BASE, total_cop: 11900050 },
    }),
  });

  assert.equal(controlPorCodigo(decision, 'C08').estado, 'OK');
  assert.equal(decision.veredicto, 'LISTO_PARA_OC');
});

// ---------------------------------------------------------------------------
// C09 - Politica de no retroactividad
// ---------------------------------------------------------------------------

test('C09: factura previa a la solicitud bloquea con desvio de proceso hacia Compliance', () => {
  const decision = validar({
    expediente: construirExpediente({ factura: FACTURA_RETROACTIVA }),
  });

  const control = controlPorCodigo(decision, 'C09');
  assert.equal(control.estado, 'FALLA');
  assert.equal(control.severidad, 'BLOQUEANTE_POLITICA');
  assert.match(control.detalle, /fue emitida el 2026-11-11, antes de la solicitud \(2026-11-18\)/);
  assert.match(control.detalle, /Compliance/);
  assert.deepEqual(decision.controles_fallidos, ['C09']);
  assert.equal(decision.veredicto, 'BLOQUEO_DESVIO_PROCESO');
  assert.equal(decision.escalar_a, 'COMPLIANCE');
  assert.equal(decision.elegible_para_oc, false);
});

test('C09: falla cuando la factura no referencia una orden de compra previa', () => {
  const decision = validar({
    expediente: construirExpediente({
      factura: {
        ...FACTURA_RETROACTIVA,
        numero: 'FV-2026-0044999',
        fecha_emision: '2026-11-19',
        orden_compra_referencia: null,
      },
    }),
  });

  const control = controlPorCodigo(decision, 'C09');
  assert.equal(control.estado, 'FALLA');
  assert.equal(control.severidad, 'BLOQUEANTE_POLITICA');
  assert.match(control.detalle, /no referencia una orden de compra emitida previamente/);
  assert.equal(decision.veredicto, 'BLOQUEO_DESVIO_PROCESO');
});

test('C09: factura posterior con referencia de OC es conforme', () => {
  const decision = validar({
    expediente: construirExpediente({
      factura: {
        numero: 'FV-2026-0045001',
        fecha_emision: '2026-11-21',
        total_cop: 11900000,
        orden_compra_referencia: '4500000001',
        crudo: 'FACTURA ELECTRONICA DE VENTA No. FV-2026-0045001 | Orden de compra: 4500000001',
      },
    }),
  });

  const control = controlPorCodigo(decision, 'C09');
  assert.equal(control.estado, 'OK');
  assert.match(control.detalle, /referencia la OC 4500000001 y es posterior a la solicitud/);
  assert.equal(decision.veredicto, 'LISTO_PARA_OC');
});

// ---------------------------------------------------------------------------
// C10 - Duplicidad
// ---------------------------------------------------------------------------

test('C10: una OC vigente produce ADVERTENCIA (no bloquea) y anuncia idempotencia', () => {
  const decision = validar({ ordenVigente: construirOrdenVigente() });

  const control = controlPorCodigo(decision, 'C10');
  assert.equal(control.estado, 'ADVERTENCIA');
  assert.match(control.detalle, /4500000001/);
  assert.match(control.detalle, /idempotente/);
  assert.deepEqual(decision.controles_fallidos, []);
  assert.equal(decision.veredicto, 'LISTO_PARA_OC');
});

// ---------------------------------------------------------------------------
// Precedencia de veredictos y aritmetica monetaria
// ---------------------------------------------------------------------------

test('precedencia: el desvio de proceso (C09) gana sobre un fallo bloqueante (C02)', () => {
  const decision = validar({
    expediente: construirExpediente({
      solicitud: { proveedor_nit: '900789123-3', condicion_pago: 'CP00' },
      factura: FACTURA_RETROACTIVA,
    }),
  });

  assert.ok(decision.controles_fallidos.includes('C02'));
  assert.ok(decision.controles_fallidos.includes('C09'));
  assert.equal(decision.veredicto, 'BLOQUEO_DESVIO_PROCESO');
  assert.equal(decision.escalar_a, 'COMPLIANCE');
});

test('money: subtotal entero, IVA redondeado half-up y total consistente', () => {
  assert.equal(calcularSubtotal(SOLICITUD_BASE.items), 10000000);

  const totales = calcularTotales(10000000, 'IV19', 0.19);
  assert.deepEqual(totales, {
    subtotal_cop: 10000000,
    iva_cop: 1900000,
    total_cop: 11900000,
    indicador_iva: 'IV19',
    tarifa_iva: 0.19,
  });

  // 999999 * 0.19 = 189999.81 -> redondeo comercial a 190000.
  const conRedondeo = calcularTotales(999999, 'IV19', 0.19);
  assert.equal(conRedondeo.iva_cop, 190000);
  assert.equal(conRedondeo.total_cop, 1189999);
});

test('money: formato legible de COP con separadores de miles', () => {
  assert.equal(formatearCop(11900000), '$ 11.900.000');
  assert.equal(formatearCop(480000), '$ 480.000');
  assert.equal(formatearCop(-5000), '-$ 5.000');
});




