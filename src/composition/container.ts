/**
 * Contenedor de dependencias (composition root).
 *
 * Unica capa que conoce simultaneamente los puertos y sus adaptadores. Todo el
 * grafo se construye aqui y se inyeccion hacia arriba, de modo que la aplicacion
 * y el dominio nunca importan infraestructura concreta.
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { obtenerConfig, type Config } from '../config/env.js';
import { FsMaestrosRepository } from '../infrastructure/repositories/fs-maestros.repository.js';
import { FsPaquetesRepository } from '../infrastructure/repositories/fs-paquetes.repository.js';
import { SapMockAdapter } from '../sap/mock.js';
import { registrarRecursosOc } from '../tools/oc.js';

/** Raiz del proyecto (directorio que contiene package.json). */
export function raizProyecto(): string {
  return resolve(fileURLToPath(new URL('../../', import.meta.url)));
}

export interface Contenedor {
  readonly config: Config;
  readonly directory: string;
  readonly maestros: FsMaestrosRepository;
  readonly paquetes: FsPaquetesRepository;
  readonly sap: SapMockAdapter;
}

export interface OpcionesContenedor {
  readonly config?: Config | undefined;
  readonly dataDir?: string | undefined;
  readonly fixturesDir?: string | undefined;
  readonly outDir?: string | undefined;
}

/**
 * Construye el grafo de dependencias e inicializa las herramientas OC.
 * `dataDir`/`fixturesDir`/`outDir` son inyectables para que las pruebas usen
 * directorios temporales y no contaminen `out/` real.
 */
export function construirContenedor(opciones: OpcionesContenedor = {}): Contenedor {
  const config = opciones.config ?? obtenerConfig();
  const directory = raizProyecto();
  const fixturesDir = opciones.fixturesDir ?? config.fixturesDir;
  // Defaults defensivos ('out', igual al default de env.ts): una Config creada
  // en pruebas sin estos campos no debe romper el contenedor con
  // ERR_INVALID_ARG_TYPE en `resolve` (paths[1] undefined).
  const outDir = opciones.outDir ?? config.outDir ?? 'out';
  const dataDir = opciones.dataDir ?? config.dataDir ?? 'out';

  const maestros = new FsMaestrosRepository(fixturesDir);
  const paquetes = new FsPaquetesRepository(fixturesDir);
  // `resolve` acepta rutas absolutas de pruebas (tmpdir) y relativas ('out'):
  // en ambos casos los artefactos quedan anclados a un directorio absoluto.
  const outDirAbsoluto = resolve(directory, outDir);
  const dataDirAbsoluto = resolve(directory, dataDir);
  const sap = new SapMockAdapter(dataDirAbsoluto, async () => {
    const m = await maestros.obtener();
    return m.proveedores.map((p) => ({
      nit: p.nit,
      codigo_sap: p.codigo_sap,
      activo: p.activo,
    }));
  });

  // Las herramientas OC consumen los adaptadores a traves de este registro.
  registrarRecursosOc({
    paquetes,
    maestros,
    sap,
    outDir: outDirAbsoluto,
  });

  return { config, directory, maestros, paquetes, sap };
}

