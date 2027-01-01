# Folio

[English](README.md) · [Українська](README.uk.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Español](README.es.md) · [Português (Brasil)](README.pt-BR.md) · [Français](README.fr.md) · [Deutsch](README.de.md)

**Folio (foliowiki): una wiki con IA y un «segundo cerebro» compartido para
personas y agentes de IA, la alternativa de código abierto a Notion y
Confluence.**
La wiki de tu equipo vive en Git. Las personas escriben en el navegador, juntas
y en tiempo real. Los agentes de IA leen y escriben las mismas páginas mediante
MCP. Un solo comando para alojarla tú mismo.

Sitio web: <https://foliowiki.online> · Mencionado en [Self-Host Weekly (9 de octubre de 2026)](https://selfh.st/weekly/2026-10-09/)

### 👉 [Prueba la demo en vivo](https://demo.foliowiki.online/?utm_source=github&utm_medium=readme&utm_campaign=repo-es)

Sin instalar nada y sin registrarte: ábrela y elige a Sam en la pantalla de inicio de sesión. El acceso es compartido y los datos se restablecen cada 24 horas; no introduzcas datos personales ni claves de API.

![Folio: una página con Folio AI trabajando, una pizarra y una tabla de datos](docs/images/overview.png)

```bash
git clone https://github.com/evergreen-it-dev/folio.git
cd folio
docker compose up -d
```

Abre <http://localhost:4870>, crea la primera cuenta y empieza a escribir.

¿Aún no quieres instalar nada? Prueba antes la [demo en vivo](https://demo.foliowiki.online/?utm_source=github&utm_medium=readme&utm_campaign=repo-es).

---

## Por qué Folio

- **El contenido es tuyo.** Cada página es un archivo de texto plano en un
  repositorio Git que tú controlas. Sin paso de exportación y sin dependencia
  de un proveedor: si dejas de usar Folio mañana, los archivos siguen ahí y se
  pueden leer en cualquier editor.
- **Funciona como debe funcionar una wiki.** Edición en tiempo real, árbol de
  páginas, búsqueda, permisos de acceso, historial y enlaces para compartir; y
  sigue funcionando sin conexión.
- **Los agentes son usuarios de primera clase.** No es un chatbot pegado al
  lado: hay un asistente integrado, tu propio agente en cada espacio, un
  servidor MCP completo y enlaces Markdown pensados para agentes.
- **Documentos, tablas, pizarras, diagramas y archivos en un mismo árbol.** Una
  tabla de hoja de ruta junto a la especificación, junto al tablero de
  arquitectura, junto al PDF firmado. Los canvas y las bases de Obsidian se
  abren como páginas, igual que los artefactos interactivos que crean tus
  agentes.
- **Ve cómo se conectan tus páginas.** Un grafo del espacio y un grafo local
  junto a cada página, construidos con los enlaces que tu equipo ya escribe y
  que muestran solo lo que el lector puede abrir.
- **Pensado para equipos.** Grupos, inicio de sesión único con OpenID Connect y
  SAML 2.0, aprovisionamiento SCIM, registro de auditoría y restricciones de
  página que heredan las páginas hijas.
- **Publica lo que debe ser público.** Convierte un espacio en un sitio web de
  solo lectura, con búsqueda y un «Ask AI» opcional para los visitantes, en una
  ruta de tu instancia, en un subdominio o en tu propio dominio.
- **Un solo comando para ponerlo en marcha.** Docker, y nada que configurar en
  el primer arranque.

---

## Git de principio a fin

La mayoría de las wikis guardan el contenido en una base de datos y ofrecen Git
como exportación. Folio hace lo contrario: **el repositorio Git es la wiki**. La
base de datos guarda el índice, los permisos y el estado de la edición en vivo,
nunca la única copia de tus textos.

Un espacio en disco es una carpeta normal: las páginas son archivos `.md`, las
tablas de datos `.table.md`, los formularios `.form.md`, las pizarras
`.excalidraw.svg`, y los PDF y DOCX también son páginas.

Cuando la página queda en reposo, Folio hace un commit con la persona que la
editó como autora. Pulsa **Sincronizar** y los cambios llegan al repositorio
remoto; un compañero que edite desde la terminal verá sus cambios en la página.

## Escribe en equipo

Los documentos, las tablas de datos y las pizarras los editan varias personas a
la vez. Ves quién está en la página y dónde tiene el cursor; los cambios
aparecen a medida que se escriben.

- **Comentarios sobre el texto.** Selecciona un fragmento y pulsa
  **Comentar**: el hilo queda junto a la página y responde quien pueda verla.
  Los comentarios se guardan en la base de datos, no en el Markdown, así que el
  historial de Git se mantiene limpio. Los agentes los leen y responden por MCP.
- **Menciones y notificaciones.** Escribe `@` en un comentario para elegir a una
  persona del espacio. La campana avisa de una mención y de una respuesta en un
  hilo en el que participaste.
- **Nada se pierde.** El navegador conserva una copia local hasta que el
  servidor confirma que recibió tus ediciones. Si no puede confirmarlas, la
  cabecera muestra **No guardado** y al cerrar la pestaña se pide confirmación.

## Funciona sin conexión

En el tren, en el avión, con el wifi dudoso de un hotel: sigue escribiendo.

- Las páginas y pizarras que abriste siguen siendo editables sin conexión.
- Puedes crear páginas y pizarras nuevas sin conexión y aparecen enseguida en
  el árbol.
- Todo se guarda en el dispositivo y llega al servidor por sí solo cuando vuelve
  la conexión, en la misma dirección y sin duplicados.
- Las tablas de datos, los formularios y la subida de archivos necesitan
  conexión.

## Más cosas de Folio

- **Diagramas Mermaid**, **pizarras**, **tablas de datos**, formularios y un
  grafo de enlaces entre páginas.
- **Artefactos**: publica artefactos interactivos de Claude y canvas de Cursor
  como páginas de la wiki.
- **Docs as code sin el IDE**: la carpeta `docs/` del repositorio de un
  producto se convierte en un espacio que se edita desde el navegador.
- **Gestión de accesos**: roles, matriz de accesos, registro de auditoría,
  grupos y SSO.
- **Publicar un espacio como sitio web** de solo lectura, con búsqueda y
  «Ask AI».

Lista completa: [docs/FEATURES.md](docs/FEATURES.md).

## Folio AI

Un asistente en el panel lateral que trabaja con tu wiki, no a su lado.

- **Preguntar**: solo lectura. Busca, resume, compara y explica a partir de las
  páginas a las que tienes acceso.
- **Agente**: lee y escribe. Redacta una página, actualiza una tabla, dibuja una
  pizarra, crea un formulario; siempre dentro de tus permisos, nunca más allá.
- **Se ejecuta en el servidor.** Cierra el navegador y el trabajo continúa;
  vuelve y retómalo donde estaba.
- **Las mismas herramientas que un agente externo.** El asistente usa las
  mismas herramientas que recibe un agente externo por MCP; en modo Preguntar,
  las herramientas de escritura están desactivadas en el servidor, no solo
  ocultas.

---

## Hecho para agentes

Folio es una wiki LLM para un equipo: el patrón en el que un agente mantiene una
wiki de páginas Markdown, pero aquí la wiki es compartida, vive en Git y trae
permisos, historial y un servidor MCP. Se convierte en el segundo cerebro
compartido del equipo: lo que escriben las personas y lo que aprenden los
agentes acaba en las mismas páginas.

[![evergreen-it-dev/folio MCP server](https://glama.ai/mcp/servers/evergreen-it-dev/folio/badges/score.svg)](https://glama.ai/mcp/servers/evergreen-it-dev/folio)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-evergreen-it-dev-folio-10654578/badge.svg)](https://www.tensorblock.co/mcp/servers/github-evergreen-it-dev-folio-10654578)


**Servidor MCP.** 59 herramientas en `/mcp`: listar y buscar espacios, leer,
escribir y mover páginas, formularios, tablas de datos, pizarras, bases de
Obsidian, artefactos, historial, hilos de comentarios, comprobar una página
según las reglas de redacción del espacio, y más. Conéctalo con un token de
acceso personal o mediante OAuth 2.1 desde clientes que se ejecutan en la nube
de un proveedor (claude.ai, Claude Desktop, ChatGPT).

```bash
claude mcp add folio --transport http https://wiki.example.com/mcp \
  --header "Authorization: Bearer folio_pat_…"
```

**Configuraciones listas para usar.** Los archivos para Claude Code (un plugin
y una skill), Cursor, VS Code, Codex, n8n, Open WebUI, ChatGPT y Claude están en
[integrations/](integrations/): configuraciones con marcadores de posición,
reglas para el agente e instrucciones paso a paso.

**Revisión de las ediciones de agentes.** Un administrador del espacio puede
cambiar de **Editar directamente** a **Enviar ediciones para revisión**: los
cambios del agente se convierten en propuestas y la página solo cambia cuando un
editor o administrador las acepta, viendo las diferencias línea por línea.

**Skills del equipo.** Una página con la etiqueta `skill` y una propiedad
`description` se ofrece a todos los agentes conectados, de modo que las
instrucciones del equipo viven en la wiki y no en un archivo de prompts en cada
máquina. Detalles: [docs/TEAM-SKILLS.md](docs/TEAM-SKILLS.md).

**Markdown para un agente.** Cualquier página, con sus páginas hijas si quieres,
es un enlace que devuelve Markdown limpio. Sin scraping, sin HTML y sin flujo
de inicio de sesión:

```bash
curl https://wiki.example.com/share/<token>.md
```

**claude.ai y ChatGPT.** Añade `https://wiki.example.com/mcp` como conector
personalizado, inicia sesión en Folio y permite `read` o `read` + `write`. El
conector actúa con tus permisos y sus escrituras se guardan en Git a tu nombre.
Pasos: [docs/MCP.md](docs/MCP.md#oauth-connect-from-claudeai--chatgpt). Guías
en el sitio: [Folio con Claude](https://foliowiki.online/integrations/claude/?utm_source=github&utm_medium=readme&utm_campaign=repo-es) y [Folio con Claude Code](https://foliowiki.online/integrations/claude-code/?utm_source=github&utm_medium=readme&utm_campaign=repo-es).

**Seguro por diseño.** Un token o una concesión OAuth nunca tienen más permisos
que su propietario, un token `read` no puede escribir y las acciones
administrativas no están disponibles para ninguno de los dos. Detalles:
[docs/MCP.md](docs/MCP.md).

---

## Migrar desde Confluence

Indica a Folio una página de Confluence o un árbol completo y traerá las páginas
como Markdown, con imágenes, código y listas de tareas; los paneles se
convierten en callouts. Funciona con Confluence Cloud y con instalaciones
locales; las pizarras de Confluence Cloud se convierten en pizarras Excalidraw.

Haz primero una importación de prueba: no todas las macros tienen equivalente.
[Lo que aún no existe](docs/LIMITATIONS.md) está documentado con honestidad. ¿Solo
necesitas el Markdown? Prueba el [conversor de Confluence a Markdown](https://foliowiki.online/tools/confluence-to-markdown/?utm_source=github&utm_medium=readme&utm_campaign=repo-es).

---

## Ponlo en marcha

Solo necesitas [Docker](https://docs.docker.com/get-docker/) y
[Git](https://git-scm.com/downloads).

```bash
git clone https://github.com/evergreen-it-dev/folio.git
cd folio
docker compose up -d
```

El primer arranque compila la aplicación y tarda unos minutos. Después abre
<http://localhost:4870> y crea la primera cuenta: será la administradora.

| Dónde | Cómo |
|---|---|
| Tu ordenador | `docker compose up -d` |
| Un servidor o VPS | un comando desde la imagen publicada: [`deploy/vps`](deploy/vps/) |
| Coolify, Railway, Render, DigitalOcean, Dokploy, CapRover, Easypanel, Portainer, Fly.io, Unraid, Umbrel, CasaOS | kits listos en [`deploy/`](deploy/), consulta [One-click and PaaS](docs/INSTALL.md#one-click-and-paas) |
| Cualquier otra plataforma de contenedores | desde el `Dockerfile`, con PostgreSQL, Redis y un volumen persistente; consulta los [requisitos](docs/INSTALL.md#other-platforms) |
| Vercel, Netlify y otros alojamientos serverless | no compatible: Folio es un servidor de larga duración que guarda repositorios Git en disco y mantiene conexiones en vivo |

Dominios, HTTPS, actualizaciones y copias de seguridad: [docs/INSTALL.md](docs/INSTALL.md).

**Sin telemetría.** Un Folio que ejecutas tú no envía a nadie nada sobre su uso:
no se carga ninguna biblioteca de analítica y no se abre ninguna conexión con
los autores de Folio ni con terceros. La única excepción es voluntaria y está
pensada para quien ejecuta una demo pública.

---

## Documentación

- [Sitio web: foliowiki.online](https://foliowiki.online)
- [Demo pública: demo.foliowiki.online](https://demo.foliowiki.online/?utm_source=github&utm_medium=readme&utm_campaign=repo-es): acceso compartido, se restablece cada 24 horas
- [Instalación, HTTPS, actualizaciones, copias de seguridad](docs/INSTALL.md)
- [Funciones](docs/FEATURES.md)
- [Lo que aún no existe](docs/LIMITATIONS.md)
- [MCP y REST para agentes](docs/MCP.md)
- [Skills del equipo: instrucciones para agentes como páginas de la wiki](docs/TEAM-SKILLS.md)
- [Vistas previas de enlaces en Slack y Microsoft Teams](docs/CHAT-PREVIEWS.md)
- [Registro de cambios](CHANGELOG.md)

## Desarrollo

```bash
cp .env.dev.example .env
docker compose -f docker-compose.dev.yml up -d   # PostgreSQL, Redis, MinIO
npm install
npm run dev                                      # http://localhost:4871
```

Node.js 22.12 o superior (22.13 o superior para el asistente). Consulta
[CONTRIBUTING.md](CONTRIBUTING.md) y [AGENTS.md](AGENTS.md) si quien contribuye
es un agente.

## Ayuda y seguridad

Preguntas e informes de errores: [SUPPORT.md](SUPPORT.md). Informa de las
vulnerabilidades en privado, como se describe en [SECURITY.md](SECURITY.md).

## Licencia

[MIT](LICENSE)

---

*La documentación completa y actualizada está en inglés, en [README.md](README.md); la traducción puede ir por detrás del original.*
