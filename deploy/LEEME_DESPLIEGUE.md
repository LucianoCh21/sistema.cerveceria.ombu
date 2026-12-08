# Despliegue de Cervecería Ombú

La base está en **Supabase**. En la máquina que publica solo corren la API, el worker, Redis, RabbitMQ, el cliente y Caddy (`docker-compose.deploy.yml`). Hay dos modos:

1. **Túnel (principal):** una notebook con Docker publica en `https://….trycloudflare.com` con Cloudflare Tunnel. No hace falta abrir puertos ni tener cuenta en Cloudflare.
2. **VM (opcional):** una VM con dominio (por ejemplo, Azure for Students) y HTTPS automático.

**Requisitos (túnel):**
- Docker con `docker compose` **v2**.
- `cloudflared`.
- `jq`, para el smoke test.
- Unos **1,5 GB de RAM libres**.
- En **Windows**, todo (repo, comandos y `cloudflared`) va **dentro de WSL** (Ubuntu).

## 0. Antes, en Supabase (una sola vez, lo hace el equipo)

1. Correr las migraciones (`db/postgres/README.md`), en orden **001 → 006 → 090**. Si la base ya tenía hasta la 005: correr **006** y después **de nuevo 090**.
2. El rol `ombu_app` tiene que tener **login** con contraseña (se crea a mano antes de la 090).
3. Copiar la cadena del **Session pooler**, que usa el puerto 5432 y el usuario `ombu_app.<project-ref>`. Es la `DATABASE_URL`.
4. **Crear los usuarios del panel**, uno por rol. Se puede hacer desde cualquier máquina con el repo, sin levantar nada:
   ```bash
   cd server && npm ci
   DATABASE_URL='<cadena del Session pooler>' DATABASE_SSL=true npm run crear-usuario
   ```
   - Admin y Encargado van vinculados a un empleado Encargado; el Cajero, a un empleado Cajero; la Terminal, sin empleado.
   - Las contraseñas se pasan en privado, nunca por el repo ni por el chat.

El deploy **nunca** corre migraciones ni crea usuarios.

## 1. Traer el código y el `.env`

```bash
cd ~/sistema.cerveceria.ombu          # en Windows: el clon dentro de WSL, NO en /mnt/c/...
git fetch origin && git checkout final && git pull
```

Hay dos formas de tener el `.env`:
- **Nuevo:**
  ```bash
  ./deploy/generar_env_vm.sh --tunel        # deploy/runtime/tunel.env con secretos nuevos (no los muestra)
  nano deploy/runtime/tunel.env             # completar DATABASE_URL
  mv deploy/runtime/tunel.env deploy/.env
  ```
- **El del equipo:** guardalo como `deploy/.env`. Te lo pasan en privado.

`deploy/.env` **no se sube a git** (`.gitignore`). La plantilla, solo con los nombres de las variables, es `deploy/.env.deploy.example`.

## 2. Levantar

```bash
./deploy/levantar.sh --primera-vez    # la primera vez en esta máquina: además verifica la base
./deploy/levantar.sh                  # todas las demás veces
```

- `--primera-vez` **no crea ni borra nada**. Solo verifica que la base responda y que tenga la tabla `usuario`. También avisa si falta la migración 006 o si no hay usuarios.
- Al final aparece el recuadro `CERVECERÍA OMBÚ PUBLICADA` con la **URL**.
- **La URL del túnel cambia cada vez que se reinicia el túnel.** Pasá la que esté activa.
- Se ingresa con un usuario del panel.
- **Basic auth:** viene apagado. Si querés que las páginas pidan además usuario y contraseña, completá `BASIC_AUTH_USER` y `BASIC_AUTH_PASSWORD` en `deploy/.env` y volvé a levantar.
- **Apagar:** `./deploy/apagar.sh`. Apaga el túnel y los contenedores; la base, en Supabase, no se toca.

## 3. Probar (smoke test)

Guardá las credenciales de prueba en un archivo **fuera del repo**, por ejemplo `deploy/runtime/smoke.env` (permisos 600):

```bash
SMOKE_ADMIN_EMAIL=...        SMOKE_ADMIN_PASSWORD=...
SMOKE_ENCARGADO_EMAIL=...    SMOKE_ENCARGADO_PASSWORD=...
SMOKE_CAJERO_EMAIL=...       SMOKE_CAJERO_PASSWORD=...
SMOKE_TERMINAL_EMAIL=...     SMOKE_TERMINAL_PASSWORD=...
```

(Una variable por línea.) Después:

```bash
./deploy/smoke-test.sh --credenciales deploy/runtime/smoke.env              # usa la URL del último levantar.sh
./deploy/smoke-test.sh --credenciales deploy/runtime/smoke.env https://…   # o una URL explícita
```

**Qué recorre:**
- health y cabeceras de seguridad;
- login de los 4 roles y `/me`;
- 401 sin token y con usuario inexistente;
- 403 por rol;
- resumen de stock y su caché;
- tap NFC;
- un **despacho de prueba** (Media Pinta en la canilla 1 con `A1B2C3D4E5`; se cambia con `SMOKE_TARJETA`, `SMOKE_CANILLA` y `SMOKE_FORMATO`) y su repetición con la misma `Idempotency-Key`;
- el comprobante firmado y el movimiento de stock del despacho;
- refresh y logout.

**A tener en cuenta:**
- Termina con `Resultado: N OK, 0 FALLA`.
- El despacho es real: descuenta saldo y litros.
- No muestra contraseñas ni tokens.
- Hace 6 logins, y el límite es 10 por minuto por IP. Si lo corrés dos veces seguidas, espera un minuto solo.

## Volver la demo al estado inicial (sin borrar historial)

```bash
./deploy/reset-demo.sh        # pide escribir RESTAURAR
```

**Qué hace**, en una sola transacción y con `psql` en un contenedor efímero contra `DATABASE_URL`:
- vuelve a la semilla los saldos (`A1B2C3D4E5` = $6500, `F6G7H8I9J0` = $5000), los barriles 1–7 conectados en las canillas 1–7 con 50 L (el 1 con 49,5 L), las canillas 1–7 `Activa` y las 8–10 `Inactiva`;
- usa las funciones de stock (desconectar, ajustar, conectar) con el motivo "Reset de demo", así que **cada cambio queda en el historial de movimientos**;
- también limpia la caché del resumen y las sesiones NFC en Redis.

**No borra** despachos, recargas, movimientos ni usuarios. Se puede correr las veces que haga falta.

---

## Modo VM (opcional)

Sirve si hay una VM con IP pública (Ubuntu 24.04, 2 GB de RAM alcanzan) y un dominio que apunte a ella, con los puertos 80 y 443 abiertos.

```bash
./deploy/generar_env_vm.sh <dominio> <email>    # deploy/runtime/vm.env; completar DATABASE_URL a mano
./deploy/desplegar_vm.sh <IP> <dominio> <email> [rama]
```

`desplegar_vm.sh` prepara la VM por SSH (Docker, jq, swap, clon del repo), copia el `.env` y levanta con `--vm --primera-vez`. Caddy saca el certificado de Let's Encrypt solo.

---

## Problemas frecuentes

### `La API no quedó sana` / `postgres: caido`

- Corré `./deploy/levantar.sh --primera-vez`: muestra el error exacto de la base.
- Revisá `DATABASE_URL`:
  - tiene que ser la cadena del **Session pooler** (puerto 5432, usuario `ombu_app.<project-ref>`), no la conexión directa (IPv6);
  - la contraseña, con caracteres especiales codificados (`@` → `%40`);
  - `DATABASE_SSL=true`.
- `no existe la tabla usuario`: faltan las migraciones en Supabase (paso 0).

### `rabbitmq: caido` después de cambiar `RABBITMQ_PASS`

- RabbitMQ guarda el usuario la primera vez que arranca: si después cambiás la contraseña en `deploy/.env`, el volumen conserva la vieja.
- **Solución:** volvé a la contraseña anterior.
- Si no la tenés, borrá **solo** el volumen de RabbitMQ del deploy (`docker volume rm ombu-deploy_rabbitmq_data`, con el stack apagado). Solo tiene la cola de eventos: la base está en Supabase.

### `permission denied while trying to connect to the docker API` / `Docker no responde…`

- **Linux:**
  1. Corré `sudo usermod -aG docker $USER`.
  2. Cerrá la sesión y volvé a entrar.
  3. Comprobá que `docker ps` ande sin `sudo`.
- **Windows (WSL):**
  1. Abrí Docker Desktop y esperá a que diga *Engine running*.
  2. En *Settings → Resources → WSL integration*, activá tu distro.
  3. Reabrí la terminal de WSL.

### `Falta 'docker compose' v2`

- El script usa **`docker compose`** (con espacio, v2). El viejo `docker-compose` v1 no sirve.
- En Ubuntu: `sudo apt-get install -y docker-compose-v2`.

### `No se encontró 'cloudflared'`

Se instala **donde corrés el script** (en Windows, dentro de WSL):

```bash
curl -fL -o /tmp/cloudflared.deb https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb
sudo dpkg -i /tmp/cloudflared.deb
cloudflared --version
```

En macOS: `brew install cloudflared`. Para probar sin túnel: `./deploy/levantar.sh --sin-tunel` (queda en `http://127.0.0.1:8088`).

### `port is already allocated`

- Solo Caddy publica puertos: `127.0.0.1:8088` y `127.0.0.1:8443` en modo túnel.
- Si están ocupados, cambialos en `deploy/.env` (por ejemplo, `CADDY_HTTP_PORT=127.0.0.1:8089`).
- El stack de desarrollo puede quedar levantado al mismo tiempo: los nombres de contenedor no chocan.

### Windows: todo dentro de WSL

- Git Bash y PowerShell no sirven para estos scripts.
- Cloná el repo dentro de WSL (`~/`), no en `/mnt/c/...`.
- Si `deploy/.env` tiene fin de línea de Windows (CRLF), el script lo avisa. Corregilo con `sed -i 's/\r$//' deploy/.env`.
