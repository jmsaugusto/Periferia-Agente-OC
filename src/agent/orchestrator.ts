/**
 * Orquestador del agente de compras (ciclo de Tool Calling con fallback multi-modelo y observabilidad enriquecida).
 */

import { readFile } from 'node:fs/promises';
import OpenAI from 'openai';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import type { Contenedor } from '../composition/container.js';
import type { DecisionValidacion } from '../domain/types.js';
import { logger } from '../infrastructure/logging/logger.js';
import {
  TOOLS_OPENAI,
  ejecutarHerramienta,
  type FalloHerramienta,
  type ResultadoValidar,
  type TrazaHerramienta,
} from '../tools/oc.js';

export interface MensajeHistorial {
  readonly rol: 'user' | 'assistant';
  readonly contenido: string;
}

export interface EntradaChat {
  readonly mensaje: string;
  readonly solicitudId?: string | undefined;
  readonly historial?: readonly MensajeHistorial[] | undefined;
  readonly confirmacionHumana?: { readonly confirmadoPor: string } | undefined;
}

export interface RespuestaAgente {
  readonly respuesta: string;
  readonly trazas: readonly TrazaHerramienta[];
  readonly decision: DecisionValidacion | null;
  readonly propuesta_oc: DecisionValidacion['propuesta_oc'];
  readonly requiere_confirmacion: boolean;
  readonly motor: 'llm' | 'determinista';
  readonly modelo_usado?: string | undefined;
  readonly oc_emitida: { readonly numero: string; readonly idempotente: boolean } | null;
}

const MAX_HISTORIAL = 20;

export class OrquestadorAgente {
  private readonly contenedor: Contenedor;
  private readonly cliente: OpenAI | null;
  private readonly modelosCandidatos: readonly string[];
  private promptCache: string | null = null;

  public constructor(contenedor: Contenedor) {
    this.contenedor = contenedor;
    this.modelosCandidatos = contenedor.config.llmModelo
      .split(',')
      .map((m) => m.trim())
      .filter((m) => m.length > 0);

    const apiKey = contenedor.config.llmApiKey;
    this.cliente =
      apiKey === null || apiKey.trim().length === 0
        ? null
        : new OpenAI({
            apiKey,
            baseURL: contenedor.config.llmBaseUrl,
            timeout: contenedor.config.llmTimeoutMs,
            maxRetries: 0,
          });
  }

  public async cargarPrompt(): Promise<string> {
    if (this.promptCache !== null) return this.promptCache;
    try {
      const texto = await readFile(this.contenedor.config.promptPath, 'utf8');
      this.promptCache = texto.trim();
      return this.promptCache;
    } catch {
      logger.error('No se pudo leer el system prompt', {
        ruta: this.contenedor.config.promptPath,
      });
      this.promptCache =
        'Eres AgenteCompras. Nunca emitas una OC sin ejecutar validar_maestros_y_controles y sin confirmacion humana explicita. Responde en espanol.';
      return this.promptCache;
    }
  }

  public async chatear(entrada: EntradaChat): Promise<RespuestaAgente> {
    if (this.cliente === null || this.modelosCandidatos.length === 0) {
      logger.warn('LLM_API_KEY no configurada: se usa la ruta determinista');
      return this.rutaDeterminista(entrada, 'No hay credenciales del LLM configuradas.');
    }

    const errores: string[] = [];

    for (const modelo of this.modelosCandidatos) {
      const inicioModelo = Date.now();
      try {
        return await this.cicloToolCalling(entrada, modelo);
      } catch (error) {
        const diag = extraerDiagnosticoError(error);
        const duracionMs = Date.now() - inicioModelo;
        errores.push(`${modelo} (${diag.resumen})`);
        logger.warn('Modelo LLM fallo; saltando al siguiente candidato', {
          componente: 'OrquestadorAgente',
          operacion: 'chatear',
          modelo_fallido: modelo,
          duracion_ms: duracionMs,
          clasificacion: duracionMs < 2000 ? 'contrato_o_payload' : 'timeout_o_latencia',
          ...diag.campos,
        });
      }
    }

    logger.error('Todos los modelos LLM fallaron; se degrada a ruta determinista', {
      componente: 'OrquestadorAgente',
      operacion: 'chatear',
      intentos: errores,
    });
    return this.rutaDeterminista(entrada, 'El modelo no respondio correctamente.');
  }

  private async cicloToolCalling(entrada: EntradaChat, modelo: string): Promise<RespuestaAgente> {
    if (this.cliente === null) {
      throw new Error('Cliente LLM no inicializado.');
    }
    const cliente = this.cliente;

    const systemPrompt = await this.cargarPrompt();
    const mensajes: ChatCompletionMessageParam[] = [
      { role: 'system', content: systemPrompt },
      ...this.construirHistorial(entrada),
      { role: 'user', content: this.componerMensajeUsuario(entrada) },
    ];

    const trazas: TrazaHerramienta[] = [];
    let decision: DecisionValidacion | null = null;
    let ocEmitida: RespuestaAgente['oc_emitida'] = null;

    for (let iteracion = 0; iteracion < this.contenedor.config.maxToolIterations; iteracion += 1) {
      const inicioLlamada = Date.now();
      let respuesta;
      try {
        respuesta = await cliente.chat.completions.create(
          {
            model: modelo,
            messages: mensajes,
            tools: TOOLS_OPENAI as unknown as ChatCompletionTool[],
            temperature: 0.1,
            max_tokens: 4096,
          },
          { signal: AbortSignal.timeout(this.contenedor.config.llmTimeoutMs) },
        );
      } catch (error) {
        const diag = extraerDiagnosticoError(error);
        logger.warn('Fallo llamada HTTP al proveedor LLM', {
          componente: 'OrquestadorAgente',
          operacion: 'cicloToolCalling',
          modelo,
          iteracion: iteracion + 1,
          duracion_ms: Date.now() - inicioLlamada,
          ...diag.campos,
        });
        throw error;
      }

      const eleccion = respuesta.choices[0];
      if (eleccion === undefined) {
        throw new Error('Respuesta vacia sin choices del proveedor LLM');
      }

      const mensaje = eleccion.message;
      const llamadas = mensaje.tool_calls ?? [];

      if (llamadas.length === 0) {
        const texto = (mensaje.content ?? '').trim();
        if (texto.length > 0) {
          return {
            respuesta: texto,
            trazas,
            decision,
            propuesta_oc: decision?.propuesta_oc ?? null,
            requiere_confirmacion: decision?.elegible_para_oc === true && ocEmitida === null,
            motor: 'llm',
            modelo_usado: modelo,
            oc_emitida: ocEmitida,
          };
        }
        throw new Error(`El modelo devolvio contenido vacio sin tool_calls (iteracion ${iteracion + 1})`);
      }

      const razonamiento = (mensaje as unknown as { reasoning_content?: string }).reasoning_content;
      const contenidoAsistente =
        typeof mensaje.content === 'string' && mensaje.content.trim().length > 0
          ? mensaje.content
          : null;

      mensajes.push({
        role: 'assistant',
        content: contenidoAsistente,
        tool_calls: llamadas,
        ...(razonamiento ? { reasoning_content: razonamiento } : {}),
      } as unknown as ChatCompletionMessageParam);

      for (const llamada of llamadas) {
        if (llamada.type !== 'function') continue;

        const nombre = llamada.function.name;
        const argumentos = this.parsearArgumentos(llamada.function.arguments);

        const argumentosEfectivos = this.forzarConfirmacionHumana(
          nombre,
          argumentos,
          entrada.confirmacionHumana,
        );

        const inicio = Date.now();
        const resultado = await ejecutarHerramienta(this.contenedor, nombre, argumentosEfectivos);
        const duracion = Date.now() - inicio;

        trazas.push({
          herramienta: nombre,
          entrada: this.sanearEntrada(nombre, argumentosEfectivos),
          resultado,
          duracion_ms: duracion,
        });

        if (nombre === 'validar_maestros_y_controles' && esExitoValidar(resultado)) {
          if (resultado.ok) {
            decision = await this.obtenerDecision(resultado.solicitud_id);
          }
        }
        if (nombre === 'crear_orden_compra_sap' && esExitoCrearOrden(resultado)) {
          ocEmitida = { numero: resultado.numero_oc, idempotente: resultado.idempotente };
        }

        mensajes.push({
          role: 'tool',
          tool_call_id: llamada.id,
          content: JSON.stringify(resultado),
        });
      }
    }

    if (trazas.length === 0) {
      throw new Error('Se agotaron las iteraciones sin ejecutar herramientas');
    }

    return {
      respuesta: this.sintetizarRespuesta(trazas, decision, ocEmitida),
      trazas,
      decision,
      propuesta_oc: decision?.propuesta_oc ?? null,
      requiere_confirmacion: decision?.elegible_para_oc === true && ocEmitida === null,
      motor: 'llm',
      modelo_usado: modelo,
      oc_emitida: ocEmitida,
    };
  }

  private construirHistorial(entrada: EntradaChat): ChatCompletionMessageParam[] {
    const historial = entrada.historial ?? [];
    return historial.slice(-MAX_HISTORIAL).map((item) => ({
      role: item.rol,
      content: item.contenido,
    }));
  }

  private componerMensajeUsuario(entrada: EntradaChat): string {
    const partes: string[] = [];
    if (entrada.solicitudId !== undefined) {
      partes.push(
        `[Contexto de interfaz] El usuario esta trabajando sobre la solicitud ${entrada.solicitudId}.`,
      );
    }
    if (entrada.confirmacionHumana !== undefined) {
      partes.push(
        `[Contexto de interfaz] El humano ${entrada.confirmacionHumana.confirmadoPor} ya confirmo la aprobacion de la OC en la interfaz. Puedes invocar crear_orden_compra_sap con confirmado_por_humano=true y confirmado_por="${entrada.confirmacionHumana.confirmadoPor}" si el veredicto es LISTO_PARA_OC.`,
      );
    } else {
      partes.push(
        '[Contexto de interfaz] No hay confirmacion humana registrada en esta peticion. NO puedes invocar crear_orden_compra_sap.',
      );
    }
    partes.push(`Mensaje del usuario: ${entrada.mensaje}`);
    return partes.join('\n');
  }

  private parsearArgumentos(crudo: string): Record<string, unknown> {
    if (crudo.trim().length === 0) return {};
    try {
      const parseado: unknown = JSON.parse(crudo);
      if (parseado !== null && typeof parseado === 'object' && !Array.isArray(parseado)) {
        return parseado as Record<string, unknown>;
      }
      return {};
    } catch {
      logger.warn('El LLM devolvio argumentos de herramienta no parseables');
      return {};
    }
  }

  private forzarConfirmacionHumana(
    nombre: string,
    argumentos: Record<string, unknown>,
    confirmacion: EntradaChat['confirmacionHumana'],
  ): Record<string, unknown> {
    if (nombre !== 'crear_orden_compra_sap') return argumentos;
    if (confirmacion === undefined) {
      return { ...argumentos, confirmado_por_humano: false };
    }
    return {
      ...argumentos,
      confirmado_por_humano: true,
      confirmado_por: confirmacion.confirmadoPor,
    };
  }

  private sanearEntrada(
    nombre: string,
    argumentos: Record<string, unknown>,
  ): Record<string, unknown> {
    if (nombre !== 'crear_orden_compra_sap') return argumentos;
    return { ...argumentos, idempotency_key: '[omitida]' };
  }

  private async rutaDeterminista(
    entrada: EntradaChat,
    motivo: string,
  ): Promise<RespuestaAgente> {
    const solicitudId = entrada.solicitudId ?? extraerSolicitudId(entrada.mensaje);
    if (solicitudId === null) {
      const pagina = await this.contenedor.listarSolicitudes.ejecutar({ limit: 10 });
      const lineas = pagina.items.map(
        (item) =>
          `- ${item.solicitud_id} | ${item.solicitante} | ${item.centro_costo} | total ${item.total_estimado_cop} COP | ${item.estado_proceso}`,
      );
      return {
        respuesta: [
          `Modo determinista (${motivo}). No indicaste una solicitud, asi que muestro la bandeja:`,
          '',
          ...(lineas.length > 0 ? lineas : ['- La bandeja esta vacia.']),
          '',
          'Indica el identificador (por ejemplo sol-001) para ejecutar los controles.',
        ].join('\n'),
        trazas: [],
        decision: null,
        propuesta_oc: null,
        requiere_confirmacion: false,
        motor: 'determinista',
        oc_emitida: null,
      };
    }

    const trazas: TrazaHerramienta[] = [];
    const inicio = Date.now();
    const resultado = await ejecutarHerramienta(this.contenedor, 'validar_maestros_y_controles', {
      solicitud_id: solicitudId,
    });
    trazas.push({
      herramienta: 'validar_maestros_y_controles',
      entrada: { solicitud_id: solicitudId },
      resultado,
      duracion_ms: Date.now() - inicio,
    });

    const decision = await this.obtenerDecision(solicitudId);
    return {
      respuesta: this.sintetizarRespuesta(trazas, decision, null, motivo),
      trazas,
      decision,
      propuesta_oc: decision?.propuesta_oc ?? null,
      requiere_confirmacion: decision?.elegible_para_oc === true,
      motor: 'determinista',
      oc_emitida: null,
    };
  }

  private async obtenerDecision(solicitudId: string): Promise<DecisionValidacion | null> {
    try {
      const { decision } = await this.contenedor.validarSolicitud.ejecutar(solicitudId);
      return decision;
    } catch {
      return null;
    }
  }

  private sintetizarRespuesta(
    trazas: readonly TrazaHerramienta[],
    decision: DecisionValidacion | null,
    ocEmitida: RespuestaAgente['oc_emitida'],
    motivo?: string,
  ): string {
    const lineas: string[] = [];
    if (motivo !== undefined) lineas.push(`_Modo determinista: ${motivo}_`, '');

    if (ocEmitida !== null) {
      lineas.push(
        ocEmitida.idempotente
          ? `La OC ${ocEmitida.numero} ya estaba registrada en SAP (operacion idempotente).`
          : `Orden de compra ${ocEmitida.numero} emitida en SAP.`,
        '',
      );
    }

    if (decision === null) {
      const validar = trazas.find(
        (traza) => traza.herramienta === 'validar_maestros_y_controles',
      );
      if (validar !== undefined && esFallo(validar.resultado)) {
        return [...lineas, `No fue posible validar: ${validar.resultado.mensaje}`].join('\n');
      }
      return [...lineas, 'No se ejecuto ninguna validacion sobre la solicitud.'].join('\n');
    }

    lineas.push(`**Veredicto: ${decision.veredicto}**`, '', decision.resumen, '');

    if (decision.propuesta_oc !== null) {
      const propuesta = decision.propuesta_oc;
      lineas.push(
        `- Proveedor: ${propuesta.proveedor_razon_social} (${propuesta.proveedor_nit})`,
        `- Centro de costo: ${propuesta.centro_costo} - ${propuesta.centro_costo_nombre}`,
        `- Subtotal: ${propuesta.subtotal_cop} COP | IVA (${propuesta.indicador_iva}): ${propuesta.iva_cop} COP | Total: ${propuesta.total_cop} COP`,
        `- Condicion de pago: ${propuesta.condicion_pago_descripcion}`,
        '',
      );
    }

    const fallidos = decision.controles.filter((control) => control.estado === 'FALLA');
    if (fallidos.length > 0) {
      lineas.push('Controles fallidos:');
      for (const control of fallidos) {
        lineas.push(`- ${control.codigo} ${control.nombre}: ${control.detalle}`);
      }
      lineas.push('');
    }

    if (decision.elegible_para_oc && ocEmitida === null) {
      lineas.push(
        'Pulsa **Aprobar OC** para confirmar la emision en SAP (requiere confirmacion humana).',
      );
    } else if (decision.veredicto === 'BLOQUEO_DESVIO_PROCESO') {
      lineas.push(
        'Emision automatica bloqueada: el caso pasa a Compliance para regularizacion.',
      );
    } else if (decision.veredicto === 'ESCALADO') {
      lineas.push(`Requiere aprobacion de: ${decision.escalar_a}.`);
    }

    return lineas.join('\n').trim();
  }
}

function extraerDiagnosticoError(error: unknown): {
  readonly resumen: string;
  readonly campos: Record<string, unknown>;
} {
  if (error === null || typeof error !== 'object') {
    return { resumen: String(error).slice(0, 160), campos: { detalle: String(error).slice(0, 500) } };
  }
  const err = error as {
    name?: unknown;
    message?: unknown;
    status?: unknown;
    code?: unknown;
    request_id?: unknown;
    error?: unknown;
  };
  const status = typeof err.status === 'number' ? err.status : undefined;
  const code = typeof err.code === 'string' ? err.code : undefined;
  const requestId = typeof err.request_id === 'string' ? err.request_id : undefined;
  const cuerpoCrudo =
    err.error !== undefined
      ? typeof err.error === 'string'
        ? err.error
        : JSON.stringify(err.error)
      : undefined;
  const mensaje = typeof err.message === 'string' ? err.message : 'Error desconocido';

  return {
    resumen: `${status !== undefined ? `HTTP ${status} - ` : ''}${mensaje.slice(0, 140)}`,
    campos: {
      error_tipo: typeof err.name === 'string' ? err.name : 'Error',
      ...(status !== undefined ? { http_status: status } : {}),
      ...(code !== undefined ? { error_code: code } : {}),
      ...(requestId !== undefined ? { upstream_request_id: requestId } : {}),
      detalle_sanitizado: (cuerpoCrudo ?? mensaje).slice(0, 500),
    },
  };
}

function esFallo(valor: unknown): valor is FalloHerramienta {
  return valor !== null && typeof valor === 'object' && (valor as { ok?: unknown }).ok === false;
}

function esExitoValidar(valor: unknown): valor is ResultadoValidar {
  return (
    valor !== null &&
    typeof valor === 'object' &&
    (valor as { ok?: unknown }).ok === true &&
    'veredicto' in valor
  );
}

function esExitoCrearOrden(
  valor: unknown,
): valor is { readonly ok: true; readonly numero_oc: string; readonly idempotente: boolean } {
  return (
    valor !== null &&
    typeof valor === 'object' &&
    (valor as { ok?: unknown }).ok === true &&
    'numero_oc' in valor
  );
}

export function extraerSolicitudId(texto: string): string | null {
  const coincidencia = /\bsol-\d{3}\b/i.exec(texto);
  return coincidencia === null ? null : coincidencia[0].toLowerCase();
}
