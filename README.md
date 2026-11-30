<p align="center"><img src="resources/icon.png" width="88" alt=""></p>

<h1 align="center">Atelier</h1>

<p align="center">Terminales organizadas por proyecto, con un canal privado para que tus sesiones de Claude Code coordinen solo dentro de su proyecto.<br>Windows 10/11 x64 · Linux (AppImage, .deb)</p>

---

## Español

Cada **proyecto** es una carpeta en la que trabajas. Los proyectos son pestañas arriba; a la izquierda están las
terminales del proyecto abierto, cada una con su nombre y su color. Una terminal nueva siempre arranca en la
carpeta del proyecto.

### Terminales

- **Hasta 3 paneles lado a lado.** Arrastra una terminal de la lista al borde de un panel para abrirla a ese lado, o
  al centro para mostrarla ahí. `Ctrl+Shift+5` divide.
- **Texto nítido y sin restos.** Renderizado por GPU con suavizado en escala de grises (o ClearType con el
  renderizador DOM), la fuente **Cascadia Code NF** incluida, color de 24 bits, imágenes (sixel), Unicode 11.
  Cada terminal se repinta por completo al volver a verse: no queda texto viejo encima del nuevo.
- **El prompt powerline de RDMan** en PowerShell, Git Bash, WSL, bash y zsh (usuario, equipo, carpeta, rama de git,
  código de error, duración). En cmd, la carpeta.
- **Pegar archivos y capturas.** `Ctrl+V` con archivos copiados en el Explorador pega sus rutas, citadas para tu shell
  (PowerShell, cmd, Git Bash o WSL). Una captura de pantalla se guarda como PNG y se pega su ruta (Claude puede
  leerla). También arrastrando archivos a la terminal, o con *Pegar como ruta* del clic derecho.
- Búsqueda (`Ctrl+Shift+F`), saltar entre comandos (`Ctrl+Shift+↑/↓`), copiar la salida del último comando, enlaces
  con `Ctrl+clic`, zoom (`Ctrl+rueda`), 12 paletas de colores.
- **Uso de recursos** en la barra de estado (CPU, RAM, disco, memoria de Atelier) y, en cada terminal, CPU y memoria
  de lo que está ejecutando.
- **Todo se restaura** al reabrir: proyectos, terminales, paneles y lo que mostraba cada terminal.
- Se actualiza solo desde GitHub Releases.

### Claude Code por proyecto

Claude Code, por sí solo, ve y escribe a **todas** las sesiones de tu equipo. Dentro de Atelier, `claude` queda
limitado a su proyecto:

- `atelier_peers`: las terminales del proyecto y si en cada una hay una sesión de Claude (libre, trabajando o esperando permiso).
- `atelier_send`: escribe a otra sesión del proyecto (o a todas). Llega como un mensaje en su prompt en cuanto esa
  sesión está libre; mientras tanto espera en cola.
- `atelier_inbox`: los mensajes recibidos.
- `atelier_read_output`: lee lo que muestra otra terminal del proyecto (un servidor de desarrollo, unas pruebas).

No se modifica nada global: Atelier pasa su configuración a cada sesión (`--settings`, `--mcp-config`), y un `claude`
abierto fuera de Atelier sigue igual. La lista lateral muestra el estado de cada sesión.

### Trabajar desde otro equipo

- **Acceso remoto a este equipo** (Ajustes → Acceso remoto a este equipo): pones una contraseña (mínimo 10
  caracteres) y lo activas. Quien se conecte con ella usa este equipo como si estuviera aquí: sus proyectos, sus
  terminales, sus archivos, su Claude. Todo corre en este equipo.
- **Conectarse**: el chip de la barra de título (arriba a la derecha) dice en qué equipo trabajas. Su menú →
  *Conectar a otro Atelier…*: la dirección, la huella del certificado para comparar con la que muestra el otro equipo
  la primera vez, y la contraseña una sola vez (el dispositivo queda recordado). *Volver a este equipo* devuelve todo
  como estaba; tus terminales locales siguieron corriendo y avisando.
- **Desde cualquier red**: lo recomendado es [Tailscale](https://tailscale.com). En el equipo con Atelier deja
  "Escuchar en: Solo este equipo" y publícalo en tu red con `tailscale serve --tcp=47600 tcp://localhost:47600`;
  desde el otro equipo conéctate a su nombre en la red (`servidor.tu-red.ts.net`). En una red local también puedes
  escuchar en todas las redes y abrir el puerto en el firewall desde Ajustes.
- **Archivos del otro equipo**: elegir una carpeta (agregar un proyecto, escanear, mover) muestra las carpetas de ese
  equipo, con filtro y "Nueva carpeta". Los archivos que sueltas o pegas en una terminal se copian allá primero.
- **Seguridad**: TLS con la huella fijada la primera vez (si cambia, Atelier avisa antes de mandar nada), contraseña
  guardada como scrypt, dispositivos que puedes desconectar o quitar, intentos fallidos limitados. Cambiar la
  contraseña olvida todos los dispositivos.

### Navegador de cada terminal

El globo en la cabecera de una terminal abre **su propio navegador** (Chrome, Edge o Chromium, en el equipo donde
corre la terminal): pestañas, dirección, y la página en vivo, que puedes usar con mouse y teclado. El Claude de esa
terminal usa ese mismo navegador (herramientas `atelier-browser`, chrome-devtools-mcp), así que ves lo que hace;
`localhost` es el del equipo donde corre. Cada terminal tiene el suyo, separado de los demás.

### Segundo plano e instalación

- **Seguir en segundo plano al cerrar**: cerrar la ventana deja Atelier en la bandeja; terminales y Claude siguen
  trabajando. **Iniciar al iniciar sesión** lo arranca oculto.
- **Instalar en este equipo** copia el Atelier.exe portable a `%LOCALAPPDATA%\Programs\Atelier` (con sus datos y
  un acceso en el menú Inicio). Sigue siendo el mismo exe que se actualiza solo.

### Servidor Linux sin escritorio

Atelier puede correr como servicio en un Debian/Ubuntu sin interfaz gráfica, para una cuenta, y lo usas desde
Atelier en tus otros equipos.

1. Instala el .deb: `sudo apt install ./Atelier-x.y.z-amd64.deb` (trae Chromium para el navegador de cada terminal).
2. `sudo atelier-server setup`: elige la cuenta que ejecuta Atelier (una existente, o una nueva con su propia carpeta
   personal), dónde escucha (tu IP de Tailscale primero), el puerto (47600) y la contraseña. Arranca con el sistema,
   sin que nadie inicie sesión.
3. Desde Atelier en otro equipo: chip de la barra de título → *Conectar a otro Atelier…* → la dirección que muestra
   setup, y compara la huella.

En el servidor: `atelier-server status` (huella, conectados, dispositivos), `atelier-server password`,
`atelier-server config --bind <IP> --port <n>`, `atelier-server revoke <id>`, `atelier-server kick <id>` (como esa
cuenta o con sudo), `journalctl -u atelier-server` para el registro. Al actualizar el .deb, el servidor se reinicia
solo cuando nadie está conectado y nada corre en sus terminales. Para usar Claude Code ahí, instálalo e inicia sesión
como esa cuenta (en una terminal de Atelier). `sudo apt purge atelier` lo quita; los datos de la cuenta
(`~/.config/Atelier`) se quedan.

### Atajos

| | |
|---|---|
| `Ctrl+Shift+P` · `Ctrl+K` fuera de una terminal | Buscar proyectos, terminales y acciones |
| `Ctrl+Shift+T` / `Ctrl+Shift+W` | Nueva terminal / cerrarla |
| `Ctrl+Tab` · `Ctrl+Shift+Tab` | Siguiente / anterior terminal |
| `Ctrl+PgDn` · `Ctrl+PgUp` | Siguiente / anterior proyecto |
| `Ctrl+Shift+5` · `Ctrl+Alt+←/→` | Dividir · cambiar de panel |
| `Ctrl+Shift+O` | Agregar proyecto |
| `Ctrl+V` · `Ctrl+Shift+C` | Pegar · copiar (`Ctrl+C` copia si hay selección) |
| `Ctrl+,` | Configuración |

`atelier <carpeta>` abre esa carpeta como proyecto en la ventana que ya esté abierta.

---

## English

Projects (folders) are tabs at the top; the left sidebar lists the open project's terminals, each with a name and a
color, and every new terminal starts in the project's folder. Up to three terminals side by side; GPU-rendered text
that is fully repainted whenever a terminal is shown again (no stale text); RDMan's powerline prompt in PowerShell,
Git Bash, WSL, bash and zsh; `Ctrl+V` pastes copied files as paths quoted for your shell and screenshots as the path
of a saved PNG; resource usage in the status bar and per terminal; full restore on restart; auto-updates.

Claude Code sessions started in an Atelier terminal get `atelier_peers`, `atelier_send`, `atelier_inbox` and
`atelier_read_output`, which only reach the sessions of the same project; Claude Code's machine-wide messaging tools
are turned off inside Atelier. Nothing global is changed: the configuration is passed per session.

### Working from another computer

- **Remote access to this computer** (Settings): set a password (10+ characters) and turn it on. Whoever signs in
  with it uses this computer as if they were here: its projects, terminals, files and Claude. Everything runs here.
- **Connecting**: the chip in the title bar says which computer you work on. Its menu → *Connect to another
  Atelier…*: the address, the certificate fingerprint to compare the first time, and the password once (the device is
  remembered). *Back to this computer* restores everything as it was; your local terminals kept running and notifying.
- **From any network**: use Tailscale. On the Atelier computer keep "Listen on: This computer only" and publish it with
  `tailscale serve --tcp=47600 tcp://localhost:47600`; connect from the other computer to its tailnet name.
- **Each terminal's browser**: the globe in a terminal's header opens its own browser on the computer it runs on, shown
  live; that terminal's Claude drives the same browser (`atelier-browser` tools).
- **Background and install**: keep running in the tray when closed, start at sign-in, and install the portable exe to
  `%LOCALAPPDATA%\Programs\Atelier`.
- **A Linux server without a desktop**: `sudo apt install ./Atelier-x.y.z-amd64.deb`, then `sudo atelier-server
  setup` (the account that runs Atelier, existing or new with its own home; the address, Tailscale first; the port;
  the password). It starts at boot. On the server: `atelier-server status | password | config | devices | revoke |
  kick`, logs with `journalctl -u atelier-server`. Updating the .deb restarts it only once nobody is connected and
  nothing runs in its terminals.

## Build

```sh
npm ci
npm run dev          # run from source
npm test             # unit tests
npm run build && npm run e2e
npm run dist         # installer (Windows) / AppImage + deb (Linux) in release/
```

Releases: push a tag `vX.Y.Z`; the Release workflow builds and publishes them.

The installer is not code-signed; SmartScreen may warn the first time.

License: MIT. Cascadia Code is © Microsoft, SIL Open Font License.
