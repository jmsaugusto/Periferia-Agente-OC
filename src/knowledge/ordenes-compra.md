# Conocimiento del proceso — Órdenes de compra en Periferia (fuente: PRD 1 y 7.3)

Toda compra llega a administración por correo con tres piezas: el Excel de
solicitud, la cotización del proveedor y el correo de aprobación del líder. La
analista digita a mano en SAP proveedor, descripción, centro de costos, subárea,
valor, indicador de IVA, aprobador y condiciones de pago, y adjunta la
aprobación en PDF. Este proceso se repite por cada factura que entra.

Hallazgo de control: con frecuencia la OC se crea **después** de recibir la
factura (compra retroactiva) y la cotización se salta. Todo caso con factura
anterior a la solicitud se marca como retroactiva y se reporta al log de
control para que la dirección lo mida.

## Reglas de control (aplicadas por las herramientas, no por el modelo)

| # | Regla | Consecuencia |
|---|---|---|
| RC1 | El proveedor existe en el maestro (por NIT, o por nombre normalizado si falta el NIT) y está activo. | Bloqueo |
| RC2 | La aprobación existe, contiene "Aprobado" y viene de un aprobador listado para ese centro de costo. | Bloqueo |
| RC3 | `valor_total` no excede el tope del aprobador para ese centro. | Bloqueo |
| RC4 | La subárea pertenece al centro de costo. | Bloqueo |
| RC5 | La cotización concilia con la solicitud (desviación ≤ 2 %). Si difiere o falta, se pide confirmación con ambos valores. | Confirmación |
| RC6 | Si falta el indicador de IVA, se deriva del proveedor (`indicador_iva_default`) y se pide confirmación. | Confirmación + derivado |
| RC7 | Si faltan las condiciones de pago, se derivan del proveedor y solo se informan. | Derivado |
| RC8 | Factura con fecha anterior a la solicitud → OC retroactiva: confirmación y marca en el log de control. | Confirmación |
| RC9 | La fecha de aprobación debe ser ≥ a la de la solicitud; si no, se pide confirmación. | Confirmación |
| RC10 | `cantidad × valor_unitario` debe igualar `valor_total` (± 1 unidad monetaria). | Bloqueo |

## Payload de la OC (7.4): trazabilidad de cada campo

- `referencia`: `solicitud_id` y `correo_id` del paquete; `cotizacion_ref` del encabezado de la cotización.
- `sociedad` y `organizacion_compras`: fijas en `1000` (configuración del PRD).
- `proveedor`: `codigo_sap`, NIT y nombre tomados del maestro de proveedores.
- `condiciones_pago`: de la solicitud o derivadas del proveedor (RC7).
- `aprobador`: email del maestro de centros de costo, fecha del correo de aprobación y `evidencia_sha256` del PDF/txt de evidencia.
- `posiciones[0]`: descripción truncada a 40 caracteres (límite SAP), cantidad, `precio_unitario`, centro de costo y subárea de la solicitud; `unidad` en `UN`; indicador de IVA de la solicitud o derivado (RC6).
- `excepciones`: una entrada por cada confirmación pendiente, por la retroactividad y por cada valor derivado, con `confirmado_por` sellado al momento de la emisión confirmada.

Los montos son enteros en COP; el IVA se redondea half-up una sola vez.
