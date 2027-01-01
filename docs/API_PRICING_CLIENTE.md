# API de Pricing — Guía de Integración

Documento de integración para el consumo de la información de precios relevados.
Describe el endpoint disponible, la autenticación, los parámetros de consulta, la
estructura de la respuesta y el detalle de cada campo.

> **Versión:** 1.1
> **Base URL:** `https://api.meganalytics.net`
> **Formato:** JSON (UTF-8)

---

## 1. Autenticación

Todas las solicitudes deben incluir una clave de API en el encabezado HTTP
`X-API-Key`. La clave es provista por nuestro equipo y es personal e intransferible.

```
X-API-Key: <clave-provista>
```

### Credencial asignada

```
X-API-Key: 0403c7bfe34b10fa28d7bc52d98b8a32b0605194d3925b65cf326ee3a1a3fa63
```

> **Confidencial:** esta clave es secreta. No debe compartirse públicamente ni
> publicarse en repositorios o sistemas de terceros. Ante una posible filtración,
> solicitar su rotación a nuestro equipo.

Si la clave falta o es inválida, el servicio responde con `ProcesadoOk: false` y el
detalle correspondiente en el campo `Error` (ver sección [Manejo de errores](#7-manejo-de-errores)).

---

## 2. Endpoint

```
GET /v1/data/pricing
```

Devuelve los registros de pricing relevados, ordenados de la fecha más reciente a la
más antigua (por `Fecha_Relevamiento` y, dentro de cada fecha, por `Pricing_Id`, de mayor
a menor). Incluye los registros dados de baja, con `fl_borrado = "1"` (ver
[Registros dados de baja](#54-registros-dados-de-baja-fl_borrado)). La respuesta admite
**paginación** para permitir el consumo parcial de grandes volúmenes de información.

### Prueba rápida (sin filtros)

Para verificar la conexión y la credencial, la forma más simple es pedir la primera
página **sin ningún filtro**: siempre devuelve los datos más recientes disponibles.

```bash
curl -H "X-API-Key: <clave-provista>" \
  "https://api.meganalytics.net/v1/data/pricing?page=1&limit=100"
```

### Ejemplo con filtro de fechas

Al filtrar por fecha, usar un rango **dentro del período disponible**: la API entrega
registros con `Fecha_Relevamiento` desde el 31/07/2026. Ajustar `from` / `to` al período
que se desea consultar:

```bash
curl -H "X-API-Key: <clave-provista>" \
  "https://api.meganalytics.net/v1/data/pricing?from=2026-08-03&to=2026-08-05&page=1&limit=100"
```

> **Importante:** un rango de fechas sin datos (por ejemplo, anterior al 31/07/2026)
> devuelve `ProcesadoOk: true` con `PriceData: []`. Esto **no es un
> error**: significa que no hay registros para ese filtro. Ver la sección
> [Solución de problemas](#71-solución-de-problemas-comunes).

### Cómo probar la API

- **Postman / Insomnia / código:** agregar el header `X-API-Key` con la clave provista
  (el nombre del header debe ser exactamente `X-API-Key`). Es la forma recomendada.
- **Navegador:** pegar la URL directamente en el navegador **no funciona**, porque no
  permite enviar el header `X-API-Key` y la respuesta será `401`. Usar Postman/Insomnia
  o `curl`.
- **PowerShell (Windows):** `curl` es un alias de `Invoke-WebRequest` y **no** entiende
  `-H`. Usar `curl.exe` y encerrar la URL entre comillas (el `&` de la query rompe el
  comando si no está entrecomillado):

```powershell
curl.exe -H "X-API-Key: <clave-provista>" "https://api.meganalytics.net/v1/data/pricing?page=1&limit=100"
```

---

## 3. Parámetros de consulta

Todos los parámetros son **opcionales**. Si no se envía ninguno, se devuelve la
primera página con el conjunto de datos más reciente.

| Parámetro | Tipo | Default | Descripción |
|-----------|------|---------|-------------|
| `page` | entero | `1` | Número de página a consultar. |
| `limit` | entero | `100` | Cantidad de registros por página (máximo `1000`). |
| `from` | fecha `YYYY-MM-DD` | — | Fecha de relevamiento desde (inclusive). |
| `to` | fecha `YYYY-MM-DD` | — | Fecha de relevamiento hasta (inclusive). |
| `supermarket` | texto | — | Cadena/s a filtrar, por su identificador (ej. `maxi-carrefour`) o por el nombre que figura en el campo `Cadena` (ej. `MAXI CARREFOUR`), sin distinguir mayúsculas de minúsculas. Admite múltiples separadas por coma y se pueden combinar ambas formas, ej. `coto,carrefour` o `maxi-carrefour,LA ANONIMA`. Un valor que no corresponde a ninguna cadena no devuelve registros. |
| `canal` | texto | — | Canal a filtrar, ej. `SPM NACIONAL`, `SPM REGIONAL`, `MAY NACIONAL`. |
| `ean` | texto | — | Filtra por un EAN puntual. |
| `modificados_desde` | fecha y hora ISO 8601 | — | Devuelve los registros creados, modificados o dados de baja desde ese momento (inclusive), sea cual sea su `Fecha_Relevamiento`. Sin zona horaria se toma la hora de Argentina. Ver 3.1. |

> **Particionamiento por período:** se recomienda combinar `from` / `to` con la
> paginación para procesar la información en bloques manejables (por ejemplo, un día
> o una semana por vez).

### 3.1 Carga incremental con `modificados_desde`

`modificados_desde` permite mantener la base al día descargando solo lo que cambió, sin
volver a pedir días completos.

**Formato.** Fecha y hora, separadas por una `T`: `2027-01-05T08:00`, `2027-01-05T08:00:00`
o con zona horaria, `2027-01-05T08:00:00-03:00` o `2027-01-05T11:00:00Z`. Sin zona horaria
se toma la hora de Argentina. Una fecha sin hora (`2027-01-05`) no es válida y devuelve
`400`. Si la zona horaria lleva `+`, enviarlo codificado como `%2B`.

**Primera carga.** Con una fecha y hora anterior a la incorporación de este parámetro (por
ejemplo, `modificados_desde=2026-01-01T00:00:00`), la consulta devuelve todos los
registros, con las columnas `Fuente` y `fl_borrado`, incluidos los dados de baja. Se
recomienda pedirla **de a una cadena por vez** (`supermarket`), en páginas de 1.000
registros (`limit=1000`, el máximo). Sin el filtro por cadena, las últimas páginas de la
consulta completa pueden superar el tiempo máximo de respuesta. La lista de cadenas es la
del campo `Cadena`.

**Cargas siguientes.** Usar como `modificados_desde` la fecha y hora en que **empezó** la
descarga anterior, no la del último registro recibido: así se incluye también lo que cambió
mientras se descargaba. Actualizar cada registro por su `Pricing_Id`: un mismo registro
puede llegar más de una vez, y vale el último recibido.

```bash
# Primera carga, una cadena (página 1; repetir hasta TotalPaginas y seguir con la próxima cadena)
curl -H "X-API-Key: <clave-provista>" \
  "https://api.meganalytics.net/v1/data/pricing?modificados_desde=2026-01-01T00:00:00&supermarket=carrefour&page=1&limit=1000"
# Carga siguiente: lo que cambió desde que empezó la descarga anterior
curl -H "X-API-Key: <clave-provista>" \
  "https://api.meganalytics.net/v1/data/pricing?modificados_desde=2027-01-05T08:00:00-03:00&page=1&limit=1000"
```

**Con otros filtros.** `modificados_desde` se combina con `supermarket`, `canal` y `ean`.
Con `from` o `to`, devuelve solo lo que cambió dentro de ese rango de `Fecha_Relevamiento`.
Los registros con `Fecha_Relevamiento` anterior al 31/07/2026 que ya figuran en su base se
informan dados de baja y solo llegan con `modificados_desde` sin `from` ni `to`.

Un registro puede llegar con `modificados_desde` aunque su `Fecha_Modificacion` sea
anterior a esa fecha: pasa con los registros que se informan solo para completar `Fuente` y
`fl_borrado`, sin otros cambios.

---

## 4. Estructura de la respuesta

La respuesta es un objeto con la siguiente estructura:

```json
{
  "ProcesadoOk": true,
  "Error": "",
  "PriceData": [
    {
      "Pricing_Id": "1024",
      "Fecha_Creacion": "2025-10-06T09:15:00.000Z",
      "Fecha_Modificacion": "2025-10-06T09:15:00.000Z",
      "Fecha_Relevamiento": "2025-10-06",
      "Provincia": "MENDOZA",
      "Zona": "OESTE",
      "Mes": "Octubre del 2025",
      "Semana": "40",
      "Canal": "SPM REGIONAL",
      "Cadena": "ATOMO",
      "Categoria": "AERO",
      "Subcategoria": "DESINF",
      "Fabricante": "S.C. JOHNSON Y SON S.A.I.C.",
      "Marca": "LYSOFORM",
      "Formato": "360",
      "Variedad": "OR",
      "Suplencias": "TITULAR",
      "Descripcion_Para_Forms": "AERO DESINF LYSOFORM 360 OR",
      "EAN": "7790520995285",
      "Desc_Sku_Sitio": "DESINF.AMBIENTE LYSOFORM ORIGINAL 360 ML.",
      "Estado": "Disponible",
      "Precio_Regular": "3648",
      "Precio_c_Oferta_1": "2999",
      "Precio_c_Oferta_2": "",
      "Promocion_1": "2da unidad al 70%",
      "Promocion_2": "",
      "Descuento_Unitario": "0.1779",
      "URL": "https://www.atomoconviene.com/...",
      "Precio_Mas_Bajo": "2999",
      "PRECIO_TGT_SPM": "3450",
      "PRECIO_TGT_WHS": "",
      "PRECIO_TGT_WHS_REG": "",
      "DIFF_VS_EDP": "6%",
      "IDX_VS_COMPETENCIA": "8%",
      "IX_TARGET_VS_COMPETENCIA": "100",
      "PESO_PRODUCTO_EN_CATEGORIA": "0.18",
      "NUEVA_CATEGORIZACION": "AERO_DESINF_332_A1",
      "Index_Competencia": "",
      "Marca_Competencia": "",
      "Fuente": "Web",
      "fl_borrado": "0"
    },
    {
      "Pricing_Id": "1025",
      "Fecha_Creacion": "2025-10-06T09:16:00.000Z",
      "Fecha_Modificacion": "2025-10-06T09:16:00.000Z",
      "Fecha_Relevamiento": "2025-10-06",
      "Provincia": "MENDOZA",
      "Zona": "OESTE",
      "Mes": "Octubre del 2025",
      "Semana": "40",
      "Canal": "SPM REGIONAL",
      "Cadena": "ATOMO",
      "Categoria": "AERO",
      "Subcategoria": "DESINF",
      "Fabricante": "S.C. JOHNSON Y SON S.A.I.C.",
      "Marca": "GLADE",
      "Formato": "360",
      "Variedad": "OR",
      "Suplencias": "",
      "Descripcion_Para_Forms": "AERO DESINF GLADE 360 OR",
      "EAN": "7794000123456",
      "Desc_Sku_Sitio": "DESINF.AMBIENTE GLADE ORIGINAL 360 ML.",
      "Estado": "Sin stock",
      "Precio_Regular": "",
      "Precio_c_Oferta_1": "",
      "Precio_c_Oferta_2": "",
      "Promocion_1": "",
      "Promocion_2": "",
      "Descuento_Unitario": "",
      "URL": "https://www.atomoconviene.com/...",
      "Precio_Mas_Bajo": "",
      "PRECIO_TGT_SPM": "",
      "PRECIO_TGT_WHS": "",
      "PRECIO_TGT_WHS_REG": "",
      "DIFF_VS_EDP": "",
      "IDX_VS_COMPETENCIA": "",
      "IX_TARGET_VS_COMPETENCIA": "",
      "PESO_PRODUCTO_EN_CATEGORIA": "0.18",
      "NUEVA_CATEGORIZACION": "AERO_DESINF_332_A1",
      "Index_Competencia": "",
      "Marca_Competencia": "",
      "Fuente": "Web",
      "fl_borrado": "0"
    }
  ],
  "Paginacion": {
    "Pagina": 1,
    "Limite": 100,
    "TotalRegistros": 3900,
    "TotalPaginas": 39
  }
}
```

### Campos del nivel raíz

| Campo | Tipo | Descripción |
|-------|------|-------------|
| `ProcesadoOk` | booleano | `true` si la consulta se procesó correctamente; `false` ante un error. |
| `Error` | texto | Mensaje de error. Cadena vacía (`""`) cuando `ProcesadoOk` es `true`. |
| `PriceData` | arreglo | Listado de registros de pricing (ver sección 5). Arreglo vacío si no hay datos. |
| `Paginacion` | objeto | Metadatos de paginación (ver sección 6). |

> **Importante:** todos los valores dentro de `PriceData` se entregan como **texto
> (string)**, incluso los numéricos (precios, semana, etc.), tal como fue solicitado.

---

## 5. Detalle de los campos de `PriceData`

| Campo | Obligatorio | Descripción | Ejemplo |
|-------|:-----------:|-------------|---------|
| `Pricing_Id` | Sí | Identificador único e incremental del registro. Un registro conserva su `Pricing_Id` aunque se modifique o se dé de baja. | `"1024"` |
| `Fecha_Creacion` | Sí | Fecha y hora en que el registro se publicó en la base que sirve la API (ISO 8601), no la hora del relevamiento: un registro que se publica con demora tiene la fecha de su publicación, para que una carga incremental no lo omita. Los registros ya entregados conservan su fecha de creación. | `"2025-10-06T09:15:00.000Z"` |
| `Fecha_Modificacion` | Sí | Fecha y hora de la última modificación del registro (ISO 8601). Cambia cuando cambia cualquier valor que entrega la API o `fl_borrado`. En un registro sin modificaciones es igual a `Fecha_Creacion`. | `"2025-10-06T09:15:00.000Z"` |
| `Fecha_Relevamiento` | Sí | Fecha (sin hora) en que se relevó el precio. Generalmente coincide con el día de `Fecha_Creacion`, o es anterior si el registro se publicó con demora. Es el campo sobre el que operan los filtros `from` / `to`. | `"2025-10-06"` |
| `Provincia` | Sí | Provincia de la sucursal relevada. En relevamiento presencial sale de la visita: la provincia cargada, o la localidad si la provincia quedó vacía (ahí el relevador anota la región, p. ej. `CHACO`). | `"MENDOZA"` |
| `Zona` | Sí | Zona geográfica. En relevamiento presencial es la localidad/región de la visita (`CHACO`, `CUYO`, `POSADAS`…), no la zona por defecto de la cadena. | `"OESTE"` |
| `Mes` | Sí | Mes del relevamiento en formato legible. | `"Octubre del 2025"` |
| `Semana` | Sí | Número de semana del año. | `"40"` |
| `Canal` | Sí | Canal comercial. | `"SPM REGIONAL"` |
| `Cadena` | Sí | Nombre de la cadena. | `"ATOMO"` |
| `Categoria` | Sí | Categoría del producto. | `"AERO"` |
| `Subcategoria` | Sí | Subcategoría del producto. | `"DESINF"` |
| `Fabricante` | Sí | Empresa fabricante. | `"S.C. JOHNSON Y SON S.A.I.C."` |
| `Marca` | Sí | Marca del producto. | `"LYSOFORM"` |
| `Formato` | Sí | Formato/medida del producto. | `"360"` |
| `Variedad` | Sí | Variedad del producto. | `"OR"` |
| `Suplencias` | Sí | Marca de suplencia del producto según la lista del cliente: `"TITULAR"` (ítem de referencia), `"SUPLENTE"` (reemplazo) o `""` (vacío) para los productos que el cliente no clasificó. | `"TITULAR"` |
| `Descripcion_Para_Forms` | Sí | Descripción normalizada del producto. | `"AERO DESINF LYSOFORM 360 OR"` |
| `EAN` | Sí | Código de barras (EAN-13). | `"7790520995285"` |
| `Desc_Sku_Sitio` | Sí | Descripción del producto tal como figura en el sitio relevado. | `"DESINF.AMBIENTE LYSOFORM ORIGINAL 360 ML."` |
| `Estado` | Sí | Estado del relevamiento del registro. `Disponible` indica un precio real; cualquier otro valor indica que ese día no hubo precio y explica el motivo (ver [Estados](#51-estados-del-registro-estado)). | `"Disponible"` |
| `Precio_Regular` | Sí | Precio regular, el habitual de la cadena. **Puede venir vacío (`""`)** cuando `Estado` ≠ `"Disponible"`, y también en un producto disponible cuando la fuente mostró solo el precio de oferta y no hay un regular conocido de esa cadena en los últimos 30 días (ver 5.2). | `"3648"` |
| `Precio_c_Oferta_1` | Sí | Precio con la promoción de `Promocion_1`. En una promoción por cantidad (`"2do al 70%"`, `"3x2"`) es el precio por unidad llevando la cantidad de la promoción. Si la cadena muestra un precio tachado, lleva el precio de venta (o el de la promoción, si es más bajo); sin una promoción del producto, `Promocion_1` dice `"Rebaja directa"`. **Vacío (`""`)** si no hay precio tachado ni promoción del producto (ver 5.3). | `"2999"` |
| `Precio_c_Oferta_2` | Sí | Precio con la promoción de `Promocion_2`, calculado igual que `Precio_c_Oferta_1`, sea del producto, de tarjeta, de medio de pago o de un programa de clientes (ver 5.3). **Vacío (`""`)** si `Promocion_2` viene vacío. | `""` |
| `Promocion_1` | Sí | Descripción de la promoción del producto. `"Rebaja directa"` cuando el sitio de la cadena muestra un precio tachado y el producto no tiene una promoción propia. **Vacío (`""`)** si el producto no tiene una promoción propia ni precio tachado, aunque tenga una de tarjeta o de un programa de clientes (ver 5.3). | `"2da unidad al 70%"` |
| `Promocion_2` | Sí | Una segunda promoción del producto o, si no la hay, la promoción de tarjeta, de medio de pago o de un programa de clientes (ver 5.3). **Vacío (`""`)** si no hay ninguna. | `""` |
| `Descuento_Unitario` | Sí | Descuento unitario efectivo (0 a 1) derivado de precio de lista vs. precio con oferta. **Vacío (`""`)** si no hay descuento. | `"0.1779"` |
| `URL` | Sí | URL de la página del producto relevada. | `"https://..."` |
| `Precio_Mas_Bajo` | Sí | El más bajo entre el precio de venta, `Precio_c_Oferta_1` y `Precio_c_Oferta_2`, incluido el precio con tarjeta o de clientes. **Puede venir vacío (`""`)** cuando `Estado` ≠ `"Disponible"`. | `"2999"` |
| `PRECIO_TGT_SPM` | Sí | Precio target de supermercado (de la Lista de Precios, canal `SPM`). Se completa **solo en registros de canal supermercado** (`Canal` = `SPM ...`); vacío en mayoristas. También vacío si el EAN no está en la lista. | `"8145"` |
| `PRECIO_TGT_WHS` | Sí | Precio target mayorista **nacional** (de la Lista de Precios, canal `MAY`). *Antes se llamaba `PRECIO_TGT_MAY`.* Se completa **solo en registros de mayoristas nacionales** (`Canal` = `MAY NACIONAL`); vacío en supermercados y en **mayoristas regionales** (esos usan `PRECIO_TGT_WHS_REG`). También vacío si el EAN no está en la lista. | `"7537"` |
| `PRECIO_TGT_WHS_REG` | Sí | Precio target mayorista **regional** (de la Lista de Precios, canal `MAY REG`). Se completa **solo en registros de mayoristas regionales** (`Canal` = `MAY REGIONAL`); vacío en el resto. También vacío si el EAN no está en la lista. | `"6980"` |
| `DIFF_VS_EDP` | Sí | Diferencia de `Precio_Regular` vs. el precio target EDP, como **porcentaje entero** (`"23%"`, `"-5%"`). Se usa el target del canal de la fila (`PRECIO_TGT_SPM`, `PRECIO_TGT_WHS` o `PRECIO_TGT_WHS_REG`; solo llega uno por canal). **Vacío (`""`)** si no hay `Precio_Regular` o no hay target. | `"6%"` |
| `IDX_VS_COMPETENCIA` | Sí | Índice de precio del competidor vs. el producto Ayudín equivalente, como **porcentaje entero**. Se completa **solo en filas de competidor** (`NUEVA_CATEGORIZACION` termina en `A1`), dividiendo por el `Precio_Regular` del producto Ayudín (`…A`) en el **mismo supermercado, misma fecha y misma `Fuente`** (si hay varios, el primero). Si en esa fuente no hay producto Ayudín ese día, se usa el del local, luego el de la web y, por último, el del folleto. **Vacío (`""`)** en filas Ayudín, sin precio, o sin equivalente. | `"8%"` |
| `IX_TARGET_VS_COMPETENCIA` | Sí | Índice objetivo vs. competencia provisto por el cliente, hardcodeado y matcheado por EAN. **Vacío (`""`)** para los EAN que el cliente no clasificó. | `"100"` |
| `PESO_PRODUCTO_EN_CATEGORIA` | Sí | Peso (participación) del producto dentro de su categoría, expresado como ratio (0 a 1). Dato de referencia provisto por el cliente y matcheado por EAN. **Vacío (`""`)** para los EAN que el cliente no clasificó. | `"0.18"` |
| `NUEVA_CATEGORIZACION` | Sí | Código de nueva categorización analítica del producto, provisto por el cliente y matcheado por EAN. **Vacío (`""`)** para los EAN que el cliente no clasificó. | `"AERO_DESINF_332_A1"` |
| `Index_Competencia` | Sí | *Legacy* — reemplazado por `IDX_VS_COMPETENCIA`. Se mantiene vacío por compatibilidad. | `""` |
| `Marca_Competencia` | Sí | *Legacy* — marca de competencia asociada. Se mantiene vacío por compatibilidad. | `""` |
| `Fuente` | Sí | Origen del precio: `"Web"` (sitio de la cadena), `"Folleto"` (folleto de la cadena) o `"Local"` (relevamiento presencial en el local). Ver 5.5. | `"Web"` |
| `fl_borrado` | Sí | Indicador de baja lógica: `"0"` para un registro vigente y `"1"` para uno dado de baja. Un registro entregado no deja de informarse: si deja de ser válido, se informa con `"1"` (ver 5.4). | `"0"` |

### 5.1 Estados del registro (`Estado`)

Cada producto relevado genera un registro por día, incluso cuando no se obtuvo un
precio. El campo `Estado` indica qué ocurrió en cada caso:

| `Estado` | Significado | Precio |
|----------|-------------|--------|
| `Disponible` | Precio relevado correctamente. | Presente |
| `Sin stock` | Producto sin stock confirmado ese día. | Vacío (o último precio conocido) |
| `En stock sin precio` | Relevamiento presencial: el producto estaba en la góndola, con stock, pero su precio no se pudo tomar. | Vacío |
| `No encontrado` | La página del producto no existe / fue dada de baja en el sitio. | Vacío |
| `Discontinuado` | Producto discontinuado o removido del catálogo de la cadena. | Vacío |

Todos los estados describen una **situación real del producto** (con precio, sin
stock, sin precio a la vista, o dado de baja). Solo se publican registros ya verificados.

Los inconvenientes del relevamiento (por ejemplo, un sitio que ese día no respondió) no
describen al producto y **no se publican como registros**. Por eso, un día en que un
producto no se pudo relevar en una cadena no tiene registro de ese producto en esa cadena:
la ausencia del registro indica que ese día no hay dato, no que el producto falte. Lo mismo
pasa cuando la cadena oculta el producto ese día sin darlo de baja (por ejemplo, su página
lleva al inicio del sitio): eso no alcanza para saber si tiene stock, y no hay registro. Si
un registro ya entregado resulta ser uno de esos casos, no desaparece: se informa con
`fl_borrado = "1"` (ver 5.4).

> **Recomendación:** filtrar por `Estado == "Disponible"` cuando solo se necesiten
> precios efectivos; conservar los demás estados para conocer el motivo de los días sin
> precio.

### 5.2 Cuando la fuente muestra solo el precio de oferta

Algunas fuentes publican el precio de oferta sin el precio habitual. La regla es la misma en
todas las cadenas, web o folleto:

- un **folleto** que trae un solo precio;
- una **página web** con un cartel de oferta (por ejemplo `"En oferta"` o `"Folleto Maxi"`)
  que no trae precio tachado ni un precio, porcentaje o cantidad propios.

En esos registros:

- `Precio_Regular` lleva el precio regular del producto en esa cadena ese mismo día (de su web o
  de la visita al local) o, si ese día no hay, el último de los últimos 30 días, siempre que sea
  más alto que el precio publicado, y `Precio_c_Oferta_1` lleva el precio de oferta.
- Si no hay un regular de los últimos 30 días, `Precio_Regular` viene **vacío (`""`)** aunque
  `Estado` sea `"Disponible"`, y el precio está en `Precio_c_Oferta_1`. `DIFF_VS_EDP` e
  `IDX_VS_COMPETENCIA`, que se calculan con el regular, también vienen vacíos.
- Si el último regular conocido no es más alto que el precio publicado, ese precio va como
  `Precio_Regular`.

En un folleto, `Promocion_1` lleva el texto de la promoción cuando el folleto trae uno (por
ejemplo `"3 unidades"`). Cuando la oferta no trae texto, sea un precio solo o un precio tachado
con el de oferta, `Promocion_1` dice `"Folleto"` y el nombre de la cadena (`"Folleto Makro"`),
como el cartel `"Folleto Maxi"` de la web de Maxi Carrefour.

| Fuente | `Precio_Regular` | `Precio_c_Oferta_1` | `Promocion_1` |
|--------|------------------|---------------------|---------------|
| Folleto a $2.199; regular de la cadena hace 10 días: $3.229 | `"3229"` | `"2199"` | `"Folleto Makro"` |
| Folleto a $2.199; sin regular en los últimos 30 días | `""` | `"2199"` | `"Folleto Makro"` |
| Folleto a $900 con el texto "3 unidades"; regular en el local ese mismo día: $1.200, y hace 5 días: $1.100 | `"1200"` | `"900"` | `"3 unidades"` |
| Folleto con precio tachado de $3.000 y oferta de $2.400, sin texto | `"3000"` | `"2400"` | `"Folleto Makro"` |
| Página web con el cartel "En oferta" a $2.570, sin tachado; regular de la cadena hace 7 días: $3.756 | `"3756"` | `"2570"` | `"En oferta"` |

Un precio que baja sin ninguna de esas señales (sin tachado, cartel ni promoción) se publica
como regular: puede ser una oferta o un precio nuevo, y no se cambia sin revisarlo.

### 5.3 Promociones: qué va en cada columna

Cada registro tiene dos lugares para promociones: `Promocion_1` con `Precio_c_Oferta_1`, y
`Promocion_2` con `Precio_c_Oferta_2`. Las promociones se separan en dos tipos:

- **Del producto:** dependen solo del producto. Un descuento directo (`"25%"`), una promoción por
  cantidad (`"3x2"`, `"2do al 70%"`), un precio mayorista desde cierta cantidad.
- **De tarjeta o de clientes:** dependen de cómo se paga o de quién compra. Un descuento con la
  tarjeta o la cuenta de la cadena, cuotas, o una promoción exclusiva de un programa de clientes de
  la cadena (por ejemplo, las de Mi Carrefour).

Cómo se completan las columnas:

- **Una promoción del producto**, con o sin promociones de tarjeta: la del producto va en
  `Promocion_1`, con su precio en `Precio_c_Oferta_1`. Si además hay una de tarjeta o de clientes, va
  en `Promocion_2`.
- **Dos o más promociones del producto:** las dos primeras van en `Promocion_1` y `Promocion_2`, cada
  una con su precio. Las de tarjeta o de clientes no se informan.
- **Solo promociones de tarjeta o de clientes:** `Promocion_1` va vacío y la promoción va en
  `Promocion_2`.
- **Precio tachado en el sitio de la cadena, sin promoción del producto:** `Promocion_1` dice
  `"Rebaja directa"`, con el precio de venta en `Precio_c_Oferta_1`. Una de tarjeta o de clientes
  sigue en `Promocion_2`.
- **Sin promociones:** las dos columnas van vacías.

Cada precio sale de la promoción de su columna, del tipo que sea: si `Promocion_1` o `Promocion_2`
traen texto, su `Precio_c_Oferta` trae precio. Cada uno se calcula solo con su promoción:
`Precio_c_Oferta_2` no suma la promoción de `Promocion_1`. Para las de tarjeta o de clientes:

- **Un descuento de tarjeta, de cuenta o de clientes** (`"Tarjeta 15%"`): el porcentaje sobre el
  precio de venta, también con precio tachado, porque se descuenta de lo que se paga.
- **Una promoción por cantidad de clientes** (`"2do al 50% Mi Crf"`): el precio por unidad, igual
  que una del producto.
- **Cuotas sin interés:** el precio de venta, porque no lo bajan. Las cuotas con interés no se
  informan.

Si hay más de una de tarjeta o de clientes, va la primera que muestra la cadena.

Ejemplos, para un producto con precio regular de $1.000:

| Lo que muestra la cadena | `Promocion_1` | `Precio_c_Oferta_1` | `Promocion_2` | `Precio_c_Oferta_2` |
|--------------------------|---------------|---------------------|---------------|---------------------|
| "2do al 70%" y "Tarjeta 15%" | `"2do al 70%"` | `"650"` | `"Tarjeta 15%"` | `"850"` |
| "25%", "2do al 70%" y "Tarjeta 15%" | `"25%"` | `"750"` | `"2do al 70%"` | `"650"` |
| Solo "Tarjeta 15%" | `""` | `""` | `"Tarjeta 15%"` | `"850"` |
| Solo "2do al 50% Mi Crf" (exclusiva de Mi Carrefour) | `""` | `""` | `"2do al 50% Mi Crf"` | `"750"` |
| Solo "3 cuotas de $333.33" (sin interés) | `""` | `""` | `"3 cuotas de $333.33"` | `"1000"` |
| Precio tachado de $1.000, venta a $900, y "Tarjeta 15%" | `"Rebaja directa"` | `"900"` | `"Tarjeta 15%"` | `"765"` |

En el último caso `Precio_Regular` es `"1000"`: el precio tachado es una rebaja de góndola, para
todos los compradores, y por eso va en `Promocion_1` como `"Rebaja directa"`, con el precio de venta en `Precio_c_Oferta_1`. La
tarjeta se descuenta del precio de venta: $900 menos 15 %, $765.

### 5.4 Registros dados de baja (`fl_borrado`)

Un registro que ya se entregó no desaparece de la API. Si deja de ser válido, se sigue
informando con `fl_borrado = "1"`, con los últimos valores entregados y con
`Fecha_Modificacion` en el momento de la baja. Un registro dado de baja puede volver a estar
vigente: en ese caso vuelve con `fl_borrado = "0"` y una nueva `Fecha_Modificacion`.

Un registro se da de baja, por ejemplo, cuando:

- repite el producto, la cadena, el día, la zona y la fuente de otro registro vigente;
- la lectura del sitio resultó fallida;
- la página relevada correspondía a otro producto;
- el producto no forma parte del listado acordado;
- su `Fecha_Relevamiento` es anterior al 31/07/2026, la fecha desde la que se entregan los
  datos. Estos registros solo llegan con `modificados_desde` (ver 3.1).

Las consultas por fecha también devuelven los registros dados de baja de ese período. No
hay un parámetro para excluirlos.

> **Recomendación:** conservar `fl_borrado` en la base y filtrar `fl_borrado == "0"` para
> trabajar solo con los registros vigentes.

### 5.5 Origen del precio (`Fuente`)

| `Fuente` | Origen |
|----------|--------|
| `Web` | Sitio web de la cadena. |
| `Folleto` | Folleto de ofertas de la cadena. |
| `Local` | Relevamiento presencial en el local. |

Se entrega un registro por producto, cadena, día, zona y fuente: si el mismo día hay precio
del local y de la web o del folleto, se entregan todos, cada uno con su `Fuente`. Un
registro del local puede repetir el precio de la visita anterior cuando ese día no hubo
visita: es el último precio relevado en góndola.

Dentro de una misma fuente, una visita del día prevalece sobre la repetición de una visita
anterior, y si el producto se consultó más de una vez en el día se entrega la consulta con
precio y, entre dos con precio, la última.

---

## 6. Paginación

El objeto `Paginacion` permite recorrer la totalidad de los registros de a bloques.

| Campo | Tipo | Descripción |
|-------|------|-------------|
| `Pagina` | entero | Página actual devuelta. |
| `Limite` | entero | Cantidad de registros por página. |
| `TotalRegistros` | entero | Cantidad total de registros que cumplen el filtro. |
| `TotalPaginas` | entero | Cantidad total de páginas disponibles. |

### Cómo recorrer todas las páginas

1. Realizar la primera consulta con `page=1` (y los filtros deseados).
2. Leer `Paginacion.TotalPaginas` en la respuesta.
3. Repetir la consulta incrementando `page` hasta alcanzar `TotalPaginas`.

```bash
# Página 1
curl -H "X-API-Key: <clave>" "https://api.meganalytics.net/v1/data/pricing?from=2026-08-04&to=2026-08-04&page=1&limit=500"
# Página 2
curl -H "X-API-Key: <clave>" "https://api.meganalytics.net/v1/data/pricing?from=2026-08-04&to=2026-08-04&page=2&limit=500"
```

El orden de los registros es el mismo con cualquier filtro, también con `modificados_desde`.

> **Recomendación:** para relevamientos diarios completos, filtrar por un día
> (`from` = `to`) y paginar con un `limit` de entre 500 y 1000 registros. Para las cargas
> con `modificados_desde`, usar `limit=1000`; la primera, de a una cadena por vez (ver 3.1).

---

## 7. Manejo de errores

Ante cualquier inconveniente, el servicio responde con `ProcesadoOk: false`, un
mensaje descriptivo en `Error` y `PriceData` como arreglo vacío.

```json
{
  "ProcesadoOk": false,
  "Error": "Parámetros de consulta inválidos: 'from' debe tener formato YYYY-MM-DD.",
  "PriceData": [],
  "Paginacion": {
    "Pagina": 1,
    "Limite": 100,
    "TotalRegistros": 0,
    "TotalPaginas": 0
  }
}
```

Códigos HTTP asociados:

| Código HTTP | Situación |
|-------------|-----------|
| `200 OK` | Consulta procesada correctamente (`ProcesadoOk: true`). |
| `400 Bad Request` | Parámetros de consulta inválidos. |
| `401 Unauthorized` | Falta la clave de API o es inválida. |
| `500 Internal Server Error` | Error inesperado del servicio. |

### 7.1 Solución de problemas comunes

| Síntoma | Causa probable | Solución |
|---------|----------------|----------|
| `401` con `"Error": "Missing X-API-Key header"` | No se envió el header (típico al pegar la URL en el navegador). | Enviar el header `X-API-Key` desde Postman/Insomnia o `curl`. El navegador no sirve para probar. |
| `401` con `"Error": "Invalid API key"` | Clave incorrecta o nombre de header mal escrito. | Verificar que la clave sea la provista y que el header se llame exactamente `X-API-Key`. |
| `ProcesadoOk: true` pero `PriceData: []` | El filtro (fechas, cadena o EAN) no coincide con ningún registro. **No es un error.** | Ampliar el rango de fechas o quitar filtros. Los datos publicados son recientes: un `from`/`to` fuera del período disponible devuelve vacío. Probar primero sin filtros. |
| En PowerShell: `Invoke-WebRequest : Missing an argument for parameter 'SessionVariable'` | `curl` es un alias de `Invoke-WebRequest`, que no entiende `-H`. | Usar `curl.exe` (no `curl`) y encerrar la URL entre comillas. |
| `400` con `"Error": "Parámetros de consulta inválidos: modificados_desde: tiene que ser una fecha y hora ISO, …"` | Se envió una fecha sin hora, o una zona horaria con `+` sin codificar. | Enviar fecha y hora separadas por `T` (`2027-01-05T08:00:00`) y, si la zona horaria lleva `+`, codificarlo como `%2B`. |
| Una consulta por fecha trae registros con `fl_borrado = "1"` | Son registros de ese período dados de baja. **No es un error.** | Filtrar `fl_borrado == "0"` para trabajar solo con los vigentes (ver 5.4). |

---

## 8. Campos pendientes de definición

Los siguientes campos están **incluidos en la estructura** pero por el momento se
entregan **vacíos** (`""`), a la espera de la definición de su lógica de cálculo y/o
de la disponibilidad de la información de origen:

| Campo | Motivo |
|-------|--------|
| `Index_Competencia` | *Legacy* — reemplazado por `IDX_VS_COMPETENCIA`. Se mantiene vacío por compatibilidad. |
| `Marca_Competencia` | *Legacy* — marca de competencia asociada. Pendiente de la tabla de equivalencias por EAN. |

Estos campos se mantendrán presentes en la respuesta para no alterar la estructura;
únicamente se completará su valor cuando estén disponibles.

---

## 9. Consideraciones generales

- La estructura descripta representa el **conjunto mínimo de campos** acordado para la
  integración. De disponerse de información adicional (por ejemplo, precios de oferta o
  promociones), podrá incorporarse como campos extra **sin afectar** los campos
  obligatorios ya definidos.
- El servicio entrega únicamente la información de **días ya verificados y
  publicados** por nuestro equipo. Por eso "los datos más recientes" corresponden al
  último día publicado, que puede tener una breve demora respecto del relevamiento.
- Cada producto relevado tiene un registro por día, cadena, zona y fuente. Cuando no hubo precio
  pero sí una situación real (sin stock, en stock sin precio, baja del catálogo), el
  registro se entrega igualmente con el `Estado` correspondiente (ver sección 5.1). Los
  inconvenientes operativos del relevamiento no se publican como registros: el día en que
  un producto no se pudo relevar en una cadena, no hay registro de ese producto en esa
  cadena.
- Se entregan los productos del listado acordado con el cliente. Un producto que una cadena
  publica con otro código de barras, o que no está en el listado, no se entrega.
- Un registro entregado no deja de informarse: si deja de ser válido, se informa con
  `fl_borrado = "1"` (ver sección 5.4).
- Si el mismo día hay precio relevado en el local y precio de la web o del folleto de esa
  cadena, se entregan todos, cada uno con su `Fuente`; el del local, con la `Zona` de la
  visita. Si el producto se consultó más de una vez en el día en la misma fuente, se entrega
  la consulta con precio, y entre dos con precio, la última (ver sección 5.5).
- Todos los valores de `PriceData` se entregan como texto (string).
- Las fechas (`Fecha_Creacion`, `Fecha_Modificacion`) se expresan en formato ISO 8601
  (UTC).
- El servicio contempla **paginación** para facilitar el procesamiento de grandes
  volúmenes de información, según se detalla en la sección 6.

---

## 10. Resumen rápido

```
GET /v1/data/pricing?from=YYYY-MM-DD&to=YYYY-MM-DD&page=1&limit=500
GET /v1/data/pricing?modificados_desde=YYYY-MM-DDTHH:MM:SS&page=1&limit=1000
Header: X-API-Key: <clave-provista>

→ { ProcesadoOk, Error, PriceData[], Paginacion }
```

Ante cualquier duda sobre la integración, contactar a nuestro equipo técnico.
