---
name: ordenes-compra
description: Reglas de control RC1-RC10, maestros SAP, derivacion de IVA/condiciones de pago y gestion de OC retroactivas.
---

# Conocimiento del proceso â€” Ã“rdenes de compra en Periferia (fuente: PRD 1 y 7.3)

Toda compra llega a administraciÃ³n por correo con tres piezas: el Excel de
solicitud, la cotizaciÃ³n del proveedor y el correo de aprobaciÃ³n del lÃ­der. La
analista digita a mano en SAP proveedor, descripciÃ³n, centro de costos, subÃ¡rea,
valor, indicador de IVA, aprobador y condiciones de pago, y adjunta la
aprobaciÃ³n en PDF. Este proceso se repite por cada factura que entra.

Hallazgo de control: con frecuencia la OC se crea **despuÃ©s** de recibir la
factura (compra retroactiva) y la cotizaciÃ³n se salta. Todo caso con factura
anterior a la solicitud se marca como retroactiva y se reporta al log de
control para que la direcciÃ³n lo mida.

## Reglas de control (aplicadas por las herramientas, no por el modelo)

| # | Regla | Consecuencia |
|---|---|---|
| RC1 | El proveedor existe en el maestro (por NIT, o por nombre normalizado si falta el NIT) y estÃ¡ activo. | Bloqueo |
| RC2 | La aprobaciÃ³n existe, contiene "Aprobado" y viene de un aprobador listado para ese centro de costo. | Bloqueo |
| RC3 | `valor_total` no excede el tope del aprobador para ese centro. | Bloqueo |
| RC4 | La subÃ¡rea pertenece al centro de costo. | Bloqueo |
| RC5 | La cotizaciÃ³n concilia con la solicitud (desviaciÃ³n â‰¤ 2 %). Si difiere o falta, se pide confirmaciÃ³n con ambos valores. | ConfirmaciÃ³n |
| RC6 | Si falta el indicador de IVA, se deriva del proveedor (`indicador_iva_default`) y se pide confirmaciÃ³n. | ConfirmaciÃ³n + derivado |
| RC7 | Si faltan las condiciones de pago, se derivan del proveedor y solo se informan. | Derivado |
| RC8 | Factura con fecha anterior a la solicitud â†’ OC retroactiva: confirmaciÃ³n y marca en el log de control. | ConfirmaciÃ³n |
| RC9 | La fecha de aprobaciÃ³n debe ser â‰¥ a la de la solicitud; si no, se pide confirmaciÃ³n. | ConfirmaciÃ³n |
| RC10 | `cantidad Ã— valor_unitario` debe igualar `valor_total` (Â± 1 unidad monetaria). | Bloqueo |

## Payload de la OC (7.4): trazabilidad de cada campo

- `referencia`: `solicitud_id` y `correo_id` del paquete; `cotizacion_ref` del encabezado de la cotizaciÃ³n.
- `sociedad` y `organizacion_compras`: fijas en `1000` (configuraciÃ³n del PRD).
- `proveedor`: `codigo_sap`, NIT y nombre tomados del maestro de proveedores.
- `condiciones_pago`: de la solicitud o derivadas del proveedor (RC7).
- `aprobador`: email del maestro de centros de costo, fecha del correo de aprobaciÃ³n y `evidencia_sha256` del PDF/txt de evidencia.
- `posiciones[0]`: descripciÃ³n truncada a 40 caracteres (lÃ­mite SAP), cantidad, `precio_unitario`, centro de costo y subÃ¡rea de la solicitud; `unidad` en `UN`; indicador de IVA de la solicitud o derivado (RC6).
- `excepciones`: una entrada por cada confirmaciÃ³n pendiente, por la retroactividad y por cada valor derivado, con `confirmado_por` sellado al momento de la emisiÃ³n confirmada.

Los montos son enteros en COP; el IVA se redondea half-up una sola vez.

