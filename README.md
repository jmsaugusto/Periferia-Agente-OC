# Agente Conversacional de Ordenes de Compra (SAP Simulado) - Reto 03

Solucion del Reto 3 (Periferia IT Group): agente conversacional con arquitectura hexagonal en TypeScript para la preparacion, validacion determinista (RC1-RC10), trazabilidad documental y emision controlada de Ordenes de Compra sobre SAP simulado, con confirmacion humana obligatoria.

## Despliegue en Vivo
* URL: http://179.236.89.224
* Usuario: jmoreno
* Contrasena: PerifReto#3*

## Ejecucion Local
* Instalar: npm install
* Configurar: cp .env.example .env
* Demo determinista (6 casos oficiales): npx tsx demo.ts
* Pruebas automatizadas (11/11 en verde): npm test
* Servidor web y API: npm run dev

## Estructura
* agent/prompt.md: Prompt maestro del agente
* src/domain/: Motor puro de reglas de control (RC1-RC10)
* src/tools/oc.ts: Herramientas deterministas (oc_leer_paquete, oc_validar, oc_construir_payload, oc_generar_evidencia, oc_crear)
* src/knowledge/ordenes-compra.md: Base de conocimiento
* modulo/: Modulo autocontenido (agent.md, tools/oc.ts, skill/ordenes-compra/SKILL.md)
* SOLUCION.md: Documentacion tecnica completa
