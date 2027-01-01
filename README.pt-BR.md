# Folio

[English](README.md) · [Українська](README.uk.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Español](README.es.md) · [Português (Brasil)](README.pt-BR.md) · [Français](README.fr.md) · [Deutsch](README.de.md)

**Folio (foliowiki): uma wiki com IA e um «segundo cérebro» compartilhado para
pessoas e agentes de IA, a alternativa open source ao Notion e ao Confluence.**
A wiki da sua equipe vive no Git. As pessoas escrevem no navegador, juntas e em
tempo real. Agentes de IA leem e escrevem as mesmas páginas via MCP. Um único
comando para hospedar por conta própria.

Site: <https://foliowiki.online> · Citado na [Self-Host Weekly (9 de outubro de 2026)](https://selfh.st/weekly/2026-10-09/)

### 👉 [Experimente a demo ao vivo](https://demo.foliowiki.online/?utm_source=github&utm_medium=readme&utm_campaign=repo-pt)

Sem instalar nada e sem cadastro: abra e escolha Sam na tela de login. O login é compartilhado e os dados são redefinidos a cada 24 horas; não informe dados pessoais nem chaves de API.

![Folio: uma página com o Folio AI trabalhando, um quadro branco e uma tabela de dados](docs/images/overview.png)

```bash
git clone https://github.com/evergreen-it-dev/folio.git
cd folio
docker compose up -d
```

Abra <http://localhost:4870>, crie a primeira conta e comece a escrever.

Ainda não quer instalar? Experimente antes a [demo ao vivo](https://demo.foliowiki.online/?utm_source=github&utm_medium=readme&utm_campaign=repo-pt).

---

## Por que o Folio

- **O conteúdo é seu.** Cada página é um arquivo simples em um repositório Git
  que você controla. Sem etapa de exportação e sem dependência de fornecedor:
  se você deixar de usar o Folio amanhã, os arquivos continuam lá, legíveis em
  qualquer editor.
- **Funciona como uma wiki deve funcionar.** Edição em tempo real, árvore de
  páginas, busca, permissões de acesso, histórico e compartilhamento por link;
  e continua funcionando offline.
- **Agentes são usuários de primeira classe.** Não é um chatbot colado ao lado:
  há um assistente integrado, seu próprio agente em cada espaço, um servidor
  MCP completo e links Markdown feitos para agentes.
- **Documentos, tabelas, quadros brancos, diagramas e arquivos na mesma árvore.**
  Uma tabela de roadmap ao lado da especificação, ao lado do quadro de
  arquitetura, ao lado do PDF assinado. Canvas e bases do Obsidian abrem como
  páginas, assim como os artefatos interativos que seus agentes criam.
- **Veja como suas páginas se conectam.** Um grafo do espaço e um grafo local ao
  lado de cada página, construídos com os links que sua equipe já escreve e
  mostrando apenas o que o leitor pode abrir.
- **Feito para equipes.** Grupos, login único com OpenID Connect e SAML 2.0,
  provisionamento SCIM, log de auditoria e restrições de página herdadas pelas
  páginas filhas.
- **Publique o que deve ser público.** Transforme um espaço em um site somente
  leitura, com busca e um «Ask AI» opcional para os visitantes, em um caminho da
  sua instância, em um subdomínio ou no seu próprio domínio.
- **Um comando para rodar.** Docker, e nada para configurar na primeira
  inicialização.

---

## Git de ponta a ponta

A maioria das wikis guarda o conteúdo em um banco de dados e oferece o Git como
exportação. O Folio faz o contrário: **o repositório Git é a wiki**. O banco de
dados guarda o índice, as permissões e o estado da edição ao vivo, nunca a única
cópia dos seus textos.

Um espaço em disco é uma pasta comum: páginas são arquivos `.md`, tabelas de
dados são `.table.md`, formulários são `.form.md`, quadros brancos são
`.excalidraw.svg`, e PDF e DOCX também são páginas.

Quando a página fica parada, o Folio faz um commit tendo como autor a pessoa que
editou. Clique em **Sincronizar** e as mudanças chegam ao repositório remoto;
um colega que edita pelo terminal vê as alterações dele na página.

## Escreva em conjunto

Documentos, tabelas de dados e quadros brancos são editados por várias pessoas
ao mesmo tempo. Você vê quem está na página e onde está o cursor; as mudanças
aparecem conforme são digitadas.

- **Comentários no texto.** Selecione um trecho e clique em **Comentar**: a
  conversa fica ao lado da página e qualquer pessoa que possa ver a página pode
  responder. Os comentários ficam no banco de dados, não no Markdown, então o
  histórico do Git continua limpo. Agentes os leem e respondem via MCP.
- **Menções e notificações.** Digite `@` em um comentário para escolher uma
  pessoa do espaço. O sininho avisa sobre uma menção e sobre uma resposta em
  uma conversa da qual você participou.
- **Nada se perde.** O navegador mantém uma cópia local até o servidor confirmar
  que recebeu suas edições. Se ele não conseguir confirmar, o cabeçalho mostra
  **Não salvo** e fechar a aba pede confirmação antes.

## Funciona offline

No trem, no avião, no Wi-Fi ruim do hotel: continue escrevendo.

- As páginas e os quadros que você abriu continuam editáveis sem conexão.
- Páginas e quadros novos podem ser criados offline e aparecem na árvore
  imediatamente.
- Tudo fica guardado no dispositivo e chega ao servidor sozinho quando a conexão
  volta, no mesmo endereço e sem duplicatas.
- Tabelas de dados, formulários e uploads de arquivos precisam de conexão.

## Mais recursos do Folio

- **Diagramas Mermaid**, **quadros brancos**, **tabelas de dados**, formulários
  e um grafo de links entre páginas.
- **Artefatos**: publique artefatos interativos do Claude e canvas do Cursor
  como páginas da wiki.
- **Docs as code sem a IDE**: a pasta `docs/` do repositório de um produto vira
  um espaço editável no navegador.
- **Gestão de acesso**: papéis, matriz de acesso, log de auditoria, grupos e SSO.
- **Publicar um espaço como site** somente leitura, com busca e «Ask AI».

Lista completa: [docs/FEATURES.md](docs/FEATURES.md).

## Folio AI

Um assistente no painel lateral que trabalha com a sua wiki, e não ao lado dela.

- **Perguntar**: somente leitura. Encontra, resume, compara e explica com base
  nas páginas às quais você tem acesso.
- **Agente**: lê e escreve. Redige uma página, atualiza uma tabela, desenha um
  quadro, monta um formulário; sempre dentro das suas permissões, nunca além.
- **Roda no servidor.** Feche o navegador e o trabalho continua; volte e retome
  de onde parou.
- **As mesmas ferramentas de um agente externo.** O assistente usa as mesmas
  ferramentas que um agente externo recebe via MCP; no modo Perguntar, as
  ferramentas de escrita são desativadas no servidor, e não apenas ocultadas.

---

## Feito para agentes

O Folio é uma wiki LLM para uma equipe: o padrão em que um agente mantém uma
wiki de páginas Markdown, mas aqui a wiki é compartilhada, vive no Git e vem com
permissões, histórico e um servidor MCP. Ela se torna o segundo cérebro
compartilhado da equipe: o que as pessoas escrevem e o que os agentes aprendem
vão parar nas mesmas páginas.

[![evergreen-it-dev/folio MCP server](https://glama.ai/mcp/servers/evergreen-it-dev/folio/badges/score.svg)](https://glama.ai/mcp/servers/evergreen-it-dev/folio)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-evergreen-it-dev-folio-10654578/badge.svg)](https://www.tensorblock.co/mcp/servers/github-evergreen-it-dev-folio-10654578)


**Servidor MCP.** 59 ferramentas em `/mcp`: listar e buscar espaços, ler,
escrever e mover páginas, formulários, tabelas de dados, quadros brancos, bases
do Obsidian, artefatos, histórico, threads de comentários, verificar uma página
conforme as regras de escrita do espaço, e mais. Conecte com um token de acesso
pessoal ou via OAuth 2.1 a partir de clientes que rodam na nuvem de um
fornecedor (claude.ai, Claude Desktop, ChatGPT).

```bash
claude mcp add folio --transport http https://wiki.example.com/mcp \
  --header "Authorization: Bearer folio_pat_…"
```

**Configurações prontas.** Os arquivos para Claude Code (um plugin e uma skill),
Cursor, VS Code, Codex, n8n, Open WebUI, ChatGPT e Claude estão em
[integrations/](integrations/): configurações com marcadores de posição, regras
para o agente e instruções passo a passo.

**Revisão das edições de agentes.** Um administrador do espaço pode trocar
**Editar direto** por **Enviar edições para revisão**: as mudanças do agente
viram propostas e a página só muda quando um editor ou administrador as aceita,
vendo as diferenças linha a linha.

**Skills da equipe.** Uma página com a tag `skill` e uma propriedade
`description` é oferecida a todos os agentes conectados, de modo que as
instruções da equipe vivem na wiki, e não em um arquivo de prompts em cada
máquina. Detalhes: [docs/TEAM-SKILLS.md](docs/TEAM-SKILLS.md).

**Markdown para um agente.** Qualquer página, com as páginas filhas se você
quiser, é um link que devolve Markdown limpo. Sem scraping, sem HTML e sem
fluxo de login:

```bash
curl https://wiki.example.com/share/<token>.md
```

**claude.ai e ChatGPT.** Adicione `https://wiki.example.com/mcp` como conector
personalizado, entre no Folio e permita `read` ou `read` + `write`. O conector
age com as suas permissões e as escritas dele ficam no Git em seu nome. Passos:
[docs/MCP.md](docs/MCP.md#oauth-connect-from-claudeai--chatgpt). Guias no
site: [Folio com Claude](https://foliowiki.online/integrations/claude/?utm_source=github&utm_medium=readme&utm_campaign=repo-pt) e [Folio com Claude Code](https://foliowiki.online/integrations/claude-code/?utm_source=github&utm_medium=readme&utm_campaign=repo-pt).

**Seguro por projeto.** Um token ou uma concessão OAuth nunca tem mais
permissões que o seu dono, um token `read` não consegue escrever e as ações
administrativas não estão disponíveis para nenhum dos dois. Detalhes:
[docs/MCP.md](docs/MCP.md).

---

## Migrando do Confluence

Aponte o Folio para uma página do Confluence ou para uma árvore inteira e ele
traz as páginas como Markdown, com imagens, código e checklists; os painéis
viram callouts. Funciona com o Confluence Cloud e com instalações locais; os
quadros brancos do Confluence Cloud viram quadros Excalidraw.

Faça antes uma importação de teste: nem toda macro tem equivalente.
[O que ainda não existe](docs/LIMITATIONS.md) está documentado com honestidade.
Precisa só do Markdown? Experimente o [conversor de Confluence para Markdown](https://foliowiki.online/tools/confluence-to-markdown/?utm_source=github&utm_medium=readme&utm_campaign=repo-pt).

---

## Como rodar

Você só precisa do [Docker](https://docs.docker.com/get-docker/) e do
[Git](https://git-scm.com/downloads).

```bash
git clone https://github.com/evergreen-it-dev/folio.git
cd folio
docker compose up -d
```

A primeira inicialização compila a aplicação e leva alguns minutos. Depois abra
<http://localhost:4870> e crie a primeira conta: ela será a administradora.

| Onde | Como |
|---|---|
| Seu computador | `docker compose up -d` |
| Um servidor ou VPS | um comando a partir da imagem publicada: [`deploy/vps`](deploy/vps/) |
| Coolify, Railway, Render, DigitalOcean, Dokploy, CapRover, Easypanel, Portainer, Fly.io, Unraid, Umbrel, CasaOS | kits prontos em [`deploy/`](deploy/), veja [One-click and PaaS](docs/INSTALL.md#one-click-and-paas) |
| Qualquer outra plataforma de contêineres | a partir do `Dockerfile`, com PostgreSQL, Redis e um volume persistente; veja os [requisitos](docs/INSTALL.md#other-platforms) |
| Vercel, Netlify e outras hospedagens serverless | sem suporte: o Folio é um servidor de execução contínua que guarda repositórios Git em disco e mantém conexões ao vivo |

Domínios, HTTPS, atualizações e backups: [docs/INSTALL.md](docs/INSTALL.md).

**Sem telemetria.** Um Folio que você roda não envia a ninguém nada sobre o seu
uso: nenhuma biblioteca de análise é carregada e nenhuma conexão é aberta com os
autores do Folio nem com terceiros. A única exceção é opcional e destinada a
quem mantém uma demo pública.

---

## Documentação

- [Site: foliowiki.online](https://foliowiki.online)
- [Demo pública: demo.foliowiki.online](https://demo.foliowiki.online/?utm_source=github&utm_medium=readme&utm_campaign=repo-pt): login compartilhado, redefinida a cada 24 horas
- [Instalação, HTTPS, atualizações, backups](docs/INSTALL.md)
- [Recursos](docs/FEATURES.md)
- [O que ainda não existe](docs/LIMITATIONS.md)
- [MCP e REST para agentes](docs/MCP.md)
- [Skills da equipe: instruções para agentes como páginas da wiki](docs/TEAM-SKILLS.md)
- [Pré-visualização de links no Slack e no Microsoft Teams](docs/CHAT-PREVIEWS.md)
- [Changelog](CHANGELOG.md)

## Desenvolvimento

```bash
cp .env.dev.example .env
docker compose -f docker-compose.dev.yml up -d   # PostgreSQL, Redis, MinIO
npm install
npm run dev                                      # http://localhost:4871
```

Node.js 22.12 ou superior (22.13 ou superior para o assistente). Veja
[CONTRIBUTING.md](CONTRIBUTING.md) e [AGENTS.md](AGENTS.md) se quem contribui
for um agente.

## Ajuda e segurança

Dúvidas e relatos de bugs: [SUPPORT.md](SUPPORT.md). Relate vulnerabilidades de
forma privada, como descrito em [SECURITY.md](SECURITY.md).

## Licença

[MIT](LICENSE)

---

*A documentação completa e atualizada está em inglês, no [README.md](README.md); a tradução pode ficar defasada em relação ao original.*
