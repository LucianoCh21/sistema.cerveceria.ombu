# Catálogo de eventos asíncronos — Cervecería Ombú (v1.0.0)

El sistema tiene **un evento de negocio**: `DespachoRealizado`. Desacopla el cobro, que es síncrono y transaccional, de la actualización del estado de las canillas y la caché, que es asíncrona y eventualmente consistente.

## Recorrido

```
POST /api/despachos
  └─ transacción SQL ── INSERT Despacho + INSERT EventoOutbox (mismo COMMIT)
                          │
OutboxPublisher (dentro del contenedor api, cada 2 s, lote de 50)
  └─ publish confirmado ─▶ exchange "ombu.eventos" (topic, durable)
                              │ routing key "despacho.confirmado"
                              ▼
                         cola "stock.despachos.queue" (durable, DLX = "ombu.dlx")
                              │
stockConsumer (contenedor worker)
  ├─ éxito: Canilla 'Sin Stock' si el barril quedó 'Agotado' + DespachoProcesadoStock + DEL caché
  ├─ error: reenvío con x-reintentos + 1 (máximo 3)
  └─ 3 reintentos fallidos o mensaje ilegible ─▶ nack ─▶ "ombu.dlx" ─▶ cola "stock.despachos.dlq"
```

## Ficha del evento

| Campo | Valor | Fuente |
|---|---|---|
| Nombre | `DespachoRealizado` (versión `1.0`) | `server/services/despachoService.js:170-186` |
| Productor | `modulo-nfc-despachos`: lo escribe `despachoService` en `EventoOutbox` dentro de la transacción del cobro | `despachoService.js:188`; `server/repositories/despachoRepo.js:79-86` |
| Publicador | `OutboxPublisher`: `setInterval` de 2 s, `TOP 50` pendientes por `id_evento`, ConfirmChannel con `waitForConfirms()` | `server/workers/outboxPublisher.js:15-16, 63, 78-93`; arranca desde `server/index.js:16` |
| Exchange | `ombu.eventos`, tipo `topic`, durable | `server/config/rabbitmq.js:34`; `outboxPublisher.js:41` |
| Routing key | `despacho.confirmado` | `outboxPublisher.js:14`; `stockConsumer.js:11` |
| Cola | `stock.despachos.queue`, durable, con `deadLetterExchange: ombu.dlx` | `server/workers/stockConsumer.js:10, 46-61` |
| Consumidor | `stockConsumer`, proceso propio (contenedor `worker`) | `docker-compose.yml:101` |
| DLX / DLQ | `ombu.dlx` (topic) → `stock.despachos.dlq` (binding `#`) | `stockConsumer.js:12-13, 38-40` |
| Persistencia | Mensajes `persistent: true` | `outboxPublisher.js` (opciones de publish) |

## Payload

```json
{
  "eventId": "evt-<epoch ms>-<id_despacho>",
  "eventType": "DespachoRealizado",
  "occurredAt": "<ISO 8601>",
  "version": "1.0",
  "idempotencyKey": "<Idempotency-Key del cobro>",
  "producer": "modulo-nfc-despachos",
  "data": {
    "idDespacho": "<BIGINT como texto>",
    "idCanilla": 1, "idBarril": 1, "idFormato": 1,
    "volumenLitros": 0.25, "mililitros": 250, "formato": "Media Pinta",
    "importeDebitado": 1950,
    "idTarjeta": "<uid>", "idCliente": 1
  }
}
```

`idDespacho` viaja como texto porque es BIGINT. Los consumidores no deben compararlo como número: el smoke test del 10/11 tuvo un falso negativo justamente por eso.

## Garantías

| Propiedad | Mecanismo | Fuente |
|---|---|---|
| Atomicidad cobro ↔ evento | El evento se inserta en `EventoOutbox` **en la misma transacción** que el despacho: si hay ROLLBACK no existe el evento; si hay COMMIT el evento queda pendiente aunque RabbitMQ esté caído | `despachoService.js:188-191` |
| Entrega al menos una vez | El publicador marca `publicado_en` solo después de la confirmación del broker. Si falla, incrementa `intentos` y lo vuelve a tomar en la próxima vuelta | `outboxPublisher.js:93-115` |
| Idempotencia del consumidor | Antes de aplicar el efecto consulta `DespachoProcesadoStock`; si el `id_despacho` ya está, hace `ack` sin repetir. El registro se inserta en la misma transacción que el efecto | `stockConsumer.js:103-113, 129` |
| Reintentos controlados | Header `x-reintentos`: hasta 3 reenvíos; después `nack(requeue=false)` → DLQ | `stockConsumer.js:147-164` |
| Mensaje ilegible | `nack` directo a la DLQ, sin reintentos | `stockConsumer.js:73-74` |
| Invalidación de caché | Después del efecto: `DEL stock:muro:resumen` | `stockConsumer.js:134` |

## Comportamiento verificado

- **RabbitMQ caído:** el despacho responde 201 y el evento queda pendiente en el outbox. Al volver el broker, el outbox se vacía (unos 9 s en el smoke del 10/11) y el worker procesa el pendiente. Evidencia: `portafolio/AE4/evidencias_despliegue/`.
- **Capacidad medida:** el publicador drena unos **25 eventos/s** (50 cada 2 s). Bajo una carga de 95 despachos/s la cola de pendientes crece; el detalle está en la sección *Rendimiento* del `README.md`.

## Limitaciones conocidas

- Un solo flujo asíncrono. El escenario de referencia pedía al menos dos.
- El publicador corre dentro de la API: con dos réplicas ambas tomarían los mismos pendientes. Haría falta tomarlos con `UPDLOCK, READPAST` o correr un único proceso publicador.
- No hay alerta sobre la DLQ: hay que revisarla a mano en el panel de RabbitMQ (puerto local 15690).
