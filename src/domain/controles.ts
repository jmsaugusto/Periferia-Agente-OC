/**
 * Motor de reglas de control RC1–RC10 (dominio puro, PRD 7.3).
 *
 * Recibe el paquete normalizado (7.2) y los maestros ya materializados y
 * devuelve un `ResultadoValidacion` auditable. No lee disco, no llama al LLM y
 * no escribe nada: es una funcion pura `(paquete, maestros) => resultado`.
 *
 * Semantica:
 *  - `bloqueos` impiden crear la OC (apta = false).
 *  - `confirmaciones` la permiten solo con confirmacion humana explicita.
 *  - `derivados` son valores completados desde maestros y deben informarse.
 */

import type {
  AprobacionInfo,
  Bloqueo,
  CentroCostoMaestro,
  CodigoRegla,
  Confirmacion,
  Cotizacion,
  EstadoRegla,
  Maestros,
  Paquete,
  ProveedorMaestro,
  ReglaResultado,
  ResultadoValidacion,
} from './types.js';

/** Tolerancia relativa de la regla RC5 (2 %). */
export const TOLERANCIA_COTIZACION = 0.02;
/** Tolerancia absoluta de la regla RC10 (1 unidad monetaria). */
export const TOLERANCIA_ARITMETICA = 1;

const NOMBRES: Readonly<Record<CodigoRegla, string>> = {
  RC1: 'Proveedor activo en maestro',
  RC2: 'Aprobacion del lider del centro de costo',
  RC3: 'Tope de aprobacion del aprobador',
  RC4: 'Subarea pertenece al centro de costo',
  RC5: 'Cotizacion conciliada con la solicitud (±2 %)',
  RC6: 'Indicador de IVA informado',
  RC7: 'Condiciones de pago informadas',
  RC8: 'Retroactividad (factura previa a la solicitud)',
  RC9: 'Fecha de aprobacion posterior o igual a la solicitud',
  RC10: 'Consistencia aritmetica cantidad × unitario = total (±1)',
};

interface Acumulador {
  bloqueos: Bloqueo[];
  confirmaciones: Confirmacion[];
  reglas: ReglaResultado[];
  derivados: { indicador_iva: string | null; condiciones_pago: string | null; detalle: string[] };
  retroactiva: boolean;
}

function resultado(
  codigo: CodigoRegla,
  estado: EstadoRegla,
  detalle: string,
  evidencia: ReglaResultado['evidencia'] = {},
): ReglaResultado {
  return { codigo, nombre: NOMBRES[codigo], estado, detalle, evidencia };
}

function bloqueo(
  entrada: Acumulador,
  codigo: CodigoRegla,
  razon: string,
  accion: string,
  evidencia: ReglaResultado['evidencia'],
): void {
  entrada.bloqueos.push({ codigo, razon, accion_sugerida: accion });
  entrada.reglas.push(resultado(codigo, 'BLOQUEO', razon, evidencia));
}

function confirmar(
  entrada: Acumulador,
  codigo: CodigoRegla,
  pregunta: string,
  detalle: string,
  evidencia: ReglaResultado['evidencia'],
): void {
  entrada.confirmaciones.push({ codigo, pregunta, detalle });
  entrada.reglas.push(resultado(codigo, 'CONFIRMACION', detalle, evidencia));
}

function normalizar(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Normaliza NIT: conserva digitos y guion; ignora puntos y espacios. */
function normalizarNit(nit: string): string {
  return nit.replace(/[\s.]/g, '').trim();
}

/** Extrae la fecha YYYY-MM-DD de una cadena ISO o de texto libre. */
function extraerFecha(valor: string): string | null {
  const coincidencia = /(\d{4})-(\d{2})-(\d{2})/.exec(valor);
  return coincidencia === null ? null : coincidencia[0];
}

// ---------------------------------------------------------------------------
// RC1 a RC4 (bloqueos)
// ---------------------------------------------------------------------------

function evaluarProveedor(
  entrada: Acumulador,
  paquete: Paquete,
  maestros: Maestros,
): ProveedorMaestro | null {
  const solicitud = paquete.solicitud;
  const nitSolicitud = solicitud.proveedor_nit !== undefined ? normalizarNit(solicitud.proveedor_nit) : null;

  let hallado: ProveedorMaestro | undefined;
  if (nitSolicitud !== null) {
    hallado = maestros.proveedores.find((p) => normalizarNit(p.nit) === nitSolicitud);
  }
  if (hallado === undefined) {
    hallado = maestros.proveedores.find((p) => normalizar(p.nombre) === normalizar(solicitud.proveedor_nombre));
  }

  if (hallado === undefined) {
    bloqueo(
      entrada,
      'RC1',
      `El proveedor "${solicitud.proveedor_nombre}"${
        nitSolicitud !== null ? ` (NIT ${solicitud.proveedor_nit})` : ''
      } no existe en el maestro de proveedores.`,
      'Solicitar alta del proveedor en el maestro SAP o corregir el nombre/NIT en la solicitud.',
      { proveedor_nombre: solicitud.proveedor_nombre, proveedor_nit: nitSolicitud },
    );
    return null;
  }

  if (!hallado.activo) {
    bloqueo(
      entrada,
      'RC1',
      `El proveedor ${hallado.nombre} (NIT ${hallado.nit}) esta inactivo en el maestro.`,
      'Solicitar la reactivacion del proveedor en el maestro SAP antes de emitir la OC.',
      { codigo_sap: hallado.codigo_sap, nit: hallado.nit, activo: false },
    );
    return null;
  }

  entrada.reglas.push(
    resultado('RC1', 'OK', `Proveedor ${hallado.nombre} (codigo SAP ${hallado.codigo_sap}) activo.`, {
      codigo_sap: hallado.codigo_sap,
      nit: hallado.nit,
    }),
  );
  return hallado;
}

function buscarAprobador(
  centro: CentroCostoMaestro,
  aprobacion: AprobacionInfo,
): { aprobador: CentroCostoMaestro['aprobadores'][number]; motivo: string } | null {
  const de = normalizar(aprobacion.de);
  const directo = centro.aprobadores.find((aprobador) => normalizar(aprobador.email) === de);
  if (directo !== undefined) return { aprobador: directo, motivo: 'coincidencia directa del remitente' };

  const sinAlias = centro.aprobadores.find((aprobador) => {
    const local = normalizar(aprobador.email).split('@')[0] ?? '';
    return local.length > 0 && de.startsWith(local);
  });
  if (sinAlias !== undefined) {
    return { aprobador: sinAlias, motivo: 'el remitente coincide con un aprobador del centro' };
  }
  return null;
}

function evaluarAprobacion(
  entrada: Acumulador,
  paquete: Paquete,
  maestros: Maestros,
): CentroCostoMaestro | null {
  const aprobacion = paquete.aprobacion;
  const solicitud = paquete.solicitud;
  const centro = maestros.centros_costo.find((c) => c.centro_costo === solicitud.centro_costo);

  if (centro === undefined) {
    bloqueo(
      entrada,
      'RC2',
      `El centro de costo ${solicitud.centro_costo} no existe en el maestro.`,
      'Corregir el centro de costo en la solicitud.',
      { centro_costo: solicitud.centro_costo },
    );
    return null;
  }

  if (aprobacion === null) {
    bloqueo(
      entrada,
      'RC2',
      'El paquete no contiene el correo de aprobacion del lider.',
      'Solicitar al solicitante el correo de aprobacion del lider del centro.',
      { centro_costo: centro.centro_costo },
    );
    return centro;
  }

  if (!aprobacion.aprobado) {
    bloqueo(
      entrada,
      'RC2',
      'El correo de aprobacion no contiene la palabra "Aprobado".',
      'Solicitar al lider una respuesta explicita de aprobacion.',
      { de: aprobacion.de, asunto: aprobacion.asunto },
    );
    return centro;
  }

  const coincidencia = buscarAprobador(centro, aprobacion);
  if (coincidencia === null) {
    bloqueo(
      entrada,
      'RC2',
      `El remitente ${aprobacion.de} no esta listado como aprobador del centro ${centro.centro_costo}.`,
      `Solicitar la aprobacion de: ${centro.aprobadores.map((a) => a.email).join(', ')}.`,
      { centro_costo: centro.centro_costo, aprobador_remitente: aprobacion.de },
    );
    return centro;
  }

  entrada.reglas.push(
    resultado(
      'RC2',
      'OK',
      `Aprobado por ${coincidencia.aprobador.nombre} (${coincidencia.aprobador.email}), ${coincidencia.motivo}.`,
      {
        centro_costo: centro.centro_costo,
        aprobador: coincidencia.aprobador.email,
        tope: coincidencia.aprobador.tope,
      },
    ),
  );
  return centro;
}

function evaluarTope(entrada: Acumulador, paquete: Paquete, centro: CentroCostoMaestro | null): void {
  if (centro === null) return; // RC2 ya bloqueo; no duplicar ruido.
  const aprobacion = paquete.aprobacion;
  if (aprobacion === null) return; // ya bloqueado por RC2.

  const coincidencia = buscarAprobador(centro, aprobacion);
  if (coincidencia === null) return; // ya bloqueado por RC2.

  const total = paquete.solicitud.valor_total;
  if (total > coincidencia.aprobador.tope) {
    bloqueo(
      entrada,
      'RC3',
      `El valor total ${total} excede el tope de ${coincidencia.aprobador.tope} del aprobador ${coincidencia.aprobador.email} para el centro ${centro.centro_costo}.`,
      'Solicitar aprobacion de un aprobador con tope superior (o escalar a la direccion).',
      { total, tope: coincidencia.aprobador.tope, aprobador: coincidencia.aprobador.email },
    );
    return;
  }

  entrada.reglas.push(
    resultado('RC3', 'OK', `Valor ${total} dentro del tope ${coincidencia.aprobador.tope} del aprobador.`, {
      total,
      tope: coincidencia.aprobador.tope,
      disponible: coincidencia.aprobador.tope - total,
    }),
  );
}

function evaluarSubarea(entrada: Acumulador, paquete: Paquete, centro: CentroCostoMaestro | null): void {
  if (centro === null) return; // RC2 ya reporto el centro inexistente.
  const subarea = paquete.solicitud.subarea;
  const existe = centro.subareas.some((s) => normalizar(s) === normalizar(subarea));
  if (!existe) {
    bloqueo(
      entrada,
      'RC4',
      `La subarea "${subarea}" no pertenece al centro ${centro.centro_costo} (subareas: ${centro.subareas.join(', ')}).`,
      'Corregir la subarea en la solicitud o registrarla en el maestro del centro.',
      { subarea, centro_costo: centro.centro_costo, subareas_validas: centro.subareas.join(', ') },
    );
    return;
  }
  entrada.reglas.push(
    resultado('RC4', 'OK', `La subarea "${subarea}" pertenece al centro ${centro.centro_costo}.`, {
      subarea,
      centro_costo: centro.centro_costo,
    }),
  );
}

// ---------------------------------------------------------------------------
// RC5 a RC7 (cotizacion, IVA y condiciones de pago)
// ---------------------------------------------------------------------------

function evaluarCotizacion(entrada: Acumulador, paquete: Paquete): void {
  const cotizacion: Cotizacion | null = paquete.cotizacion;
  const total = paquete.solicitud.valor_total;

  if (cotizacion === null) {
    confirmar(
      entrada,
      'RC5',
      'No hay cotizacion en el paquete: ¿confirma crear la OC sin cotizacion?',
      `La solicitud ${paquete.solicitud.solicitud_id} no adjunta cotizacion del proveedor.`,
      { cotizacion: null },
    );
    return;
  }

  const desviacion = Math.abs(cotizacion.total - total);
  const relativa = total > 0 ? desviacion / total : Number.POSITIVE_INFINITY;
  if (relativa > TOLERANCIA_COTIZACION) {
    confirmar(
      entrada,
      'RC5',
      `La cotizacion (${cotizacion.total}) difiere de la solicitud (${total}) en mas del 2 %: ¿confirma continuar con el valor de la solicitud?`,
      `Solicitud ${total} vs cotizacion ${cotizacion.total} (desviacion ${(relativa * 100).toFixed(2)} %).`,
      { total_solicitud: total, total_cotizacion: cotizacion.total, desviacion_relativa: Number(relativa.toFixed(4)) },
    );
    return;
  }

  entrada.reglas.push(
    resultado('RC5', 'OK', `Cotizacion ${cotizacion.total} conciliada con la solicitud ${total} (±2 %).`, {
      total_solicitud: total,
      total_cotizacion: cotizacion.total,
    }),
  );
}

function derivarIva(
  entrada: Acumulador,
  paquete: Paquete,
  maestros: Maestros,
  proveedor: ProveedorMaestro | null,
): string | null {
  const informado = paquete.solicitud.indicador_iva;

  if (informado !== undefined && informado.trim().length > 0) {
    const existe = maestros.indicadores_iva.some((i) => i.codigo === informado);
    entrada.reglas.push(
      resultado(
        'RC6',
        'OK',
        existe
          ? `Indicador de IVA ${informado} informado en la solicitud y presente en el maestro.`
          : `Indicador de IVA ${informado} informado en la solicitud (no verificado contra el maestro).`,
        { indicador_iva: informado, origen: 'solicitud' },
      ),
    );
    return null;
  }

  const codigo = proveedor?.indicador_iva_default ?? null;
  if (codigo === null) {
    confirmar(
      entrada,
      'RC6',
      'El indicador de IVA no esta informado y el proveedor no tiene valor por defecto: ¿cual se debe usar?',
      'No es posible derivar el indicador de IVA desde el maestro.',
      { indicador_iva: null },
    );
    return null;
  }

  entrada.derivados.indicador_iva = codigo;
  entrada.derivados.detalle.push(
    `indicador_iva = ${codigo} (derivado de ${proveedor?.nombre ?? 'maestro de proveedores'}).`,
  );
  confirmar(
    entrada,
    'RC6',
    `El indicador de IVA no esta informado: se usara el del proveedor (${codigo}). ¿Confirma?`,
    `Derivado desde indicador_iva_default del proveedor ${proveedor?.nombre ?? '(desconocido)'}.`,
    { indicador_iva: codigo, origen: 'derivado_proveedor' },
  );
  return codigo;
}

function derivarCondicionesPago(
  entrada: Acumulador,
  paquete: Paquete,
  proveedor: ProveedorMaestro | null,
): string | null {
  const informado = paquete.solicitud.condiciones_pago;

  if (informado !== undefined && informado.trim().length > 0) {
    entrada.reglas.push(
      resultado('RC7', 'OK', `Condiciones de pago ${informado} informadas en la solicitud.`, {
        condiciones_pago: informado,
        origen: 'solicitud',
      }),
    );
    return null;
  }

  const codigo = proveedor?.condiciones_pago_default ?? null;
  if (codigo === null) {
    confirmar(
      entrada,
      'RC7',
      'Las condiciones de pago no estan informadas y el proveedor no tiene valor por defecto: ¿cuales se deben usar?',
      'No es posible derivar las condiciones de pago desde el maestro.',
      { condiciones_pago: null },
    );
    return null;
  }

  entrada.derivados.condiciones_pago = codigo;
  entrada.derivados.detalle.push(
    `condiciones_pago = ${codigo} (derivado de ${proveedor?.nombre ?? 'maestro de proveedores'}).`,
  );
  entrada.reglas.push(
    resultado('RC7', 'DERIVADO', `Condiciones de pago derivadas del proveedor: ${codigo} (solo se informa).`, {
      condiciones_pago: codigo,
      origen: 'derivado_proveedor',
    }),
  );
  return codigo;
}

// ---------------------------------------------------------------------------
// RC8 a RC10 (retroactividad, fechas y aritmetica)
// ---------------------------------------------------------------------------

function evaluarRetroactividad(entrada: Acumulador, paquete: Paquete): void {
  const factura = paquete.factura;
  if (factura === null) {
    entrada.reglas.push(resultado('RC8', 'OK', 'El paquete no contiene factura (no retroactiva).', { factura: null }));
    return;
  }

  const fechaSolicitud = extraerFecha(paquete.solicitud.fecha_solicitud);
  const fechaFactura = extraerFecha(factura.fecha);
  if (fechaSolicitud === null || fechaFactura === null) {
    confirmar(
      entrada,
      'RC8',
      'La factura no tiene fecha legible: ¿confirma que no es una compra retroactiva?',
      `Factura ${factura.numero} sin fecha interpretable.`,
      { numero: factura.numero },
    );
    return;
  }

  if (fechaFactura < fechaSolicitud) {
    entrada.retroactiva = true;
    confirmar(
      entrada,
      'RC8',
      `La factura ${factura.numero} (${fechaFactura}) es anterior a la solicitud (${fechaSolicitud}): OC retroactiva. ¿Confirma su creacion?`,
      `Factura ${factura.numero} emitida el ${fechaFactura}, antes de la solicitud del ${fechaSolicitud}. Se marcara retroactiva = true en el control.`,
      { numero: factura.numero, fecha_factura: fechaFactura, fecha_solicitud: fechaSolicitud, retroactiva: true },
    );
    return;
  }

  entrada.reglas.push(
    resultado('RC8', 'OK', `Factura ${factura.numero} (${fechaFactura}) posterior a la solicitud.`, {
      numero: factura.numero,
      fecha_factura: fechaFactura,
    }),
  );
}

function evaluarFechaAprobacion(entrada: Acumulador, paquete: Paquete): void {
  const aprobacion = paquete.aprobacion;
  if (aprobacion === null) return; // ya bloqueado por RC2.

  const fechaSolicitud = extraerFecha(paquete.solicitud.fecha_solicitud);
  const fechaAprobacion = extraerFecha(aprobacion.fecha);
  if (fechaSolicitud === null || fechaAprobacion === null) {
    confirmar(
      entrada,
      'RC9',
      'No fue posible interpretar la fecha de la aprobacion: ¿confirma continuar?',
      `Fecha de aprobacion: ${aprobacion.fecha}.`,
      { fecha_aprobacion: aprobacion.fecha },
    );
    return;
  }

  if (fechaAprobacion < fechaSolicitud) {
    confirmar(
      entrada,
      'RC9',
      `La aprobacion (${fechaAprobacion}) es anterior a la solicitud (${fechaSolicitud}): ¿confirma continuar?`,
      `Aprobacion del ${fechaAprobacion} previa a la solicitud del ${fechaSolicitud}.`,
      { fecha_aprobacion: fechaAprobacion, fecha_solicitud: fechaSolicitud },
    );
    return;
  }

  entrada.reglas.push(
    resultado('RC9', 'OK', `Aprobacion del ${fechaAprobacion} posterior o igual a la solicitud (${fechaSolicitud}).`, {
      fecha_aprobacion: fechaAprobacion,
      fecha_solicitud: fechaSolicitud,
    }),
  );
}

function evaluarAritmetica(entrada: Acumulador, paquete: Paquete): void {
  const solicitud = paquete.solicitud;
  const esperado = solicitud.cantidad * solicitud.valor_unitario;
  const diferencia = Math.abs(esperado - solicitud.valor_total);
  if (diferencia > TOLERANCIA_ARITMETICA) {
    bloqueo(
      entrada,
      'RC10',
      `La aritmetica no cuadra: ${solicitud.cantidad} × ${solicitud.valor_unitario} = ${esperado}, pero valor_total = ${solicitud.valor_total} (diferencia ${diferencia}).`,
      'Corregir cantidades o valores en la solicitud antes de emitir la OC.',
      {
        cantidad: solicitud.cantidad,
        valor_unitario: solicitud.valor_unitario,
        esperado,
        valor_total: solicitud.valor_total,
      },
    );
    return;
  }
  entrada.reglas.push(
    resultado(
      'RC10',
      'OK',
      `Aritmetica consistente: ${solicitud.cantidad} × ${solicitud.valor_unitario} = ${solicitud.valor_total} (±1).`,
      {
        cantidad: solicitud.cantidad,
        valor_unitario: solicitud.valor_unitario,
        valor_total: solicitud.valor_total,
      },
    ),
  );
}

// ---------------------------------------------------------------------------
// Composicion
// ---------------------------------------------------------------------------

/**
 * Evalua las diez reglas del PRD (7.3) sobre el paquete normalizado.
 * Funcion pura: misma entrada -> misma salida, sin I/O ni efectos secundarios.
 */
export function validarReglas(paquete: Paquete, maestros: Maestros): ResultadoValidacion {
  const entrada: Acumulador = {
    bloqueos: [],
    confirmaciones: [],
    reglas: [],
    derivados: { indicador_iva: null, condiciones_pago: null, detalle: [] },
    retroactiva: false,
  };

  // RC10 se evalua siempre (no depende del proveedor ni del centro).
  evaluarAritmetica(entrada, paquete);

  const proveedor = evaluarProveedor(entrada, paquete, maestros); // RC1
  const centro = evaluarAprobacion(entrada, paquete, maestros); // RC2
  evaluarTope(entrada, paquete, centro); // RC3
  evaluarSubarea(entrada, paquete, centro); // RC4
  evaluarCotizacion(entrada, paquete); // RC5
  const ivaDerivado = derivarIva(entrada, paquete, maestros, proveedor); // RC6
  const pagoDerivado = derivarCondicionesPago(entrada, paquete, proveedor); // RC7
  void ivaDerivado;
  void pagoDerivado;
  evaluarRetroactividad(entrada, paquete); // RC8
  evaluarFechaAprobacion(entrada, paquete); // RC9

  const apta = entrada.bloqueos.length === 0;
  return {
    solicitud_id: paquete.solicitud.solicitud_id,
    apta,
    bloqueos: entrada.bloqueos,
    confirmaciones: entrada.confirmaciones,
    derivados: entrada.derivados,
    retroactiva: entrada.retroactiva,
    reglas: entrada.reglas,
  };
}

/** Serializa el resumen de una validacion para el humano (chat / demo). */
export function resumirValidacion(r: ResultadoValidacion): string {
  const lineas: string[] = [];
  lineas.push(`apta: ${r.apta ? 'si' : 'no'} · retroactiva: ${r.retroactiva ? 'si' : 'no'}`);
  if (r.bloqueos.length > 0) {
    lineas.push('Bloqueos:');
    for (const b of r.bloqueos) lineas.push(`  - [${b.codigo}] ${b.razon} → ${b.accion_sugerida}`);
  }
  if (r.confirmaciones.length > 0) {
    lineas.push('Confirmaciones pendientes:');
    for (const c of r.confirmaciones) lineas.push(`  - [${c.codigo}] ${c.pregunta}`);
  }
  if (r.derivados.detalle.length > 0) {
    lineas.push('Derivados del maestro:');
    for (const d of r.derivados.detalle) lineas.push(`  - ${d}`);
  }
  return lineas.join('\n');
}
