# Verificación criptográfica de los nodos de Runtime

Ejecuta estas comprobaciones desde la laptop y en los cuatro nodos. Conserva la configuración habitual de SSH para medir lo que realmente se negocia.

## Conexiones SSH desde la laptop

```sh
# Laptop, si ya tiene el servicio SSH activo
ssh -v -o BatchMode=yes localhost true

# Mac mini
ssh -v -o BatchMode=yes zknexus@zknexuss-mac-mini true

# Mac Studio
ssh -v -o BatchMode=yes zknexus@zknexuss-mac-studio true

# Omarchy
ssh -v -o BatchMode=yes perkos@omarchy true
```

Anota la versión del servidor que aparece en `Remote protocol version` y el intercambio que aparece en `kex: algorithm:`. Si el servicio o el nombre del nodo no responde, registra el error y deja el resultado de ese salto pendiente.

## Versiones instaladas en cada nodo

En una terminal de cada nodo, abre la carpeta de Runtime que usa ese equipo y ejecuta lo siguiente.

```sh
hostname
ssh -V
ssh -Q kex
node -v

# Instalaciones con el cliente de escritorio
if [ -x ./node_modules/.bin/electron ]; then
  ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron -p \
    'JSON.stringify({ electron: process.versions.electron, node: process.versions.node })'
fi
```

Si el nodo usa `perkos serve`, anota el Node del servicio y marca Electron como no aplicable. Para cada nodo distingue la lista de `ssh -Q kex` del algoritmo que salió en `ssh -v`.

## Confirmación de TLS para el puerto de enlace

Cuando el PR de telemetría esté en `main`, ejecuta esta prueba desde la carpeta de Runtime en cada nodo con sus dependencias instaladas. Comprueba además que el evento `node.online` de un enlace real saliente muestra `protocol: TLSv1.3` y `group: X25519MLKEM768`. La prueba local muestra capacidad. El evento confirma la negociación entre equipos.

```sh
npm test -- tests/node-link.test.ts -t 'records the negotiated TLS protocol and hybrid group'
```

| Nodo | KEX de SSH | OpenSSH | Node | Electron y Node integrado | TLS del enlace |
| --- | --- | --- | --- | --- | --- |
| Laptop | Pendiente | Pendiente | Pendiente | Pendiente | Pendiente |
| Mac mini | Pendiente | Pendiente | Pendiente | Pendiente | Pendiente |
| Mac Studio | Pendiente | Pendiente | Pendiente | Pendiente | Pendiente |
| Omarchy | Pendiente | Pendiente | Pendiente | Pendiente | Pendiente |

Comparte una fila por nodo con los resultados. La exigencia de TLS 1.3 en el puerto de enlace depende de confirmar que los cuatro nodos lo negocian.
