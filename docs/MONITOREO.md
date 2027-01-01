# Monitoreo: controles de calidad del dato

Los incidentes (`docs/INCIDENTES.md`) avisan cuando una cadena se cae o la bloquean. El monitoreo
avisa cuando los datos **salen mal**: una promoción de tarjeta o de fidelidad en Promoción_1, un producto con el
nombre de otro, dos mapeos del mismo EAN, un faltante que venía todos los días. Corre solo, guarda
cada hallazgo con su motivo y avisa por Telegram y en el panel. **No frena la publicación**: marca, y
la decisión de publicar sigue siendo de quien revisa el día.

Código: `src/monitor/`. Tablas: `monitor_passes` y `monitor_findings` (migración 044).

## Cuándo corre

| Pasada | Cuándo | Sobre qué | Avisa |
| --- | --- | --- | --- |
| `run` | Al cerrar cada corrida, después de los incidentes (`src/orchestrator/finalize.ts`, paso 5) | Los precios del día en la vista previa (las filas visibles de `client_base_all_preview`), antes de publicar | Telegram al momento, solo las reglas "al momento". Después de la corrida principal del día, el resumen del día |
| `summary` (de control) | `MONITOR_CRON`, por defecto 10:00 de Buenos Aires, antes de la extracción de las 10:30 | Lo que el cliente recibe ese día, con los folletos y la tienda aprobados después de la corrida | Las reglas "al momento". El resumen, solo si ese día todavía no salió |
| `backfill` | A mano, con `scripts/monitor-backfill.ts` | Días pasados, como los recibió el cliente (las filas visibles de `client_base_all`, que son las de `client_base` desde la migración 055) | Nada |

Es de **mejor esfuerzo**: si una pasada falla, el error va al log y a Sentry, la corrida cierra como
siempre y el resumen dice que el monitoreo no corrió. Si una regla sola tira un error, las demás
siguen y esa queda como no evaluada (sus hallazgos no se resuelven).

Variables (`src/shared/env.ts`):

| Variable | Por defecto | Qué hace |
| --- | --- | --- |
| `MONITOR_ENABLED` | `true` | `false` apaga las dos pasadas y el resumen |
| `MONITOR_CRON` | `0 10 * * *` | Hora de la pasada de control, en `TZ`. Es también la hora de respaldo del resumen |

A mano, la pasada de control (manda el resumen aunque ya haya salido ese día):
`node --env-file=.env dist/src/orchestrator/index.js --monitor-now`.

El "día" de una pasada es la fecha UTC de inicio de la corrida (la corrida de las 06:00 de Buenos
Aires es las 09:00 UTC del mismo día) o, en la pasada de control, el día de hoy en Buenos Aires.

### El resumen: una vez por día, apenas termina la corrida

Sale **apenas cierra la corrida principal del día**, después de su pasada, para que quien revisa
tenga la mayor ventana posible antes de la extracción del cliente. Sale **una sola vez por día**:

- **La corrida principal** es la que no es una recuperación ni de una sola cadena. Las
  recuperaciones (las re-corridas de lo que falló en una cadena, automáticas o pedidas desde
  el panel o Telegram) llevan `metadata.recovery = true` y `metadata.source_run_id` con la corrida
  de origen, que es como Publicación las agrupa bajo el día. Las de una sola cadena
  (`--run-now --supermarket=`) llevan `metadata.filter_supermarket`. Esas corren su pasada pero no
  mandan el resumen.
- **Ya salió:** la pasada que lo manda lo anota en sus `stats` (`stats.summary`, con la hora y quién
  lo mandó: `run`, `cron` o `manual`). Antes de mandarlo, cada pasada mira las del día en
  `monitor_passes`: si una ya lo mandó, no sale de nuevo. Así no lo repiten las recuperaciones, una
  corrida que se vuelve a cerrar ni una segunda corrida completa del mismo día.
- **De respaldo, la pasada de control** (`MONITOR_CRON`) corre igual todos los días: vuelve a mirar
  el día con los folletos y los precios de tienda aprobados después de la corrida. Si el resumen
  todavía no salió, lo manda ella y dice por qué: la corrida del día no terminó, no hay corrida, o
  el envío al cerrarla falló. Si ya salió, la pasada corre en silencio (solo las reglas "al
  momento" avisan).
- Solo cuenta como mandado si Telegram lo recibió. Sin Telegram configurado no se anota nunca, y
  cada intento queda en el log.
- Si la corrida cierra después de la pasada de control (que ya mandó el resumen diciendo que no
  terminó), no sale otro: se ve en Publicación.

## Las reglas

En `src/monitor/rules.ts`, sin base ni red, con un test por regla (`src/monitor/rules.test.ts`,
con datos inventados que imitan los casos del cliente). Las que dicen **al momento** mandan Telegram
cuando abre su alerta; las de **resumen** solo salen en el resumen diario.

| Regla (`rule_id`) | Qué marca | Aviso |
| --- | --- | --- |
| **Captura** | | |
| Día sin cerrar o sin publicar (`day_not_closed`) | En la pasada de control, la corrida del día sigue abierta, cerró sin publicar o no existe. Solo en esa pasada (y no cuenta en el resumen que sale al cerrar la corrida, donde todavía tendría el veredicto del día anterior) | Al momento, critical |
| Precios basura en una cadena (`price_garbage`) | Muchas filas de una cadena reescritas como sin stock por la limpieza de anómalos (`raw_data.priceSuspect`, `src/shared/priceAnomaly.ts`): la web cambió algo. Crea la alerta `price_anomaly` | Al momento |
| Promociones bancarias en cero (`bank_promos_zero`) | Un proveedor de `promo_providers` con promociones guardadas y ninguna activa. Solo en las pasadas del día, no hacia atrás | Al momento |
| **Faltantes y listado** | | |
| Faltante (`missing`) | Un EAN del listado que tuvo precio en todos los días de la cadena de la última semana y hoy no, con el motivo: sin mapeo, falla (con el tipo de error del job), sin stock, no encontrado o sin precio. Si a una cadena le faltan muchos a la vez, es un solo hallazgo de la cadena | Resumen |
| Fuera del listado (`off_catalog`) | Un producto con precio en `price_snapshots`, con mapeo activo, cuyo EAN no está en el listado (`TAXONOMY_BY_EAN`) ni en los agregados (`catalog_extra_eans`). No llega al cliente: la vista lo filtra (043) | Resumen |
| Nombre que no coincide (`name_mismatch`) | El nombre en la cadena no trae la marca del listado, o dice otro tamaño que el formato del listado. Solo marca a la cadena que difiere de las demás (ver umbrales) | Resumen |
| Etiquetas (`labels`) | Marca o categoría vacías, o la misma escrita de más de una manera ("DIA" y "DÍA") | Resumen |
| **Filas repetidas** | | |
| Dos filas (`duplicate_rows`) | Dos filas del mismo producto, cadena, día, zona y fuente (web, folleto o local) en la vista del cliente. Desde el plan 3 el cliente recibe una fila por fuente, así que una fila web y una de tienda del mismo día no son repetidas. La vista (052) deja una sola por fuente, así que debería dar cero: queda como control | Resumen |
| Dos mapeos (`duplicate_mappings`) | Dos mapeos web activos del mismo EAN en una cadena (los de tienda y folleto no cuentan) | Resumen |
| **Promociones** | | |
| Promociones que desaparecen (`promos_disappeared`) | Una cadena que suele tener ofertas y hoy tiene muchas menos. Es el cálculo del recuadro de promociones de Publicación (`src/shared/promoHealth.ts`) | Al momento |
| Tarjeta o fidelidad en Promoción_1 (`card_in_promo1`) | Promoción_1 trae una promoción secundaria: de tarjeta, de medio de pago (`isPaymentPromo`) o de un programa de clientes como “Mi Crf” (`isLoyaltyPromo`), en `src/adapters/promoOrder.ts`. Con la regla de columnas no debería pasar nunca: una secundaria va en Promoción_2. Lee solo el texto, así que no ve las de clientes de Jumbo y Disco, que se reconocen por el tipo | Resumen |
| Promoción sin precio (`promo_without_price`) | Promoción_1 o Promoción_2 con texto y su Precio_c/Oferta vacío, de cualquier tipo: cada promoción va con su precio. Marca un texto que el sistema no sabe calcular, como unas cuotas que no dicen el monto | Resumen |
| Ofertas en La Reina o La Genovesa (`unparsed_offer`) | Una fila con `raw_data.unparsed_offer`: la web muestra una oferta que el adaptador todavía no lee | Al momento |
| **Precios** | | |
| Salto del regular (`regular_jump`) | El regular cambia más de un 20 % (umbral editable) contra el último día con regular, en la misma zona | Resumen |
| Regular que baja sin oferta (`regular_drop_without_offer`) | El regular baja más de un 10 % (umbral editable) sin tachado, oferta ni una promoción que lo explique. El precio con tarjeta o de clientes de Precio_c/Oferta 2 no lo explica. En la web, un cartel de oferta sin precio (“En oferta”, “Folleto Maxi”) no lo explica: dice que el precio es la oferta; en un folleto o una visita, una condición como “12 unidades” sí. Es lo que marca el Poett aerosol de Maxi Carrefour como se publicó, y las bajas que el sistema no cambia solo porque pueden ser un precio nuevo | Resumen |
| Regular de días atrás o vacío (`regular_from_history`) | La fuente mostró solo la oferta y la fila lleva el último regular conocido (`raw_data.regular_from_history`) o va sin regular (`raw_data.regular_missing`). Reglas en `src/shared/regularPolicy.ts` | Resumen |
| Oferta y regular invertidos (`offer_not_below_regular`) | Precio_c/Oferta 1 o 2 igual al regular o mayor. No las cuotas sin interés de Promoción_2, que llevan el precio de venta a propósito. Desde F5.8 los escritores ya no publican una oferta que no está debajo del regular (la web en `flattenPromotions`, la visita en `buildSnapshotRow`, el folleto en `resolveFlyerRegular`), y la historia la corrigen `backfill-promo-columns.ts` y `backfill-offer-not-below-regular.ts`: si la regla marca algo, es un camino nuevo | Resumen |
| Lejos de las otras cadenas (`far_from_peers`) | El regular (o el más bajo, sin regular) a un 50 % o más de la mediana de las otras cadenas del mismo canal, con al menos dos (los dos umbrales, editables) | Resumen |

Salto, baja sin oferta, invertidos y lejos de las otras cadenas son las mismas reglas que marcan la
historia de precios (`src/shared/priceRules.ts`), enchufadas con `seriesRule` como se explica abajo.
Sus umbrales son `thresholds.prices` y se cambian desde el panel (ver [Los umbrales de
precios, en la base](#los-umbrales-de-precios-en-la-base)). La serie se arma con las filas de la zona del día
evaluado: una visita a tienda en otra zona es otro precio, no un salto. Los días anteriores no traen
las marcas de `raw_data`, así que solo el día evaluado sabe si su regular salió de la historia.

Corrido hacia atrás sobre el dump del 15/12 (del 15/11 al 14/12), las cinco reglas de precios
marcan 42 productos en un día típico, con picos de 95 a 181. Super Mami pesa un tercio de los saltos
y de las bajas: algunos días pierde el precio tachado y la oferta sale como regular.

## Los umbrales

Todos tienen su valor por defecto en `src/monitor/thresholds.ts`. Los de precios (`prices.*`) viven
además en la base y se cambian desde el panel, sin deploy (abajo); los demás se cambian en el código,
en un commit. Los que el plan no fijaba dicen "(chosen)" en el código: se ajustan mirando el
backfill de los últimos 30 días. Los principales:

| Umbral | Valor | Para qué |
| --- | --- | --- |
| `historyDays` | 7 | Días anteriores que trae el cargador (series de precios y faltantes) |
| `reopenWithinDays` | 3 | Un hallazgo que vuelve dentro de esos días es el mismo, no uno nuevo |
| `missing.windowDays` / `minChainDays` | 7 / 5 | La semana que se mira, y los días con precio que necesita la cadena |
| `missing.chainOutageShare` / `chainOutageMin` | 50 % / 10 | Desde ahí, un solo hallazgo de la cadena |
| `priceGarbage.minRows` / `minShare` | 5 / 5 % | Filas reescritas por la limpieza en una cadena, en el día |
| `promosDisappeared` | los del recuadro de Publicación | Ventana de 7 días, caída del 50 % |
| `nameMismatch.sizeTolerancePct` | 3 % | Tamaños que cuentan como iguales |
| `nameMismatch.minPeerAgreement` | 50 % | La cadena se marca solo si al menos la mitad de las otras cadenas que venden el EAN coinciden con el listado |
| `prices.jumpPct` / `dropPct` | 20 % / 10 % | Salto del regular (decisión 6) y baja sin oferta (el 10 % de la decisión 3). En la base |
| `prices.peerDeviationPct` / `minPeers` | 50 % / 2 | Lejos de las otras cadenas del canal. En la base |

Cada hallazgo guarda `rules_version`: la versión de la lógica (`RULES_LOGIC_VERSION`) más un hash de
las reglas y de los umbrales que usó la pasada (los de la base incluidos). Cambiar un umbral cambia
la versión de lo que se marque desde ahí; cada pasada guarda también sus umbrales de precios en
`monitor_passes.stats.price_thresholds`.

### Los umbrales de precios, en la base

Decisión de producto: los umbrales de las reglas de precios arrancan con los valores de la tabla de
arriba, pero se pueden cambiar desde el panel. Viven en la tabla `monitor_settings` (migración 046),
una fila por familia de umbrales: hoy solo `prices`, con `jumpPct`, `dropPct`, `peerDeviationPct` y
`minPeers`. La migración la siembra con los valores del código, así que la versión de las reglas no
cambia al desplegar.

- **Cómo se cambian**: en el panel, Configuración → "Umbrales del monitoreo" ("Salto del regular",
  "Regular que baja sin oferta" y "Lejos de las otras cadenas" con su mínimo de cadenas), o con
  `PUT /v1/monitor/settings/prices` (`API.md`). Los porcentajes van de más de 0 a 100; las cadenas,
  de 1 a 10. Se guarda quién (el nombre de la clave de API) y cuándo.
- **Dónde se usan**: cada pasada (al cerrar una corrida, antes de la extracción de las 10:30 y el
  backfill) los lee al empezar, y la historia de precios en cada pedido. La pantalla y el monitoreo
  marcan siempre con los mismos. Un cambio vale desde la pasada siguiente; los hallazgos abiertos se
  resuelven o siguen según lo que vea esa pasada. Las descripciones de las reglas en "Controles del
  día" y en "Reglas del monitoreo" citan los umbrales en uso.
- **Si la fila falta o no es válida** (o la tabla no se puede leer), se usan los valores del código,
  con un aviso en el log y en Sentry (una vez por hora y problema). `GET /v1/monitor/settings` dice
  de dónde sale cada valor (`source`) y por qué (`problem`), y el panel lo muestra.
- **Quién puede**: solo las claves del panel (acceso completo). La clave del cliente y las demás
  claves con alcance reciben 403, para leer y para cambiar.
- **Antes de cambiar un umbral**, conviene ver cuánto marcaría: el backfill en seco lee los umbrales
  de la base. En una copia local, cambiar la fila de `monitor_settings`, correr el backfill y
  comparar con el de los valores actuales.
- **Para sumar otra familia** (por ejemplo `missing`): una entrada en `MONITOR_SETTING_SCHEMAS` y
  `MONITOR_SETTING_LIMITS` de `src/monitor/settings.ts` y su fila; la tabla no cambia.
- **Volver atrás**: `migrations/rollback/046_monitor_settings.down.sql` borra la tabla; el código
  sigue andando con los valores de `thresholds.ts`.

## Los hallazgos

Uno por regla, cadena y sujeto (casi siempre un producto; también una cadena entera, la corrida del
día o un proveedor de promociones). Guarda los valores que lo dispararon (`evidence`), el motivo en
palabras (`reason`), el primer y el último día, y cuántos días se vio.

- **Abre** la primera vez que la regla lo encuentra.
- **Se repite** al día siguiente: suma un día y actualiza los valores. No avisa de nuevo.
- **Se resuelve solo** cuando la regla, evaluada, deja de encontrarlo.
- **Vuelve** dentro de `reopenWithinDays` (por ejemplo, la tarjeta de Carrefour, que falta todos los
  miércoles): es el mismo hallazgo, con su primer día y su "Está bien", y no avisa como nuevo.

## Dónde avisa

- **Telegram, al momento:** solo las reglas marcadas así, cuando abre la alerta de su regla y cadena
  con un hallazgo nuevo.
- **Telegram, un resumen por día:** apenas cierra la corrida principal o, si no salió entonces, en
  la pasada de control de las 10:00 (ver "El resumen" arriba). Primero las cuentas por regla y por
  cadena (los nuevos y los que siguen abiertos), después ejemplos de los nuevos. Sale todos los días,
  aunque no haya nada: si un día no llega, el servidor o el orquestador están caídos. Va con
  severidad `warning`, porque con `TELEGRAM_MIN_SEVERITY` por defecto lo `info` no llega. Avisa
  también si la pasada al cerrar la corrida no corrió o falló.
- **Alertas** (tabla `alerts`, pantalla Alertas del panel): una alerta por regla y cadena, con
  `fingerprint = monitor:<regla>:<cadena|all>`, tipo `data_quality` (o `price_anomaly` en precios
  basura). Se resuelve sola cuando su último hallazgo abierto se resuelve o se descarta. Las de las
  reglas de resumen abren y cierran sin Telegram.
- **Panel:** el recuadro "Controles del día" de Publicación lee `GET /v1/monitor/findings`.

## "Está bien"

Quien hace el control del día puede descartar un hallazgo con un motivo:

```
POST /v1/monitor/findings/<id>/dismiss   { "reason": "..." }
```

Queda guardado quién y cuándo. Mientras la regla lo siga encontrando, no vuelve a avisar ni cuenta
como abierto. `GET /v1/monitor/rules?days=30` cuenta, por regla, cuántos hallazgos se abrieron y
cuántos se descartaron: una regla que casi siempre se descarta se ajusta o se apaga. Las rutas y sus
respuestas están en `API.md` (sección Monitoring).

## Hacia atrás: el backfill

```bash
# Solo mira: resumen por regla y cadena, sin escribir nada
npx tsx --env-file=.env scripts/monitor-backfill.ts --from=2026-11-15 --to=2026-12-14

# La lista de una regla, o de un producto
npx tsx --env-file=.env scripts/monitor-backfill.ts --from=... --to=... --show=name_mismatch
npx tsx --env-file=.env scripts/monitor-backfill.ts --from=... --to=... --show=all --ean=<ean>

# Guarda los hallazgos, un día por vez y del más viejo al más nuevo, sin alertas ni Telegram
npx tsx --env-file=.env scripts/monitor-backfill.ts --from=... --to=... --apply
```

`--rules=a,b` limita las reglas. Sirve para ajustar los umbrales y para revisar la historia
corregida. Usa los mismos umbrales que las pasadas diarias (los de precios, de la base): los lee una
vez al empezar y los imprime, con la versión de las reglas. Con `--apply`, conviene correrlo sobre días anteriores a los que ya tienen hallazgos de
las pasadas diarias: un hallazgo vivo cuyo último día es posterior al día del backfill no se toca.

Cada día tarda unos segundos (lee la vista del cliente de a un día, porque la vista sin acotar se
pasa del tiempo máximo). Cada lectura de un día filtra `Fecha_Relevamiento` y acota también
`Fecha_Creacion`, para que Postgres use el índice de `scraped_at`.

## Cómo se enchufa una regla de precios

Las reglas que miran días anteriores usan `seriesRule(meta, judge)` de `src/monitor/rules.ts`. El
cargador (`src/monitor/load.ts`) ya trae los `historyDays` anteriores de `client_base_all` (sus filas visibles), así que no
hay que tocar nada más:

```ts
// src/monitor/rules.ts
const regularJump = seriesRule(
  {
    id: 'regular_jump',
    title: 'Salto del regular',
    group: 'precios',
    description: 'El regular cambia más de un 20 % contra el día anterior (decisión 6).',
    request: '#7',
    notify: 'summary',
    severity: 'info',
    alertType: 'data_quality',
    phases: ALL_PHASES,
  },
  (series, ctx) => {
    // series: DailyPoint[] del producto en la cadena, del más viejo al de hoy.
    // series.at(-1)!.row es la fila de hoy (ClientRow: regular, offer1, promo1, lowest…).
    // ctx.peers: las filas del mismo EAN en las otras cadenas, hoy (filtrar por canal,
    // ctx.canal empieza con SPM o MAY). ctx.thresholds: los umbrales.
    const verdict = judgeRegularJump(toPricePoints(series)); // de src/shared/priceRules.ts
    return verdict ? { reason: verdict.reason, values: verdict.values } : null;
  },
);
// …y sumarla a MONITOR_RULES, en el orden de la tabla.
```

Los umbrales de esas reglas van en `thresholds.ts`. Si la descripción cita un umbral, la regla lleva
también `describe(thresholds)`, para que el panel muestre el valor en uso. Si cambia la lógica de una
regla (no solo un umbral), se sube `RULES_LOGIC_VERSION`.

Cualquier otra regla es un `MonitorRule { meta, evaluate(input, ctx) }`: recibe el día
(`MonitorInput`) y devuelve los hallazgos, o `null` si le falta un dato para decidir (entonces no
resuelve los suyos). Lleva su test en `rules.test.ts`, con datos inventados.
