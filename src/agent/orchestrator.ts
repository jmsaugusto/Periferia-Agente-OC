/**
 * Orquestador del agente de compras (ciclo de Tool Calling).
 *
 * Diseno:
 *  - STATELESS: el historial llega en cada peticion desde el cliente; el servidor
 *    no guarda sesiones y puede replicarse horizontalmente.
 *  - Acotado: maximo `MAX_TOOL_ITERATIONS` vueltas de herramienta y timeout por
 *    llamada al LLM (`AbortSignal.timeout`) para no colgar peticiones.
 *  - Degradacion segura: si el modelo no emite `tool_calls` o el proveedor falla,
 *    se activa la ruta determinista (validacion + resumen) para que el usuario
 *    nunca se quede sin respuesta.
 *  - Toda llamada queda trazada (`trazas`) para la divulgacion progresiva en UI.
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
  /** Confirmacion humana ya otorgada en la UI (habilita crear_orden_compra_sap). */
  readonly confirmacionHumana?: { readonly confirmadoPor: string } | undefined;
}

export interface RespuestaAgente {
  readonly respuesta: string;
  readonly trazas: readonly TrazaHerramienta[];
  readonly decision: DecisionValidacion | null;
  readonly propuesta_oc: DecisionValidacion['propuesta_oc'];
  readonly requiere_confirmacion: boolean;
  readonly motor: 'llm' | 'determinista';
  readonly oc_emitida: { readonly numero: string; readonly idempotente: boolean } | null;
}

const MAX_HISTORIAL = 20;

export class OrquestadorAgente {
  private readonly contenedor: Contenedor;
  private readonly cliente: OpenAI | null;
  private promptCache: string | null = null;

  public constructor(contenedor: Contenedor) {
    this.contenedor = contenedor;
    const apiKey = contenedor.config.llmApiKey;
    this.cliente =
      apiKey === null || apiKey.trim().length === 0
        ? null
        : new OpenAI({
            apiKey,
            baseURL: contenedor.config.llmBaseUrl,
            timeout: contenedor.config.llmTimeoutMs,
            maxRetries: 1,
          });
  }

  /** Carga el system prompt desde `agent/prompt.md` (versionado, no hardcodeado). */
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
    if (this.cliente === null) {
      logger.warn('LLM_API_KEY no configurada: se usa la ruta determinista');
      return this.rutaDeterminista(entrada, 'No hay credenciales del LLM configuradas.');
    }

    try {
      return await this.cicloToolCalling(entrada);
    } catch (error) {
      logger.error('Fallo el ciclo de tool calling; se degrada a ruta determinista', {
        motivo: error instanceof Error ? error.message.slice(0, 200) : 'desconocido',
      });
      return this.rutaDeterminista(entrada, 'El modelo no respondio correctamente.');
    }
  }

  // -------------------------------------------------------------------------
  // Ciclo principal de Tool Calling
  // -------------------------------------------------------------------------

  private async cicloToolCalling(entrada: EntradaChat): Promise<RespuestaAgente> {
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
      const respuesta = await cliente.chat.completions.create(
        {
          model: this.contenedor.config.llmModelo,
          messages: mensajes,
          tools: TOOLS_OPENAI as unknown as ChatCompletionTool[],
          tool_choice: 'auto',
          temperature: 0.1,
          max_tokens: 1600,
        },
        { signal: AbortSignal.timeout(this.contenedor.config.llmTimeoutMs) },
      );

      const eleccion = respuesta.choices[0];
      if (eleccion === undefined) break;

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
            oc_emitida: ocEmitida,
          };
        }
        break;
      }

      mensajes.push(mensaje);

      for (const llamada of llamadas) {
        if (llamada.type !== 'function') continue;

        const nombre = llamada.function.name;
        const argumentos = this.parsearArgumentos(llamada.function.arguments);

        // Candado adicional: si la UI no otorgo confirmacion humana, la emision
        // se neutraliza aunque el modelo insista.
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
          if (resultado.ok) { decision = await this.obtenerDecision(resultado.solicitud_id); }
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

    // Se agotaron las iteraciones sin respuesta textual util: se sintetiza.
    return {
      respuesta: this.sintetizarRespuesta(trazas, decision, ocEmitida),
      trazas,
      decision,
      propuesta_oc: decision?.propuesta_oc ?? null,
      requiere_confirmacion: decision?.elegible_para_oc === true && ocEmitida === null,
      motor: 'llm',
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

  /**
   * Neutraliza la emision si no existe confirmacion humana desde la UI.
   * El esquema `z.literal(true)` hara el resto: la herramienta devolvera
   * CONFIRMACION_HUMANA_REQUERIDA y el modelo tendra que pedir aprobacion.
   */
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

  /** Evita filtrar datos sensibles en las trazas expuestas a la UI. */
  private sanearEntrada(
    nombre: string,
    argumentos: Record<string, unknown>,
  ): Record<string, unknown> {
    if (nombre !== 'crear_orden_compra_sap') return argumentos;
    return { ...argumentos, idempotency_key: '[omitida]' };
  }

  // -------------------------------------------------------------------------
  // Ruta determinista (sin LLM)
  // -------------------------------------------------------------------------

  /**
   * Fallback sin LLM: valida la solicitud del contexto y redacta una respuesta
   * con el resultado de los controles. Garantiza que la UI siempre obtenga el
   * veredicto y la propuesta de OC aunque el proveedor del modelo este caido.
   */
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

  /** Respuesta textual construida a partir de las trazas (sin LLM). */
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

// ---------------------------------------------------------------------------
// Guardas de tipo sobre resultados de herramientas
// ---------------------------------------------------------------------------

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

/** Extrae `sol-00X` del texto libre del usuario, si lo menciona. */
export function extraerSolicitudId(texto: string): string | null {
  const coincidencia = /\bsol-\d{3}\b/i.exec(texto);
  return coincidencia === null ? null : coincidencia[0].toLowerCase();
}

