# SOLUCIÓN · Reto 3 — Agente Conversacional de Órdenes de Compra (SAP simulado)

> **Periferia · Reto 3.** Agente conversacional que atiende solicitudes de compra, valida 10 controles
> deterministas contra maestros SAP simulados, conversa por tool calling con un LLM y **solo emite la
> orden de compra cuando un humano lo confirma explícitamente en la interfaz**.
> Arquitectura limpia (hexagonal), TypeScript estricto, Fastify, node:test. Sin confirmación humana no hay emisión.

---

## 1. Resumen ejecutivo

| Aspecto | Decisión |
|---|---|
| Problema | Compras por correo generan OC con proveedores bloqueados, topes excedidos, montos inconsistentes y compras retroactivas (desvío de proceso). |
| Solución | Expediente digital por solicitud + **motor de 10 controles deterministas (C01–C10)** + agente LLM con 4 herramientas + **confirmación humana obligatoria** para emitir la OC en un SAP simulado. |
| Fuente de verdad | `src/domain/controles.ts`: función **pura** `(expediente, maestros, ordenVigente) → DecisionValidacion`. El LLM nunca decide: solo orquesta y explica. |
| Garantía clave | Emisión con **doble candado**: `confirmado_por_humano: z.literal(true)` en la herramienta + revalidación de controles en el caso de uso al instante de emitir. |
| Idempotencia | Clave SHA-256 derivada de la identidad del documento (`solicitud + proveedor + total + fecha`). Reintentar devuelve la **misma OC**, jamás duplicados. |
| Auditoría | Toda decisión humana (aprobar/rechazar) y todo bloqueo automático quedan en `data/decisiones.json` (append-only) con quién, cuándo, veredicto vigente y OC resultante. |
| Pruebas | `npm test` → **65 pruebas** (dominio, herramientas, aplicación, autenticación) con `node:test` + tsx. Además `npm run demo` audita los 6 casos del reto sin LLM. |

---

## 2. Arquitectura (Clean / Hexagonal)

El grafo de dependencias apunta **hacia adentro**: `interfaces/` y `agent/` → `application/` → `domain/`.
La única capa que conoce puertos y adaptadores a la vez es el contenedor de composición.

```
src/
├── domain/                      # NÚCLEO PURO (sin fs, http, ni SDK de LLM)
│   ├── controles.ts             #   Motor C01–C10: función pura auditable
│   ├── money.ts                 #   Aritmética entera en COP (nunca floats)
│   ├── documentos.ts            #   Parsers deterministas de cotizacion/factura (.txt)
│   ├── schemas.ts               #   Esquemas zod .strict() de frontera
│   ├── types.ts                 #   Entidades y contratos de la decisión
│   ├── errors.ts                #   ErrorDominio con código estable + mensaje seguro
│   └── ports/index.ts           #   Puertos: maestros, expedientes, OC, auditoría
├── application/use-cases/       # CASOS DE USO (orquestan puertos)
│   ├── listar-solicitudes.ts    #   Bandeja con paginación por cursor
│   ├── leer-expediente.ts       #   Expediente con divulgación progresiva
│   ├── validar-solicitud.ts     #   Combina expediente + maestros + OC previa
│   ├── emitir-orden-compra.ts   #   Doble candado + revalidación + idempotencia
│   └── registrar-rechazo.ts     #   Rechazo humano con evidencia en auditoría
├── infrastructure/              # ADAPTADORES SALIENTES
│   ├── repositories/            #   fs-maestros, fs-expedientes, fs-auditoria, fs-json (escritura atómica)
│   ├── sap/sap-simulado.adapter.ts  # "SAP S/4HANA" simulado (EBELN 45000xxxxx, MWSKZ I1/I2/I0…)
│   └── logging/logger.ts        #   JSON por línea con redacción de secretos
├── interfaces/http/routes.ts    # CONTROLADORES REST versionados /api/v1/...
├── agent/orchestrator.ts        # Ciclo de tool calling (stateless) + fallback determinista
├── tools/oc.ts                  # Las 4 herramientas del agente (nunca lanzan: devuelven ok/fallo)
├── composition/container.ts     # Composition root (inyección de dependencias)
├── config/env.ts                # Config validada con zod (único punto que toca process.env)
└── server.ts                    # Fastify stateless + estáticos + cierre ordenado
public/index.html                # UI de una sola vista (3 columnas, Tailwind CDN)
tests/                           # 4 suites node:test (dominio, herramientas, aplicación, autenticación)
fixtures/reto-03/                # Maestros SAP + expedientes sol-001..sol-006
demo.ts                          # Demo determinista reproducible (sin LLM)
```

**Reglas aplicadas**

1. **Fronteras estrictas:** toda entrada (HTTP, herramienta, archivos del disco) pasa por zod `.strict()`: los campos no declarados se rechazan.
2. **Errores de dominio con código estable** (`PROVEEDOR_BLOQUEADO`, `TOPE_APROBACION_EXCEDIDO`, `POLITICA_RETROACTIVA`, `CONFIRMACION_HUMANA_REQUERIDA`, `ORDEN_COMPRA_DUPLICADA`…) mapeados a HTTP en `routes.ts`; nunca se filtran stack traces al cliente ni al LLM.
3. **Stateless:** el historial del chat viaja en el body de cada petición; el servidor no guarda sesión y puede replicarse horizontalmente.
4. **Dinero entero:** los montos son enteros en COP; el IVA se redondea half-up una sola vez (`src/domain/money.ts`).

## 3. Matriz de controles C01–C10

Todos los controles se evalúan en cada validación y producen una `DecisionValidacion` auditable
(estado `OK | FALLA | ADVERTENCIA | NO_APLICA`, severidad, detalle y evidencia).

| Código | Control | Qué verifica | Severidad / consecuencia al fallar | Solicitud demo |
|---|---|---|---|---|
| **C01** | Integridad documental | Presencia de `correo.json`, `solicitud.json`, `cotizacion.txt`, `aprobacion.json` (la factura es opcional). | `BLOQUEANTE` → veredicto **RECHAZADO**. | — |
| **C02** | Proveedor activo (LFA1) | El NIT existe en el maestro y su estado es `ACTIVO` (no bloqueado por compras). | `BLOQUEANTE` → **RECHAZADO**. | **sol-003** |
| **C03** | Centro de costo (CSKS) | El centro existe y tiene líder responsable definido. | `BLOQUEANTE` → **RECHAZADO**. | — |
| **C04** | Indicador de IVA | El indicador existe y aplica al país de la operación (`CO`). | `BLOQUEANTE` → **RECHAZADO**. | — |
| **C05** | Condición de pago | La condición existe y está habilitada para ese proveedor. | `BLOQUEANTE` → **RECHAZADO**. | — |
| **C06** | Tope de aprobación | El total con IVA no excede el tope del centro de costo. | `ESCALAMIENTO` → veredicto **ESCALADO** (nivel superior del centro). | **sol-004** |
| **C07** | Aprobación del líder | Aprobó el líder vigente del centro, por monto ≥ total, con fecha ≥ solicitud. | `BLOQUEANTE` → **RECHAZADO**. | — |
| **C08** | Consistencia aritmética | Solicitud ↔ cotización conciliadas (tolerancia 1.000 COP y 1%). | `BLOQUEANTE` → **RECHAZADO**. | — |
| **C09** | No retroactividad | Si hay factura del proveedor, debe ser posterior a la solicitud **y** referenciar una OC previa. | `BLOQUEANTE_POLITICA` → veredicto **BLOQUEO_DESVIO_PROCESO**, escala a **COMPLIANCE**. | **sol-005** (19%) e **sol-006** (5%) |
| **C10** | Unicidad de OC | Una solicitud solo tiene una OC vigente; si existe, la re-emisión es idempotente. | `ADVERTENCIA` (no bloquea: anuncia idempotencia). | tras emitir sol-001 |

**Precedencia de veredictos** (gana el más severo):
`BLOQUEO_DESVIO_PROCESO` → `RECHAZADO` → `ESCALADO` → `LISTO_PARA_OC`.
La emisión automática solo es posible con veredicto `LISTO_PARA_OC` **y** confirmación humana.

### Resultados del caso de demostración (6 solicitudes)

| Solicitud | Escenario | Veredicto | Control fallido | ¿Emite OC? |
|---|---|---|---|---|
| sol-001 | Compra válida (monitores + docks, 11.900.000 COP) | `LISTO_PARA_OC` | — | ✔ con confirmación humana |
| sol-002 | Compra válida con aprobación por correo (31.654.000 COP) | `LISTO_PARA_OC` | — | ✔ con confirmación humana |
| sol-003 | Proveedor **bloqueado** (Papelería El Progreso) | `RECHAZADO` | C02 | ✘ (HTTP 422 `APROBACION_INSUFICIENTE`) |
| sol-004 | **Tope excedido** (23.800.000 > 20.000.000 de CC-1001) | `ESCALADO` | C06 | ✘ (HTTP 422 `TOPE_APROBACION_EXCEDIDO`) |
| sol-005 | **Retroactiva**: factura 2026-11-11 < solicitud 2026-11-12 | `BLOQUEO_DESVIO_PROCESO` | C09 | ✘ (HTTP 422 `POLITICA_RETROACTIVA`) |
| sol-006 | Retroactiva con IVA 5% (IV05) | `BLOQUEO_DESVIO_PROCESO` | C09 | ✘ (HTTP 422 `POLITICA_RETROACTIVA`) |

## 4. Confirmación humana (Human-in-the-Loop)

La emisión de una OC es **irreversible**: por eso está protegida por una cadena de candados
independientes; si uno falla, no hay emisión.

1. **Candado de esquema** (`src/domain/schemas.ts`): `confirmado_por_humano` es `z.literal(true)`.
   Un `false`, `undefined` o `"true"` se rechaza antes de llegar al caso de uso, y la herramienta
   responde `CONFIRMACION_HUMANA_REQUERIDA` para que el LLM pida la aprobación al humano.
2. **Candado del orquestador** (`src/agent/orchestrator.ts`): la UI solo envía
   `confirmacionHumana` cuando el humano pulsó **Aprobar y Emitir OC**; si no, el orquestador
   reescribe `confirmado_por_humano: false` en los argumentos del LLM aunque el modelo insista.
3. **Candado del caso de uso** (`EmitirOrdenCompra`): revalida los 10 controles **en el instante de
   la emisión** (defensa contra cambios de maestros entre la validación mostrada y el clic) y solo
   emite con veredicto `LISTO_PARA_OC`; en caso contrario audita el intento y lanza el error de
   dominio correspondiente.
4. **Auditoría append-only** (`data/decisiones.json`): cada aprobación/rechazo registra quién,
   cuándo, el veredicto vigente y la OC resultante; incluso los intentos bloqueados automáticamente.

### Flujo de la interfaz (una sola vista, 3 columnas)

```
Bandeja (izquierda)      Detalle + Controles C01–C10 (centro)        Chat + Confirmación (derecha)
─────────────────        ────────────────────────────────────        ─────────────────────────────
sol-001..sol-006    →    Expediente (acordeón por documento)    →    Chat del agente (tool calls en
Paginación por cursor     Botón primario: «Ejecutar controles»        acordeón de trazas) + banner de
Estado de proceso         Resumen del veredicto + 10 controles        confirmación humana cuando el
                          en acordeón con evidencia                   veredicto es LISTO_PARA_OC
```

1. El usuario selecciona una solicitud → se carga el expediente (divulgación progresiva: los
   documentos crudos quedan truncados dentro de acordeones).
2. Se ejecutan los controles → la tarjeta central muestra veredicto, totales y la evidencia de cada control.
3. Si es `LISTO_PARA_OC`, aparece el banner con **«✔ Aprobar y Emitir OC»** (esmeralda) y
   **«✖ Rechazar»** (rojo). Ambos abren un **modal de confirmación crítica** que pide el nombre del
   aprobador (y motivo obligatorio al rechazar), con `Enter` para confirmar y `Esc` para cancelar.
4. Aprobar → `POST /api/v1/ordenes-compra {decision:"APROBAR"}` → emisión idempotente en el SAP
   simulado + registro en auditoría + toast de éxito + chat actualizado.
5. Rechazar → `POST /api/v1/ordenes-compra {decision:"RECHAZAR"}` → solo auditoría, nunca toca SAP.

### Contratos de la API (versionados)

| Método y ruta | Purpose | Errores mapeados |
|---|---|---|
| `GET /health` | Salud del servicio y estado del LLM. | — |
| `POST /api/v1/auth/login` | Autenticación con `node:crypto` (SHA-256 + `timingSafeEqual`); bloqueo en memoria tras 5 fallos por 5 min; cookie `HttpOnly; SameSite=Lax; Path=/` firmada HMAC-SHA256 (12 h). | 400 `ENTRADA_INVALIDA`, 401 `CREDENCIALES_INVALIDAS`, 429 `BLOQUEO_POR_INTENTOS` |
| `POST /api/v1/auth/logout` | Limpia la cookie de sesión. | — |
| `GET /api/v1/auth/me` | Perfil autenticado `{usuario, nombre, rol}`. | 401 `NO_AUTENTICADO` |
| `GET /api/v1/solicitudes?cursor&limit` | Bandeja paginada por cursor (máx. 50). | 400 `ENTRADA_INVALIDA` |
| `GET /api/v1/solicitudes/:id` | Expediente con documentos truncados. | 404 `SOLICITUD_NO_ENCONTRADA`, 400 `EXPEDIENTE_INVALIDO` |
| `POST /api/v1/solicitudes/:id/validar` | Ejecuta los controles C01–C10. | 404 / 422 según control fallido |
| `POST /api/v1/agent/chat` | Chat stateless con tool calling (o ruta determinista). | 400 / 409 / 502 |
| `POST /api/v1/ordenes-compra` | Decisión humana: emite (APROBAR) o audita (RECHAZAR). | 409 `CONFIRMACION_HUMANA_REQUERIDA`, 422 por control, 502 SAP |
| `GET /api/v1/ordenes-compra` | Órdenes emitidas en el SAP simulado. | — |
| `GET /api/v1/auditoria` | Decisiones humanas (evidencia de control interno). | — |

## 5. Herramientas del agente (tool calling)

El agente conversacional (SDK `openai`, `temperature 0.1`, máx. 6 iteraciones y timeout por llamada)
dispone de 4 herramientas declaradas en JSON Schema (`TOOLS_OPENAI`). Ninguna lanza excepciones:
devuelven `{ok:true,...}` o `{ok:false,codigo,mensaje}` para que el modelo razone y reintente.

| Herramienta | Función | Notas de seguridad |
|---|---|---|
| `listar_solicitudes` | Bandeja paginada por cursor (1–50). | nunca lista sin límite |
| `leer_expediente_solicitud` | Expediente completo: correo, solicitud, cotización, aprobación, factura. | entrada `zod .strict()` |
| `validar_maestros_y_controles` | Ejecuta los controles C01–C10; **única fuente de verdad** sobre la elegibilidad. | devuelve `instruccion` que prohíbe emitir si no es `LISTO_PARA_OC` |
| `crear_orden_compra_sap` | Emite la OC con `confirmado_por_humano: enum[true]`. | doble candado + idempotencia |

**Degradación segura:** sin `LLM_API_KEY`, o si el proveedor falla, el orquestador activa la ruta
determinista (valida la solicitud del contexto y redacta la respuesta con los controles), de modo
que la UI siempre obtiene veredicto y propuesta.

## 6. Pruebas y demo

| Comando | Qué hace |
|---|---|
| `npm test` | Ejecuta las **4 suites** (`tests/dominio-controles.test.ts`, `tests/herramientas-oc.test.ts`, `tests/aplicacion-emision.test.ts`, `tests/interfaz-auth.test.ts`) con `node:test` + tsx: **65 pruebas**. |
| `npm run demo` | Auditoría determinista de los 6 casos (sol-001..sol-006) invocando directamente `src/tools/oc.ts`, sin LLM y con `dataDir` temporal; valida idempotencia y bloqueos. |
| `npm run typecheck` | `tsc --noEmit` en modo estricto (incluye `tests/`). |
| `npm run dev` | Levanta el servidor en `http://localhost:3000` con la UI en `/`. |

**Cobertura funcional de las suites**

- `dominio-controles.test.ts`: motor puro C01–C10 (expedientes y maestros en memoria), precedencia de
  veredictos, propuesta de OC, aritmética entera y redondeo half-up del IVA.
- `herramientas-oc.test.ts`: las 4 herramientas contra el contenedor real (fixtures + `dataDir`
  temporal), paginación por cursor, validación `.strict()`, matriz de veredictos sol-001..sol-006,
  candado de confirmación humana, idempotencia y despachador `ejecutarHerramienta`.
- `aplicacion-emision.test.ts`: sin confirmación humana no se toca SAP ni auditoría; emisión e
  idempotencia (misma OC, sin duplicados ni auditoría extra); revalidación que bloquea sol-003/sol-004/sol-005
  pese a la confirmación; rechazo humano con evidencia; clave de idempotencia determinista.

## 7. Guía de despliegue

### 7.1 Local (desarrollo)

```bash
cp .env.example .env      # configurar LLM_* (opcional: sin llave funciona el modo determinista)
npm install
npm test                  # 65 pruebas
npm run dev               # http://localhost:3000
```

Variables de entorno (ver `.env.example`; ninguna credencial vive en el código):

| Variable | Default | Descripción |
|---|---|---|
| `PORT` | `3000` | Puerto HTTP de Fastify. |
| `LLM_BASE_URL` | `https://api.openai.com/v1` | Endpoint compatible con la API de OpenAI. |
| `LLM_API_KEY` | *(sin valor)* | Token inyectado en runtime; sin él, ruta determinista. |
| `LLM_MODEL` | `gpt-4o-mini` | Modelo con soporte de tool calling. |
| `FIXTURES_DIR` | `fixtures/reto-03` | Maestros SAP y expedientes. |
| `DATA_DIR` | `data` | Persistencia del SAP simulado + auditoría. |
| `PROMPT_PATH` | `agent/prompt.md` | System prompt versionado del agente. |
| `MAX_BODY_BYTES` | `1048576` | Límite anti-DoS del body HTTP. |
| `LLM_TIMEOUT_MS` | `45000` | Timeout por llamada al LLM. |
| `MAX_TOOL_ITERATIONS` | `6` | Vueltas máximas del ciclo de herramientas. |

### 7.2 Contenedor (multi-stage, non-root, imagen mínima)

El servicio es **stateless** (estado solo en `DATA_DIR`, montable como volumen), por lo que funciona
igual en Docker Compose (VPS) o en Terraform/OpenTofu (OCI). Ejemplo de `Dockerfile` alineado con la
política de seguridad (multi-stage, alpine, usuario sin privilegios):

```dockerfile
# ---- Etapa de build --------------------------------------------------------
FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY demo.ts agent fixtures ./
RUN npm run build

# ---- Etapa de runtime ------------------------------------------------------
FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && chown -R node:node /app
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node public ./public
COPY --chown=node:node agent ./agent
COPY --chown=node:node fixtures ./fixtures
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["node", "dist/src/server.js"]
```

`docker-compose.yml` (Hostinger VPS u otro host):

```yaml
services:
  agente-oc:
    build: .
    restart: unless-stopped
    env_file: .env
    ports: ["3000:3000"]
    volumes:
      - datos-agente-oc:/app/data      # SAP simulado + auditoría (persistencia explícita)
volumes:
  datos-agente-oc:
```

### 7.3 Notas operativas

- **Stateless:** se puede escalar horizontalmente detrás de un balanceador; el historial del chat
  vive en el cliente y el estado de negocio solo en `DATA_DIR`.
- **Patrones SAP simulados:** `numero_oc → EBELN (45000xxxxx)`, `tax_code → MWSKZ (I1/I2/I0)`,
  `vendor → LIFNR derivado del NIT`, `pmt_terms → ZTERM`, `cost_center → KOSTL`. El adaptador real
  solo necesita reemplazar `SapSimuladoAdapter` por un cliente OData/BAPI que implemente el mismo
  puerto `OrdenesCompraRepository`.
- **Seguridad:** validación estricta en la frontera, secretos solo por entorno, errores sin stack
  traces, logs con redacción de `api_key`/tokens y escritura JSON atómica con lock.
- **Rendimiento:** paginación por cursor en todos los listados, lectura una-página+1 para el cursor,
  `Promise.all` para I/O paralelo, timeout explícito en llamadas externas y cache TTL de expedientes.

---

*Documento generado para el Reto 3 de Periferia · Arquitectura hexagonal · TypeScript estricto ·
Confirmación humana obligatoria para emitir órdenes de compra.*




