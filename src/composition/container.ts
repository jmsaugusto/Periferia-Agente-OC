/**
 * Contenedor de dependencias (composition root).
 *
 * Unica capa que conoce simultaneamente los puertos y sus adaptadores. Todo el
 * grafo se construye aqui y se inyecta hacia arriba (interfaces/agent), de modo
 * que la aplicacion y el dominio nunca importan infraestructura concreta.
 */

import { obtenerConfig, type Config } from '../config/env.js';
import { ValidarSolicitud } from '../application/use-cases/validar-solicitud.js';
import { LeerExpediente } from '../application/use-cases/leer-expediente.js';
import { ListarSolicitudes } from '../application/use-cases/listar-solicitudes.js';
import { EmitirOrdenCompra } from '../application/use-cases/emitir-orden-compra.js';
import { RegistrarRechazo } from '../application/use-cases/registrar-rechazo.js';
import { FsMaestrosRepository } from '../infrastructure/repositories/fs-maestros.repository.js';
import { FsExpedientesRepository } from '../infrastructure/repositories/fs-expedientes.repository.js';
import { FsAuditoriaRepository } from '../infrastructure/repositories/fs-auditoria.repository.js';
import { SapSimuladoAdapter } from '../infrastructure/sap/sap-simulado.adapter.js';

export interface Contenedor {
  readonly config: Config;
  readonly maestros: FsMaestrosRepository;
  readonly expedientes: FsExpedientesRepository;
  readonly ordenes: SapSimuladoAdapter;
  readonly auditoria: FsAuditoriaRepository;
  readonly listarSolicitudes: ListarSolicitudes;
  readonly leerExpediente: LeerExpediente;
  readonly validarSolicitud: ValidarSolicitud;
  readonly emitirOrdenCompra: EmitirOrdenCompra;
  readonly registrarRechazo: RegistrarRechazo;
}

export interface OpcionesContenedor {
  readonly config?: Config | undefined;
  readonly dataDir?: string | undefined;
  readonly fixturesDir?: string | undefined;
}

/**
 * Construye el grafo de dependencias. `dataDir` es inyectable para que las
 * pruebas usen un directorio temporal y no contaminen `data/`.
 */
export function construirContenedor(opciones: OpcionesContenedor = {}): Contenedor {
  const config = opciones.config ?? obtenerConfig();
  const fixturesDir = opciones.fixturesDir ?? config.fixturesDir;
  const dataDir = opciones.dataDir ?? config.dataDir;

  const maestros = new FsMaestrosRepository(fixturesDir);
  const expedientes = new FsExpedientesRepository(fixturesDir);
  const ordenes = new SapSimuladoAdapter(dataDir);
  const auditoria = new FsAuditoriaRepository(dataDir);

  const validarSolicitud = new ValidarSolicitud(expedientes, maestros, ordenes);

  return {
    config,
    maestros,
    expedientes,
    ordenes,
    auditoria,
    listarSolicitudes: new ListarSolicitudes(expedientes, ordenes, auditoria),
    leerExpediente: new LeerExpediente(expedientes),
    validarSolicitud,
    emitirOrdenCompra: new EmitirOrdenCompra(
      expedientes,
      validarSolicitud,
      ordenes,
      auditoria,
    ),
    registrarRechazo: new RegistrarRechazo(validarSolicitud, auditoria),
  };
}
