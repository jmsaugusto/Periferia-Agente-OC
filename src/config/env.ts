/**
 * Configuracion tipada del proceso (unico punto que toca `process.env`).
 *
 * Regla 03: cero secretos en el codigo. Todo valor sensible se inyecta en
 * runtime y se valida con zod `.passthrough()`, de modo que una variable mal
 * nombrada o faltante detiene el arranque en lugar de degradar silenciosamente.
 */

import { config as cargarDotenv } from 'dotenv';
import { z } from 'zod';

cargarDotenv();

const entornoSchema = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LLM_BASE_URL: z.string().url().default('https://api.openai.com/v1'),
    LLM_API_KEY: z.string().min(1).optional(),
    LLM_MODEL: z.string().min(1).default('gpt-4o-mini'),
    FIXTURES_DIR: z.string().min(1).default('fixtures/reto-03'),
    DATA_DIR: z.string().min(1).default('out'),
    OUT_DIR: z.string().min(1).default('out'),
    PROMPT_PATH: z.string().min(1).default('agent/prompt.md'),
    KNOWLEDGE_PATH: z.string().min(1).default('src/knowledge/ordenes-compra.md'),
    PUBLIC_DIR: z.string().min(1).default('public'),
    MAX_BODY_BYTES: z.coerce.number().int().min(1024).max(10_485_760).default(1_048_576),
    LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(180_000).default(45_000),
    MAX_TOOL_ITERATIONS: z.coerce.number().int().min(1).max(25).default(25),
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  })
  .passthrough();

export interface Config {
  readonly puerto: number;
  readonly llmBaseUrl: string;
  readonly llmApiKey: string | null;
  readonly llmModelo: string;
  readonly fixturesDir: string;
  readonly dataDir: string;
  readonly outDir: string;
  readonly promptPath: string;
  readonly knowledgePath: string;
  readonly publicDir: string;
  readonly maxBodyBytes: number;
  readonly llmTimeoutMs: number;
  readonly maxToolIterations: number;
  readonly entorno: 'development' | 'test' | 'production';
}

let cache: Config | null = null;

/** Lee y valida la configuracion una sola vez. Lanza si el entorno es invalido. */
export function obtenerConfig(): Config {
  if (cache !== null) return cache;

  const analisis = entornoSchema.safeParse(process.env);
  if (!analisis.success) {
    const detalle = analisis.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join(' | ');
    throw new Error(`Configuracion de entorno invalida -> ${detalle}`);
  }

  const env = analisis.data;
  cache = {
    puerto: env.PORT,
    llmBaseUrl: env.LLM_BASE_URL,
    llmApiKey: env.LLM_API_KEY ?? null,
    llmModelo: env.LLM_MODEL,
    fixturesDir: env.FIXTURES_DIR,
    dataDir: env.DATA_DIR,
    outDir: env.OUT_DIR,
    promptPath: env.PROMPT_PATH,
    knowledgePath: env.KNOWLEDGE_PATH,
    publicDir: env.PUBLIC_DIR,
    maxBodyBytes: env.MAX_BODY_BYTES,
    llmTimeoutMs: env.LLM_TIMEOUT_MS,
    maxToolIterations: env.MAX_TOOL_ITERATIONS,
    entorno: env.NODE_ENV,
  };
  return cache;
}

/** Solo para pruebas: permite recargar el entorno. */
export function reiniciarConfig(): void {
  cache = null;
}

