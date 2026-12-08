#!/usr/bin/env bash
# Vuelve los datos de la demo a los valores de la semilla, SIN borrar historial.
#
#   ./deploy/reset-demo.sh                    # usa deploy/.env (pide confirmación)
#   ./deploy/reset-demo.sh --env-file <ruta>
#
# Qué hace (en UNA transacción; si algo falla, no se aplica nada):
#   - Saldo de las 2 tarjetas de la semilla: A1B2C3D4E5 = 6500, F6G7H8I9J0 = 5000, 'Activa'.
#   - Canillas 1..10: desconecta los barriles que no son los de la semilla (vuelven a En depósito
#     si tienen litros, o quedan Vacíos) con sp_desconectar_barril.
#   - Barriles 1..7: con los litros de la semilla (el 1 con 49,50 L) y conectados en las canillas 1..7,
#     con sp_ajustar_litros_barril y sp_conectar_barril. Si uno quedó Vacío o Retirado, se lo vuelve
#     a En depósito con un ajuste auditado (las funciones no reconectan barriles dados de baja).
#     Todo con motivo "Reset de demo": queda en el historial de movimientos.
#   - Canillas 1..7 'Activa' y 8..10 'Inactiva'.
#   - Redis: caché del resumen de stock y sesiones NFC abiertas.
# Qué NO toca: despachos, recargas, movimientos, usuarios, el esquema ni los volúmenes.
#
# Usa psql en un contenedor efímero (postgres:16-alpine), con DATABASE_URL del .env.
# PSQL_DOCKER_NETWORK (opcional): red de Docker para ese contenedor (solo para una base local de prueba).
set -euo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$RAIZ"
ENV_FILE="deploy/.env"
# Nombre del proyecto de compose (volúmenes y red). OMBU_PROYECTO solo para pruebas en paralelo.
PROYECTO="${OMBU_PROYECTO:-ombu-deploy}"
while [ $# -gt 0 ]; do
    case "$1" in
        --env-file) ENV_FILE="${2:?--env-file necesita una ruta}"; shift ;;
        *) echo "Opción desconocida: $1 (usar --env-file <ruta>)"; exit 2 ;;
    esac
    shift
done

error() { echo; echo "ERROR: $*" >&2; exit 1; }
dc() {
    docker compose -p "$PROYECTO" --env-file "$ENV_FILE" -f docker-compose.deploy.yml "$@"
}

[ -f "$ENV_FILE" ] || error "Falta $ENV_FILE."
if grep -q $'\r' "$ENV_FILE"; then
    error "$ENV_FILE tiene fin de línea de Windows (CRLF). Corregilo con: sed -i 's/\r\$//' $ENV_FILE"
fi
set -a
# shellcheck disable=SC1090
case "$ENV_FILE" in /*) . "$ENV_FILE" ;; *) . "./$ENV_FILE" ;; esac
set +a
[ -n "${DATABASE_URL:-}" ] || error "Falta DATABASE_URL en $ENV_FILE."
docker info >/dev/null 2>&1 || error "Docker no responde (¿Docker abierto? ¿permiso sobre docker?)."

echo "Esto vuelve a los valores de la demo, en la base de DATABASE_URL:"
echo "  - el saldo de las tarjetas A1B2C3D4E5 y F6G7H8I9J0 (se PIERDE el saldo actual),"
echo "  - los barriles 1..7 (litros y canilla) y el estado de las canillas 1..10."
echo "No borra despachos, recargas, movimientos ni usuarios: cada cambio queda auditado."
read -r -p "Para continuar escribí RESTAURAR: " resp
[ "$resp" = "RESTAURAR" ] || { echo "Cancelado: no se cambió nada."; exit 0; }

SQL=$(cat <<'EOSQL'
\set ON_ERROR_STOP on
BEGIN;
DO $reset$
DECLARE
    v_emp    integer;
    v_motivo constant varchar(250) := 'Reset de demo';
    r        record;
    s        record;
    b        barril%ROWTYPE;
BEGIN
    SELECT e.id_empleado INTO v_emp FROM empleado e WHERE e.rol = 'Encargado' ORDER BY e.id_empleado LIMIT 1;
    IF v_emp IS NULL THEN
        RAISE EXCEPTION 'No hay ningún empleado Encargado para registrar las operaciones.';
    END IF;

    -- 1. Liberar las canillas 1..10 de barriles que no son los de la semilla en su canilla.
    FOR r IN
        SELECT x.id_barril FROM barril x
        WHERE x.estado = 'Conectado' AND x.id_canilla BETWEEN 1 AND 10
          AND NOT (x.id_barril BETWEEN 1 AND 7 AND x.id_canilla = x.id_barril)
        ORDER BY x.id_barril
    LOOP
        PERFORM * FROM sp_desconectar_barril(r.id_barril, v_emp, v_motivo);
    END LOOP;

    -- 2. Barriles 1..7 con los litros de la semilla, conectados en su canilla.
    FOR s IN SELECT * FROM (VALUES (1, 49.50), (2, 50.00), (3, 50.00), (4, 50.00),
                                   (5, 50.00), (6, 50.00), (7, 50.00)) AS v(id, litros)
    LOOP
        SELECT * INTO b FROM barril WHERE id_barril = s.id FOR UPDATE;
        IF NOT FOUND THEN
            RAISE NOTICE 'El barril % no existe: se omite.', s.id;
            CONTINUE;
        END IF;
        CONTINUE WHEN b.estado = 'Conectado' AND b.id_canilla = s.id AND b.litros_restantes = s.litros;

        IF b.estado = 'Conectado' THEN
            PERFORM * FROM sp_desconectar_barril(s.id, v_emp, v_motivo);
            SELECT * INTO b FROM barril WHERE id_barril = s.id;
        END IF;

        IF b.estado = 'En depósito' THEN
            IF b.litros_restantes <> s.litros THEN
                PERFORM * FROM sp_ajustar_litros_barril(s.id, s.litros, v_emp, v_motivo);
            END IF;
        ELSE
            -- Vacío, Agotado o Retirado: vuelve a En depósito con un ajuste auditado
            -- (el trigger registra el movimiento con este contexto).
            PERFORM fn_stock_ctx_set('Ajuste', v_emp, NULL, NULL, NULL, v_motivo);
            UPDATE barril
               SET estado = 'En depósito', litros_restantes = s.litros, id_canilla = NULL,
                   id_empleado_conexion = NULL, fecha_conexion = NULL, fecha_desconexion = NULL
             WHERE id_barril = s.id;
            PERFORM fn_stock_ctx_set(NULL, NULL, NULL, NULL, NULL, NULL);
        END IF;

        UPDATE canilla SET estado = 'Activa' WHERE id_canilla = s.id AND estado NOT IN ('Activa', 'Sin Stock');
        PERFORM * FROM sp_conectar_barril(s.id, s.id, v_emp, v_motivo);
    END LOOP;

    -- 3. Estado de las canillas de la semilla.
    UPDATE canilla SET estado = 'Activa'   WHERE id_canilla BETWEEN 1 AND 7  AND estado <> 'Activa';
    UPDATE canilla SET estado = 'Inactiva' WHERE id_canilla BETWEEN 8 AND 10 AND estado <> 'Inactiva';

    -- 4. Tarjetas de la semilla.
    UPDATE tarjetanfc t
       SET saldo_actual = v.saldo, estado = 'Activa'
      FROM (VALUES ('A1B2C3D4E5', 6500.00), ('F6G7H8I9J0', 5000.00)) AS v(id_tarjeta, saldo)
     WHERE t.id_tarjeta = v.id_tarjeta;
END
$reset$;
COMMIT;
\pset footer off
SELECT id_tarjeta AS tarjeta, saldo_actual AS saldo, estado FROM tarjetanfc
 WHERE id_tarjeta IN ('A1B2C3D4E5', 'F6G7H8I9J0') ORDER BY 1;
SELECT c.id_canilla AS canilla, c.estado, b.id_barril AS barril, b.litros_restantes AS litros
  FROM canilla c LEFT JOIN barril b ON b.id_canilla = c.id_canilla AND b.estado = 'Conectado'
 WHERE c.id_canilla <= 10 ORDER BY 1;
EOSQL
)

echo "==> Restaurando la base (psql)"
# La cadena viaja como variable de entorno del contenedor (no como argumento visible en 'ps').
red=()
[ -n "${PSQL_DOCKER_NETWORK:-}" ] && red=(--network "$PSQL_DOCKER_NETWORK")
printf '%s\n' "$SQL" | docker run --rm -i ${red[@]+"${red[@]}"} -e DATABASE_URL postgres:16-alpine \
    sh -c 'psql "$DATABASE_URL" -X -q' \
    || error "Falló la restauración (no se aplicó nada: la transacción es indivisible)."

echo "==> Limpiando Redis (caché del resumen de stock y sesiones NFC)"
if dc ps --status running --services 2>/dev/null | grep -x redis >/dev/null; then
    dc exec -T redis sh -c "redis-cli DEL stock:resumen:cervezas >/dev/null; \
        redis-cli --scan --pattern 'nfc:sesion:*' | xargs -r redis-cli DEL >/dev/null" \
        || echo "    Aviso: no se pudo limpiar Redis; la caché expira sola en 60 s."
else
    echo "    El stack no está levantado: no hay caché que limpiar."
fi

echo
echo "OK: demo restaurada."
