/**
 * Orquestador del agente (ciclo prompt -> modelo -> herramientas -> respuesta).
 *
 * Reglas del ciclo (PRD 6.3):
 *  - CA1: tope de iteraciones herramienta -> modelo por turno (MAX_TOOL_ITERATIONS, 25).
 *  - CA2: el modelo no puede afirmar valores que no hayan salido de una herramienta.
 *  - CA3: cuando hay confirmaciones pendientes, termina el turno con pregunta explicita.
 *  - CA4: toda llamada a herramienta queda en el historial visible y en `out/log.jsonl`.
 *  - CA5: errores legibles; la sesion no muere.
 *
 * Adaptador LLM: cualquier endpoint compatible con la API de OpenAI
 * (LLM_BASE_URL/LLM_MODEL/LLM_API_KEY). Sin clave, responde con el flujo
 * determinista de las mismas herramientas.
 */

import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import OpenAI from 'openai';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import type { Contenedor } from '../composition/container.js';
import { logger } from '../infrastructure/logging/logger.js';
import { agregarEntradaLog } from '../out/escritor.js';
import {
  HERRAMIENTAS_OC,
  esHerramientaOc,
  type CtxHerramienta,
  type NombreHerramientaOc,
} from '../tools/oc.js';

export interface MensajeHistorial {
  readonly rol: 'user' | 'assistant';
  readonly contenido: string;
}

export interface EntradaChat {
  readonly mensaje: string;
  readonly sessionId: string;
  readonly historial?: readonly MensajeHistorial[] | undefined;
  readonly confirmado?: boolean | undefined;
}

export interface TrazaHerramienta {
  readonly herramienta: string;
  readonly argumentos: unknown;
  readonly resultado_resumen: string;
  readonly ok: boolean;
  readonly duracion_ms: number;
}

export interface RespuestaAgente {
  readonly respuesta: string;
  readonly trazas: readonly TrazaHerramienta[];
  readonly requiere_confirmacion: boolean;
  readonly motor: 'llm' | 'determinista';
  readonly modelo_usado?: string | undefined;
  readonly oc_emitida: { readonly numero: string; readonly idempotente: boolean } | null;
}

const MAX_HISTORIAL = 20;

/** Convierte un esquema zod elemental a JSON Schema (para el descriptor). */
function esquemaToJsonSchema(esquema: z.ZodTypeAny): Record<string, unknown> {
  const descripcion = esquema.description;
  let base: Record<string, unknown> = {};
  if (esquema instanceof z.ZodString) base = { type: 'string' };
  else if (esquema instanceof z.ZodBoolean) base = { type: 'boolean' };
  else if (esquema instanceof z.ZodNumber) base = { type: 'number' };
  return descripcion !== undefined ? { ...base, description: descripcion } : base;
}

/** Descriptor de herramientas en formato OpenAI (derivado de la definicion 6.2). */
export function descripcionHerramientasOpenAI(): ChatCompletionTool[] {
  return Object.entries(HERRAMIENTAS_OC).map(([nombre, herramienta]) => ({
    type: 'function' as const,
    function: {
      name: nombre,
      description: herramienta.description,
      parameters: {
        type: 'object',
        properties: Object.fromEntries(
          Object.entries(herramienta.args).map(([campo, esquema]) => [
            campo,
            esquemaToJsonSchema(esquema as z.ZodTypeAny),
          ]),
        ),
        required: Object.keys(herramienta.args),
        additionalProperties: false,
      },
    },
  }));
}

/** Extrae "sol-XXX" del texto del usuario (insensible a mayusculas). */
export function extraerCaso(texto: string): string | null {
  const coincidencia = /\bsol-\d{3}\b/i.exec(texto);
  return coincidencia === null ? null : coincidencia[0].toLowerCase();
}

export class OrquestadorAgente {
  private readonly contenedor: Contenedor;
  private readonly cliente: OpenAI | null;
  private readonly modelosCandidatos: readonly string[];
  private promptCache: string | null = null;
  private conocimientoCache: string | null = null;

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
      logger.error('No se pudo leer el system prompt', { ruta: this.contenedor.config.promptPath });
      this.promptCache =
        'Eres AgenteCompras. Usa las herramientas oc_* para leer, validar, construir, evidenciar y crear ordenes de compra. Nunca inventes datos. Responde en espanol.';
      return this.promptCache;
    }
  }

  private async cargarConocimiento(): Promise<string> {
    if (this.conocimientoCache !== null) return this.conocimientoCache;
    try {
      const texto = await readFile(this.contenedor.config.knowledgePath, 'utf8');
      this.conocimientoCache = texto.trim();
    } catch {
      this.conocimientoCache = '';
    }
    return this.conocimientoCache;
  }

  public async chatear(entrada: EntradaChat): Promise<RespuestaAgente> {
    if (this.cliente === null || this.modelosCandidatos.length === 0) {
      logger.warn('LLM_API_KEY no configurada: se usa la ruta determinista');
      return this.flujoDeterminista(entrada);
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

    logger.error('Todos los modelos LLM fallaron; se degrada a flujo determinista', {
      componente: 'OrquestadorAgente',
      operacion: 'chatear',
      intentos: errores.join(' | ').slice(0, 400),
    });
    return this.flujoDeterminista(entrada);
  }

  private async cicloToolCalling(entrada: EntradaChat, modelo: string): Promise<RespuestaAgente> {
    if (this.cliente === null) throw new Error('Cliente LLM no inicializado.');
    const cliente = this.cliente;
    const ctx: CtxHerramienta = {
      directory: this.contenedor.directory,
      sessionId: entrada.sessionId,
    };

    const systemPrompt = await this.cargarPrompt();
    const conocimiento = await this.cargarConocimiento();
    const mensajes: ChatCompletionMessageParam[] = [
      {
        role: 'system',
        content:
          conocimiento.length > 0
            ? `${systemPrompt}\n\n# Conocimiento del proceso\n${conocimiento}`
            : systemPrompt,
      },
      ...this.construirHistorial(entrada),
      { role: 'user', content: this.componerMensajeUsuario(entrada) },
    ];

    const trazas: TrazaHerramienta[] = [];
    let ocEmitida: RespuestaAgente['oc_emitida'] = null;
    let requiereConfirmacion = false;

    for (let iteracion = 0; iteracion < this.contenedor.config.maxToolIterations; iteracion += 1) {
      const inicioLlamada = Date.now();
      let respuesta;
      try {
        respuesta = await cliente.chat.completions.create(
          {
            model: modelo,
            messages: mensajes,
            tools: descripcionHerramientasOpenAI(),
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
      if (eleccion === undefined) throw new Error('Respuesta vacia sin choices del proveedor LLM');

      const mensaje = eleccion.message;
      const llamadas = mensaje.tool_calls ?? [];

      if (llamadas.length === 0) {
        const texto = (mensaje.content ?? '').trim();
        if (texto.length > 0) {
          return {
            respuesta: texto,
            trazas,
            requiere_confirmacion: requiereConfirmacion,
            motor: 'llm',
            modelo_usado: modelo,
            oc_emitida: ocEmitida,
          };
        }
        throw new Error(`El modelo devolvio contenido vacio sin tool_calls (iteracion ${iteracion + 1})`);
      }

      const contenidoAsistente =
        typeof mensaje.content === 'string' && mensaje.content.trim().length > 0
          ? mensaje.content
          : null;
      mensajes.push({
        role: 'assistant',
        content: contenidoAsistente,
        tool_calls: llamadas,
      } as unknown as ChatCompletionMessageParam);

      for (const llamada of llamadas) {
        if (llamada.type !== 'function') continue;
        const nombre = llamada.function.name;
        if (!esHerramientaOc(nombre)) {
          const errorJson = JSON.stringify({
            ok: false,
            error: `La herramienta "${nombre}" no existe. Disponibles: ${Object.keys(HERRAMIENTAS_OC).join(', ')}.`,
          });
          mensajes.push({ role: 'tool', tool_call_id: llamada.id, content: errorJson });
          continue;
        }

        const argumentos = this.parsearArgumentos(llamada.function.arguments);
        const argumentosEfectivos = this.forzarConfirmacion(nombre, argumentos, entrada.confirmado);
        const crudo = await this.ejecutarYTraza(nombre, argumentosEfectivos, ctx, trazas, entrada.sessionId);

        let parsed: { ok?: boolean; data?: unknown; error?: string } = {};
        try {
          parsed = JSON.parse(crudo) as { ok?: boolean; data?: unknown; error?: string };
        } catch {
          parsed = { ok: false, error: 'Respuesta no parseable de la herramienta' };
        }

        if (nombre === 'oc_crear' && parsed.ok === true) {
          const data = parsed.data as { numero_oc?: string; idempotente?: boolean } | undefined;
          ocEmitida = {
            numero: data?.numero_oc ?? '?',
            idempotente: data?.idempotente === true,
          };
        }
        if (nombre === 'oc_validar' && parsed.ok === true) {
          const data = parsed.data as { confirmaciones?: unknown[] } | undefined;
          requiereConfirmacion = (data?.confirmaciones?.length ?? 0) > 0;
        }

        mensajes.push({ role: 'tool', tool_call_id: llamada.id, content: crudo });
      }
    }

    // CA1: tope alcanzado -> responde con lo que tiene y lo que falta.
    return {
      respuesta: [
        'Alcance el tope de iteraciones de este turno. Estado parcial:',
        trazas.length > 0
          ? trazas
              .map((t) => `- ${t.herramienta}: ${t.ok ? 'ok' : 'fallo'} - ${t.resultado_resumen}`)
              .join('\n')
          : '(sin llamadas a herramientas)',
      ].join('\n'),
      trazas,
      requiere_confirmacion: requiereConfirmacion,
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
    if (entrada.confirmado === true) {
      partes.push(
        '[Interfaz] El humano ya confirmo explicitamente las pendencias de este turno (confirmado=true).',
      );
    } else {
      partes.push('[Interfaz] No hay confirmacion humana registrada en esta peticion.');
    }
    partes.push(`Mensaje del usuario: ${entrada.mensaje}`);
    return partes.join('\n');
  }

  /** Candado: el modelo no puede auto-otorgarse confirmado=true. */
  private forzarConfirmacion(
    nombre: NombreHerramientaOc,
    argumentos: Record<string, unknown>,
    confirmado: boolean | undefined,
  ): Record<string, unknown> {
    if (nombre !== 'oc_crear') return argumentos;
    return { ...argumentos, confirmado: confirmado === true };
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

  private resumirResultado(
    nombre: string,
    parsed: { ok?: boolean; data?: unknown; error?: string },
  ): string {
    if (parsed.ok !== true) return (parsed.error ?? 'fallo').slice(0, 220);
    const data = parsed.data as Record<string, unknown> | undefined;
    switch (nombre) {
      case 'oc_leer_paquete':
        return `paquete de ${String(data?.['solicitud_id'] ?? '?')}: cotizacion=${
          data?.['cotizacion'] !== null && data?.['cotizacion'] !== undefined ? 'si' : 'no'
        }, aprobacion=${data?.['aprobacion'] !== null && data?.['aprobacion'] !== undefined ? 'si' : 'no'}, factura=${
          data?.['factura'] !== null && data?.['factura'] !== undefined ? 'si' : 'no'
        }`;
      case 'oc_validar': {
        const bloqueos = (data?.['bloqueos'] as unknown[] | undefined)?.length ?? 0;
        const confirmaciones = (data?.['confirmaciones'] as unknown[] | undefined)?.length ?? 0;
        return `apta=${String(data?.['apta'])}, bloqueos=${bloqueos}, confirmaciones=${confirmaciones}, retroactiva=${String(
          data?.['retroactiva'],
        )}`;
      }
      case 'oc_construir_payload':
        return `payload listo (trazabilidad: ${String(data?.['trazabilidad'] ?? '?')})`;
      case 'oc_generar_evidencia':
        return `evidencia ${String(data?.['ruta'] ?? '?')} sha256=${String(data?.['sha256'] ?? '?').slice(0, 12)}...`;
      case 'oc_crear':
        return `OC ${String(data?.['numero_oc'] ?? '?')} (idempotente=${String(
          data?.['idempotente'],
        )}, retroactiva=${String(data?.['retroactiva'])})`;
      default:
        return 'ok';
    }
  }

  private async ejecutarYTraza(
    nombre: NombreHerramientaOc,
    argumentos: Record<string, unknown>,
    ctx: CtxHerramienta,
    trazas: TrazaHerramienta[],
    sessionId: string,
  ): Promise<string> {
    const inicio = Date.now();
    const herramienta = HERRAMIENTAS_OC[nombre];
    const crudo = (await herramienta.execute(
      argumentos as never,
      ctx,
    )) as string;
    const duracion = Date.now() - inicio;
    let parsed: { ok?: boolean; data?: unknown; error?: string } = {};
    try {
      parsed = JSON.parse(crudo) as { ok?: boolean; data?: unknown; error?: string };
    } catch {
      parsed = { ok: false, error: 'Respuesta no parseable' };
    }
    const resumen = this.resumirResultado(nombre, parsed);
    trazas.push({
      herramienta: nombre,
      argumentos,
      resultado_resumen: resumen,
      ok: parsed.ok === true,
      duracion_ms: duracion,
    });
    void agregarEntradaLog(this.contenedor.config.outDir, {
      ts: new Date().toISOString(),
      sessionId,
      tipo: 'tool_call',
      herramienta: nombre,
      argumentos,
      resultado_resumen: resumen.slice(0, 300),
      duracion_ms: duracion,
    }).catch(() => undefined);
    return crudo;
  }

  /**
   * Flujo determinista (sin LLM): ejecuta el ciclo completo de las 5
   * herramientas sobre el caso detectado en el mensaje. Tambien degrada cuando
   * el proveedor LLM no responde.
   */
  private async flujoDeterminista(entrada: EntradaChat): Promise<RespuestaAgente> {
    const ctx: CtxHerramienta = {
      directory: this.contenedor.directory,
      sessionId: entrada.sessionId,
    };
    const trazas: TrazaHerramienta[] = [];

    const caso = extraerCaso(entrada.mensaje);
    if (caso === null) {
      const casos = await this.contenedor.paquetes.listarCasos();
      return {
        respuesta: [
          'No indique un caso valido. Casos disponibles en la bandeja:',
          casos.map((c) => `- ${c}`).join('\n'),
          '',
          'Escribe por ejemplo: "procesa la solicitud sol-001".',
        ].join('\n'),
        trazas,
        requiere_confirmacion: false,
        motor: 'determinista',
        oc_emitida: null,
      };
    }

    // 1) leer paquete
    const crudoLeer = await this.ejecutarYTraza('oc_leer_paquete', { caso }, ctx, trazas, entrada.sessionId);
    const leer = JSON.parse(crudoLeer) as { ok: boolean; data?: Record<string, unknown>; error?: string };
    if (!leer.ok) {
      return {
        respuesta: `No fue posible leer el paquete de ${caso}: ${leer.error ?? '?'}`,
        trazas,
        requiere_confirmacion: false,
        motor: 'determinista',
        oc_emitida: null,
      };
    }
    const paquete = leer.data;

    // 2) validar
    const crudoValidar = await this.ejecutarYTraza(
      'oc_validar',
      { caso, paquete },
      ctx,
      trazas,
      entrada.sessionId,
    );
    const v = JSON.parse(crudoValidar) as { ok: boolean; data?: Record<string, unknown>; error?: string };
    if (!v.ok) {
      return {
        respuesta: `No fue posible validar ${caso}: ${v.error ?? '?'}`,
        trazas,
        requiere_confirmacion: false,
        motor: 'determinista',
        oc_emitida: null,
      };
    }
    const decision = v.data as {
      apta: boolean;
      bloqueos: { codigo: string; razon: string }[];
      confirmaciones: { codigo: string; pregunta: string }[];
      derivados: { indicador_iva: string | null; condiciones_pago: string | null; detalle: string[] };
      retroactiva: boolean;
    };

    const lineas: string[] = [`Resultado de la validacion de **${caso}**:`];
    lineas.push(`- apta: ${decision.apta ? 'si' : 'no'} - retroactiva: ${decision.retroactiva ? 'si' : 'no'}`);
    for (const b of decision.bloqueos) lineas.push(`- BLOQUEO [${b.codigo}]: ${b.razon}`);
    for (const c of decision.confirmaciones) lineas.push(`- CONFIRMACION [${c.codigo}]: ${c.pregunta}`);
    for (const d of decision.derivados.detalle) lineas.push(`- derivado: ${d}`);

    if (!decision.apta) {
      lineas.push('', 'No se creara la orden de compra. Sugiere al solicitante la accion indicada.');
      return {
        respuesta: lineas.join('\n'),
        trazas,
        requiere_confirmacion: false,
        motor: 'determinista',
        oc_emitida: null,
      };
    }

    if (decision.confirmaciones.length > 0 && entrada.confirmado !== true) {
      lineas.push('', 'Hay confirmaciones pendientes: responde "confirmo" para que emita la OC.');
      return {
        respuesta: lineas.join('\n'),
        trazas,
        requiere_confirmacion: true,
        motor: 'determinista',
        oc_emitida: null,
      };
    }

    // 3) construir payload
    const crudoPayload = await this.ejecutarYTraza(
      'oc_construir_payload',
      { caso, paquete, derivados: decision.derivados },
      ctx,
      trazas,
      entrada.sessionId,
    );
    const p = JSON.parse(crudoPayload) as { ok: boolean; data?: Record<string, unknown>; error?: string };
    if (!p.ok) {
      lineas.push('', `No fue posible construir el payload: ${p.error ?? '?'}`);
      return {
        respuesta: lineas.join('\n'),
        trazas,
        requiere_confirmacion: false,
        motor: 'determinista',
        oc_emitida: null,
      };
    }
    const payload = p.data?.['payload'];

    // 4) evidencia (asegurada tambien dentro de construir_payload)
    await this.ejecutarYTraza('oc_generar_evidencia', { caso }, ctx, trazas, entrada.sessionId);

    // 5) crear
    const crudoCrear = await this.ejecutarYTraza(
      'oc_crear',
      { caso, payload, confirmado: entrada.confirmado === true },
      ctx,
      trazas,
      entrada.sessionId,
    );
    const c = JSON.parse(crudoCrear) as { ok: boolean; data?: Record<string, unknown>; error?: string };
    if (!c.ok) {
      const requiere = (c.error ?? '').includes('CONFIRMACION_REQUERIDA');
      lineas.push(
        '',
        requiere
          ? 'Requiere tu confirmacion para crear la OC.'
          : `La creacion no procedio: ${c.error ?? '?'}`,
      );
      return {
        respuesta: lineas.join('\n'),
        trazas,
        requiere_confirmacion: requiere,
        motor: 'determinista',
        oc_emitida: null,
      };
    }
    const dataCrear = c.data as { numero_oc: string; idempotente: boolean; retroactiva: boolean };
    lineas.push(
      '',
      `Orden de compra **${dataCrear.numero_oc}** creada en SAP simulado (idempotente: ${
        dataCrear.idempotente ? 'si' : 'no'
      }${dataCrear.retroactiva ? ', marcada retroactiva' : ''}).`,
      'Evidencia y trazabilidad disponibles en la carpeta out/ del caso.',
    );

    return {
      respuesta: lineas.join('\n'),
      trazas,
      requiere_confirmacion: false,
      motor: 'determinista',
      oc_emitida: { numero: dataCrear.numero_oc, idempotente: dataCrear.idempotente },
    };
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

