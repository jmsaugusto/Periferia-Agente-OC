/**
 * Motor de controles de compra (dominio puro).
 *
 * Recibe el expediente y los maestros ya materializados y devuelve una decision
 * auditable. No lee disco, no llama al LLM y no escribe nada: es una funcion
 * pura `(entrada) => DecisionValidacion`, por lo tanto es trivialmente testeable.
 *
 * Precedencia de veredictos:
 *   BLOQUEO_DESVIO_PROCESO > RECHAZADO > ESCALADO > LISTO_PARA_OC
 */

import { calcularLineas, calcularSubtotal, calcularTotales, desviacionRelativa } from './money.js';
import { facturaSinOrdenCompra } from './documentos.js';
import type {
  Aprobacion,
  CentroCosto,
  CodigoControl,
  CondicionPago,
  DecisionValidacion,
  DestinoEscalamiento,
  Expediente,
  IndicadorIva,
  MaestrosSap,
  OrdenCompra,
  PropuestaOrdenCompra,
  Proveedor,
  ResultadoControl,
  TotalesOrden,
  Veredicto,
} from './types.js';

/** Tolerancia de consistencia aritmetica solicitud vs cotizacion. */
const TOLERANCIA_CONSISTENCIA = 0.01;
const TOLERANCIA_PESOS = 1000;

export interface EntradaValidacion {
  readonly expediente: Expediente;
  readonly maestros: MaestrosSap;
  /** OC vigente para la solicitud, si existe (control C10 de duplicidad). */
  readonly ordenVigente: OrdenCompra | null;
}

type Evidencia = ResultadoControl['evidencia'];
type Severidad = ResultadoControl['severidad'];
type Estado = ResultadoControl['estado'];

function resultado(
  codigo: CodigoControl,
  nombre: string,
  estado: Estado,
  severidad: Severidad,
  detalle: string,
  evidencia: Evidencia,
): ResultadoControl {
  return { codigo, nombre, severidad, estado, detalle, evidencia };
}

function controlOk(
  codigo: CodigoControl,
  nombre: string,
  detalle: string,
  evidencia: Evidencia,
  severidad: Severidad = 'BLOQUEANTE',
): ResultadoControl {
  return resultado(codigo, nombre, 'OK', severidad, detalle, evidencia);
}

function controlFalla(
  codigo: CodigoControl,
  nombre: string,
  detalle: string,
  evidencia: Evidencia,
  severidad: Severidad = 'BLOQUEANTE',
): ResultadoControl {
  return resultado(codigo, nombre, 'FALLA', severidad, detalle, evidencia);
}

function controlAdvertencia(
  codigo: CodigoControl,
  nombre: string,
  detalle: string,
  evidencia: Evidencia,
  severidad: Severidad = 'BLOQUEANTE',
): ResultadoControl {
  return resultado(codigo, nombre, 'ADVERTENCIA', severidad, detalle, evidencia);
}

function controlNoAplica(
  codigo: CodigoControl,
  nombre: string,
  detalle: string,
): ResultadoControl {
  return resultado(codigo, nombre, 'NO_APLICA', 'BLOQUEANTE', detalle, {});
}

// ---------------------------------------------------------------------------
// Controles C01 - C05
// ---------------------------------------------------------------------------

/** C01 - Integridad documental del expediente. */
function evaluarIntegridad(expediente: Expediente): ResultadoControl {
  const nombre = 'Integridad documental del expediente';
  const faltantes = expediente.archivos_faltantes.filter((archivo) => archivo !== 'factura.txt');

  if (faltantes.length > 0) {
    return controlFalla(
      'C01',
      nombre,
      `Faltan documentos obligatorios: ${faltantes.join(', ')}.`,
      { archivos_faltantes: faltantes.join(', ') },
    );
  }
  return controlOk(
    'C01',
    nombre,
    'Expediente completo: correo, solicitud, cotizacion y aprobacion.',
    { archivos_presentes: expediente.archivos_presentes.join(', ') },
  );
}

/** C02 - Proveedor existe y no esta bloqueado en el maestro SAP. */
function evaluarProveedor(proveedor: Proveedor | undefined, nit: string): ResultadoControl {
  const nombre = 'Proveedor activo en maestro SAP';
  if (proveedor === undefined) {
    return controlFalla('C02', nombre, `El proveedor ${nit} no existe en el maestro.`, {
      proveedor_nit: nit,
    });
  }
  if (proveedor.estado !== 'ACTIVO') {
    return controlFalla(
      'C02',
      nombre,
      `Proveedor ${proveedor.razon_social} (${nit}) esta ${proveedor.estado}. ${
        proveedor.motivo_bloqueo ?? 'Sin motivo registrado.'
      }`,
      {
        proveedor_nit: nit,
        estado: proveedor.estado,
        motivo_bloqueo: proveedor.motivo_bloqueo,
        evaluacion_desempeno: proveedor.evaluacion_desempeno,
      },
    );
  }
  return controlOk(
    'C02',
    nombre,
    `Proveedor ${proveedor.razon_social} activo (evaluacion ${proveedor.evaluacion_desempeno}/100).`,
    {
      proveedor_nit: nit,
      estado: proveedor.estado,
      evaluacion_desempeno: proveedor.evaluacion_desempeno,
    },
  );
}

/** C03 - El centro de costo existe y tiene lider responsable definido. */
function evaluarCentroCosto(centro: CentroCosto | undefined, codigo: string): ResultadoControl {
  const nombre = 'Centro de costo valido con lider asignado';
  if (centro === undefined) {
    return controlFalla('C03', nombre, `El centro de costo ${codigo} no existe en el maestro.`, {
      centro_costo: codigo,
    });
  }
  return controlOk(
    'C03',
    nombre,
    `Centro de costo ${centro.codigo} - ${centro.nombre}; lider ${centro.lider.nombre}; tope ${centro.tope_aprobacion_cop} COP.`,
    {
      centro_costo: centro.codigo,
      sociedad: centro.sociedad,
      lider_documento: centro.lider.documento,
      tope_aprobacion_cop: centro.tope_aprobacion_cop,
    },
  );
}

/** C04 - Indicador de IVA existe en el maestro y aplica al pais. */
function evaluarIva(iva: IndicadorIva | undefined, codigo: string): ResultadoControl {
  const nombre = 'Indicador de IVA valido';
  if (iva === undefined) {
    return controlFalla('C04', nombre, `El indicador de IVA ${codigo} no existe en el maestro.`, {
      indicador_iva: codigo,
    });
  }
  if (iva.pais !== 'CO') {
    return controlFalla('C04', nombre, `El indicador ${codigo} no aplica al pais de la operacion.`, {
      indicador_iva: codigo,
      pais: iva.pais,
    });
  }
  return controlOk('C04', nombre, `${iva.codigo} - ${iva.descripcion}.`, {
    indicador_iva: iva.codigo,
    tarifa: iva.tarifa,
    cuenta_contable: iva.cuenta_contable,
  });
}

/** C05 - Condicion de pago existe y esta habilitada para el proveedor. */
function evaluarCondicionPago(
  condicion: CondicionPago | undefined,
  proveedor: Proveedor | undefined,
  codigo: string,
): ResultadoControl {
  const nombre = 'Condicion de pago habilitada para el proveedor';
  if (condicion === undefined) {
    return controlFalla('C05', nombre, `La condicion de pago ${codigo} no existe en el maestro.`, {
      condicion_pago: codigo,
    });
  }
  if (proveedor !== undefined && !proveedor.condiciones_pago_permitidas.includes(codigo)) {
    return controlFalla(
      'C05',
      nombre,
      `La condicion ${codigo} no esta habilitada para ${proveedor.razon_social}. Permitidas: ${proveedor.condiciones_pago_permitidas.join(', ')}.`,
      {
        condicion_pago: codigo,
        condiciones_permitidas: proveedor.condiciones_pago_permitidas.join(', '),
      },
    );
  }
  return controlOk('C05', nombre, `${condicion.codigo} - ${condicion.descripcion}.`, {
    condicion_pago: condicion.codigo,
    dias_credito: condicion.dias_credito,
  });
}

// ---------------------------------------------------------------------------
// Controles C06 - C10
// ---------------------------------------------------------------------------

/** C06 - El total con IVA no debe exceder el tope de aprobacion del centro de costo. */
function evaluarTope(centro: CentroCosto | undefined, totalCop: number): ResultadoControl {
  const nombre = 'Tope de aprobacion del centro de costo';
  if (centro === undefined) {
    return controlNoAplica(
      'C06',
      nombre,
      'Sin centro de costo valido no se puede evaluar el tope.',
    );
  }
  const excedente = totalCop - centro.tope_aprobacion_cop;
  if (excedente > 0) {
    return controlFalla(
      'C06',
      nombre,
      `El total ${totalCop} COP excede el tope de ${centro.tope_aprobacion_cop} COP del centro ${centro.codigo} en ${excedente} COP. Requiere aprobacion del nivel superior.`,
      {
        total_cop: totalCop,
        tope_aprobacion_cop: centro.tope_aprobacion_cop,
        excedente_cop: excedente,
        lider_centro_costo: centro.lider.nombre,
      },
      'ESCALAMIENTO',
    );
  }
  return controlOk(
    'C06',
    nombre,
    `Total ${totalCop} COP dentro del tope de ${centro.tope_aprobacion_cop} COP (disponible ${centro.tope_aprobacion_cop - totalCop} COP).`,
    {
      total_cop: totalCop,
      tope_aprobacion_cop: centro.tope_aprobacion_cop,
      disponible_cop: centro.tope_aprobacion_cop - totalCop,
    },
  );
}

/**
 * C07 - Aprobacion valida.
 * Debe aprobar el lider del centro de costo, por un monto >= total y con fecha
 * igual o posterior a la fecha de la solicitud.
 */
function evaluarAprobacion(
  aprobacion: Aprobacion | null,
  centro: CentroCosto | undefined,
  fechaSolicitud: string,
  totalCop: number,
): ResultadoControl {
  const nombre = 'Aprobacion del lider del centro de costo';
  if (aprobacion === null) {
    return controlFalla('C07', nombre, 'El expediente no contiene el documento de aprobacion.', {});
  }

  const problemas: string[] = [];
  if (centro !== undefined && aprobacion.aprobada_por.documento !== centro.lider.documento) {
    problemas.push(
      `el aprobador ${aprobacion.aprobada_por.nombre} (doc ${aprobacion.aprobada_por.documento}) no es el lider vigente del centro ${centro.codigo} (doc ${centro.lider.documento})`,
    );
  }
  if (centro !== undefined && aprobacion.centro_costo !== centro.codigo) {
    problemas.push(
      `la aprobacion referencia el centro ${aprobacion.centro_costo} y la solicitud el ${centro.codigo}`,
    );
  }
  if (aprobacion.monto_aprobado_cop < totalCop) {
    problemas.push(
      `el monto aprobado (${aprobacion.monto_aprobado_cop} COP) es menor al total de la solicitud (${totalCop} COP)`,
    );
  }
  if (aprobacion.fecha_aprobacion < fechaSolicitud) {
    problemas.push(
      `la aprobacion (${aprobacion.fecha_aprobacion}) es anterior a la solicitud (${fechaSolicitud})`,
    );
  }

  if (problemas.length > 0) {
    return controlFalla('C07', nombre, `Aprobacion invalida: ${problemas.join('; ')}.`, {
      aprobador_documento: aprobacion.aprobada_por.documento,
      monto_aprobado_cop: aprobacion.monto_aprobado_cop,
      total_cop: totalCop,
      fecha_aprobacion: aprobacion.fecha_aprobacion,
      fecha_solicitud: fechaSolicitud,
    });
  }
  return controlOk(
    'C07',
    nombre,
    `Aprobado por ${aprobacion.aprobada_por.nombre} (${aprobacion.referencia}) por ${aprobacion.monto_aprobado_cop} COP.`,
    {
      aprobador_documento: aprobacion.aprobada_por.documento,
      monto_aprobado_cop: aprobacion.monto_aprobado_cop,
      referencia: aprobacion.referencia,
      medio: aprobacion.medio,
    },
  );
}

/** C08 - Coherencia aritmetica entre lo solicitado, lo cotizado y lo calculado. */
function evaluarConsistencia(
  expediente: Expediente,
  totales: { subtotal_cop: number; iva_cop: number; total_cop: number },
): ResultadoControl {
  const nombre = 'Consistencia aritmetica solicitud / cotizacion';
  const cotizacion = expediente.cotizacion_resumen;
  if (cotizacion === null) {
    return controlNoAplica('C08', nombre, 'Sin cotizacion legible no es posible conciliar montos.');
  }

  const desviaciones: string[] = [];
  const comparar = (etiqueta: string, esperado: number, declarado: number | null): void => {
    if (declarado === null) {
      desviaciones.push(`${etiqueta} no declarado en la cotizacion`);
      return;
    }
    const diferencia = Math.abs(esperado - declarado);
    if (
      diferencia > TOLERANCIA_PESOS &&
      desviacionRelativa(esperado, declarado) > TOLERANCIA_CONSISTENCIA
    ) {
      desviaciones.push(`${etiqueta} ${declarado} vs calculado ${esperado}`);
    }
  };

  comparar('subtotal', totales.subtotal_cop, cotizacion.subtotal_cop);
  comparar('IVA', totales.iva_cop, cotizacion.iva_cop);
  comparar('total', totales.total_cop, cotizacion.total_cop);

  if (desviaciones.length > 0) {
    return controlFalla('C08', nombre, `Inconsistencia detectada: ${desviaciones.join('; ')}.`, {
      subtotal_calculado: totales.subtotal_cop,
      subtotal_cotizado: cotizacion.subtotal_cop,
      iva_calculado: totales.iva_cop,
      iva_cotizado: cotizacion.iva_cop,
      total_calculado: totales.total_cop,
      total_cotizado: cotizacion.total_cop,
    });
  }
  return controlOk(
    'C08',
    nombre,
    `Montos conciliados: subtotal ${totales.subtotal_cop}, IVA ${totales.iva_cop}, total ${totales.total_cop} COP.`,
    {
      total_calculado: totales.total_cop,
      total_cotizado: cotizacion.total_cop,
      tolerancia_porcentaje: TOLERANCIA_CONSISTENCIA * 100,
    },
  );
}

/**
 * C09 - Politica de no retroactividad.
 * Si existe una factura del proveedor emitida antes de la solicitud (es decir,
 * sin OC previa), el proceso de compra se ejecuto fuera de la politica: no se
 * puede emitir una OC automatica y el caso debe pasar a Compliance.
 */
function evaluarRetroactividad(expediente: Expediente): ResultadoControl {
  const nombre = 'Politica de no retroactividad (factura anterior a la OC)';
  const factura = expediente.factura;
  if (factura === null) {
    return controlNoAplica('C09', nombre, 'El expediente no registra factura del proveedor.');
  }

  const fechaSolicitud = expediente.solicitud.fecha_solicitud;
  const fechaFactura = factura.fecha_emision;
  const evidencia = {
    factura_numero: factura.numero,
    fecha_factura: fechaFactura,
    fecha_solicitud: fechaSolicitud,
    total_factura_cop: factura.total_cop,
    orden_compra_referencia: factura.orden_compra_referencia,
  };

  if (fechaFactura !== null && fechaFactura < fechaSolicitud) {
    return controlFalla(
      'C09',
      nombre,
      `Desvio de proceso: la factura ${factura.numero ?? '(sin numero)'} fue emitida el ${fechaFactura}, antes de la solicitud (${fechaSolicitud}). Requiere regularizacion por Compliance.`,
      evidencia,
      'BLOQUEANTE_POLITICA',
    );
  }

  if (facturaSinOrdenCompra(factura)) {
    return controlFalla(
      'C09',
      nombre,
      `Desvio de proceso: la factura ${factura.numero ?? '(sin numero)'} (${fechaFactura ?? 'fecha desconocida'}) no referencia una orden de compra emitida previamente.`,
      evidencia,
      'BLOQUEANTE_POLITICA',
    );
  }

  return controlOk(
    'C09',
    nombre,
    `Factura ${factura.numero ?? '(sin numero)'} referencia la OC ${factura.orden_compra_referencia} y es posterior a la solicitud.`,
    evidencia,
    'BLOQUEANTE_POLITICA',
  );
}

/** C10 - Duplicidad: una solicitud solo puede tener una OC vigente. */
function evaluarDuplicidad(
  ordenVigente: OrdenCompra | null,
  solicitudId: string,
): ResultadoControl {
  const nombre = 'Unicidad de orden de compra por solicitud';
  if (ordenVigente === null) {
    return controlOk('C10', nombre, 'La solicitud no tiene ordenes de compra vigentes.', {
      solicitud_id: solicitudId,
    });
  }
  return controlAdvertencia(
    'C10',
    nombre,
    `Ya existe la OC ${ordenVigente.numero_oc} (estado ${ordenVigente.estado}) para ${solicitudId}; una nueva emision sera idempotente y devolvera la misma orden.`,
    {
      solicitud_id: solicitudId,
      numero_oc: ordenVigente.numero_oc,
      estado_oc: ordenVigente.estado,
      clave_idempotencia: ordenVigente.clave_idempotencia,
    },
  );
}

// ---------------------------------------------------------------------------
// Composicion de la decision
// ---------------------------------------------------------------------------

function construirPropuesta(
  expediente: Expediente,
  proveedor: Proveedor,
  centro: CentroCosto,
  iva: IndicadorIva,
  condicion: CondicionPago,
  totales: TotalesOrden,
): PropuestaOrdenCompra {
  const solicitud = expediente.solicitud;
  return {
    solicitud_id: solicitud.solicitud_id,
    proveedor_nit: proveedor.nit,
    proveedor_razon_social: proveedor.razon_social,
    centro_costo: centro.codigo,
    centro_costo_nombre: centro.nombre,
    sociedad: centro.sociedad,
    moneda: solicitud.moneda,
    indicador_iva: iva.codigo,
    tarifa_iva: totales.tarifa_iva,
    condicion_pago: condicion.codigo,
    condicion_pago_descripcion: condicion.descripcion,
    subtotal_cop: totales.subtotal_cop,
    iva_cop: totales.iva_cop,
    total_cop: totales.total_cop,
    fecha_documento: solicitud.fecha_solicitud,
    items: calcularLineas(solicitud.items),
  };
}

function resolverVeredicto(controles: readonly ResultadoControl[]): {
  veredicto: Veredicto;
  escalarA: DestinoEscalamiento;
} {
  const fallidos = controles.filter((control) => control.estado === 'FALLA');

  if (fallidos.some((control) => control.severidad === 'BLOQUEANTE_POLITICA')) {
    return { veredicto: 'BLOQUEO_DESVIO_PROCESO', escalarA: 'COMPLIANCE' };
  }
  if (fallidos.some((control) => control.severidad === 'BLOQUEANTE')) {
    return { veredicto: 'RECHAZADO', escalarA: 'NO_REQUIERE' };
  }
  if (fallidos.some((control) => control.severidad === 'ESCALAMIENTO')) {
    return { veredicto: 'ESCALADO', escalarA: 'NIVEL_SUPERIOR_CENTRO_COSTO' };
  }
  return { veredicto: 'LISTO_PARA_OC', escalarA: 'NO_REQUIERE' };
}

function construirResumen(
  veredicto: Veredicto,
  solicitudId: string,
  totalCop: number,
  fallidos: readonly ResultadoControl[],
): string {
  const detalleFallos =
    fallidos.length > 0
      ? ` Controles fallidos: ${fallidos
          .map((control) => `${control.codigo} (${control.nombre})`)
          .join(', ')}.`
      : '';

  switch (veredicto) {
    case 'LISTO_PARA_OC':
      return `${solicitudId} supera todos los controles (total ${totalCop} COP). Requiere confirmacion humana explicita para emitir la OC en SAP.`;
    case 'RECHAZADO':
      return `${solicitudId} no puede generar orden de compra (total ${totalCop} COP).${detalleFallos}`;
    case 'ESCALADO':
      return `${solicitudId} excede la autonomia del centro de costo (total ${totalCop} COP) y requiere aprobacion del nivel superior.${detalleFallos}`;
    case 'BLOQUEO_DESVIO_PROCESO':
      return `${solicitudId} presenta un desvio de proceso (compra retroactiva). Se bloquea la emision automatica y se escala a Compliance.${detalleFallos}`;
    default:
      return `${solicitudId}: validacion finalizada.${detalleFallos}`;
  }
}

/**
 * Valida una solicitud contra los diez controles y devuelve la decision.
 * Funcion pura: misma entrada -> misma salida, sin I/O ni efectos secundarios.
 */
export function validarSolicitudControles(entrada: EntradaValidacion): DecisionValidacion {
  const { expediente, maestros, ordenVigente } = entrada;
  const solicitud = expediente.solicitud;

  const proveedor = maestros.proveedores.find((item) => item.nit === solicitud.proveedor_nit);
  const centro = maestros.centros_costo.find((item) => item.codigo === solicitud.centro_costo);
  const iva = maestros.indicadores_iva.find((item) => item.codigo === solicitud.indicador_iva);
  const condicion = maestros.condiciones_pago.find(
    (item) => item.codigo === solicitud.condicion_pago,
  );

  const subtotal = calcularSubtotal(solicitud.items);
  const tarifa = iva?.tarifa ?? 0;
  const totales: TotalesOrden = calcularTotales(subtotal, solicitud.indicador_iva, tarifa);

  const controles: readonly ResultadoControl[] = [
    evaluarIntegridad(expediente),
    evaluarProveedor(proveedor, solicitud.proveedor_nit),
    evaluarCentroCosto(centro, solicitud.centro_costo),
    evaluarIva(iva, solicitud.indicador_iva),
    evaluarCondicionPago(condicion, proveedor, solicitud.condicion_pago),
    evaluarTope(centro, totales.total_cop),
    evaluarAprobacion(expediente.aprobacion, centro, solicitud.fecha_solicitud, totales.total_cop),
    evaluarConsistencia(expediente, totales),
    evaluarRetroactividad(expediente),
    evaluarDuplicidad(ordenVigente, solicitud.solicitud_id),
  ];

  const { veredicto, escalarA } = resolverVeredicto(controles);
  const fallidos = controles.filter((control) => control.estado === 'FALLA');

  const propuesta =
    proveedor !== undefined && centro !== undefined && iva !== undefined && condicion !== undefined
      ? construirPropuesta(expediente, proveedor, centro, iva, condicion, totales)
      : null;

  return {
    solicitud_id: solicitud.solicitud_id,
    veredicto,
    elegible_para_oc: veredicto === 'LISTO_PARA_OC',
    resumen: construirResumen(veredicto, solicitud.solicitud_id, totales.total_cop, fallidos),
    requiere_confirmacion_humana: true,
    escalar_a: escalarA,
    controles,
    controles_fallidos: fallidos.map((control) => control.codigo),
    totales,
    propuesta_oc: propuesta,
  };
}




