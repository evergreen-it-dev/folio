# Folio

[English](README.md) · [Українська](README.uk.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Español](README.es.md) · [Português (Brasil)](README.pt-BR.md) · [Français](README.fr.md) · [Deutsch](README.de.md)

**Folio (foliowiki) : un wiki doté d’IA et un « second cerveau » partagé pour
les personnes et les agents d’IA, l’alternative open source à Notion et
Confluence.**
Le wiki de votre équipe vit dans Git. Les personnes écrivent dans le
navigateur, ensemble et en temps réel. Les agents d’IA lisent et écrivent les
mêmes pages via MCP. Une seule commande pour l’héberger vous-même.

Site web : <https://foliowiki.online> · Cité dans [Self-Host Weekly (9 octobre 2026)](https://selfh.st/weekly/2026-10-09/)

### 👉 [Essayez la démo en ligne](https://demo.foliowiki.online/?utm_source=github&utm_medium=readme&utm_campaign=repo-fr)

Rien à installer et aucune inscription : ouvrez-la et choisissez Sam sur l’écran de connexion. L’accès est partagé et les données sont réinitialisées toutes les 24 heures ; ne saisissez ni données personnelles ni clés d’API.

![Folio : une page avec Folio AI au travail, un tableau blanc et un tableau de données](docs/images/overview.png)

```bash
git clone https://github.com/evergreen-it-dev/folio.git
cd folio
docker compose up -d
```

Ouvrez <http://localhost:4870>, créez le premier compte et commencez à écrire.

Vous ne voulez encore rien installer ? Essayez d’abord la [démo en ligne](https://demo.foliowiki.online/?utm_source=github&utm_medium=readme&utm_campaign=repo-fr).

---

## Pourquoi Folio

- **Le contenu vous appartient.** Chaque page est un fichier texte brut dans un
  dépôt Git que vous contrôlez. Pas d’étape d’export et pas de dépendance à un
  fournisseur : si vous cessez d’utiliser Folio demain, les fichiers sont
  toujours là et lisibles dans n’importe quel éditeur.
- **Un wiki qui fonctionne comme un wiki doit fonctionner.** Édition en temps
  réel, arborescence de pages, recherche, droits d’accès, historique et liens
  de partage ; et il continue de fonctionner hors ligne.
- **Les agents sont des utilisateurs à part entière.** Ce n’est pas un chatbot
  greffé à côté : il y a un assistant intégré, votre propre agent dans chaque
  espace, un serveur MCP complet et des liens Markdown pensés pour les agents.
- **Documents, tableaux, tableaux blancs, diagrammes et fichiers dans une même
  arborescence.** Un tableau de feuille de route à côté de la spécification, à
  côté du schéma d’architecture, à côté du PDF signé. Les canvas et les bases
  Obsidian s’ouvrent comme des pages, tout comme les artefacts interactifs que
  créent vos agents.
- **Voyez comment vos pages sont reliées.** Un graphe de l’espace et un graphe
  local à côté de chaque page, construits à partir des liens que votre équipe
  écrit déjà et qui n’affichent que ce que le lecteur peut ouvrir.
- **Pensé pour les équipes.** Groupes, authentification unique avec OpenID
  Connect et SAML 2.0, provisionnement SCIM, journal d’audit et restrictions de
  page héritées par les pages enfants.
- **Publiez ce qui doit être public.** Transformez un espace en site web en
  lecture seule, avec recherche et un « Ask AI » facultatif pour les
  visiteurs, sur un chemin de votre instance, sur un sous-domaine ou sur votre
  propre domaine.
- **Une seule commande pour le lancer.** Docker, et rien à configurer au
  premier démarrage.

---

## Git de bout en bout

La plupart des wikis stockent le contenu dans une base de données et proposent
Git comme export. Folio fait l’inverse : **le dépôt Git est le wiki**. La base
de données conserve l’index, les droits et l’état de l’édition en direct, mais
jamais l’unique copie de vos textes.

Un espace sur disque est un dossier ordinaire : les pages sont des fichiers
`.md`, les tableaux de données des `.table.md`, les formulaires des `.form.md`,
les tableaux blancs des `.excalidraw.svg`, et les PDF et DOCX sont eux aussi
des pages.

Lorsque la page reste au repos, Folio crée un commit dont l’auteur est la
personne qui l’a modifiée. Cliquez sur **Synchroniser** et les modifications
partent vers le dépôt distant ; un collègue qui édite depuis le terminal verra
ses changements dans la page.

## Écrivez en équipe

Les documents, les tableaux de données et les tableaux blancs sont édités par
plusieurs personnes à la fois. Vous voyez qui est sur la page et où se trouve
son curseur ; les modifications apparaissent au fil de la frappe.

- **Commentaires sur le texte.** Sélectionnez un passage et cliquez sur
  **Commenter** : le fil reste à côté de la page et répond qui peut la voir.
  Les commentaires sont stockés dans la base de données, pas dans le Markdown,
  ce qui garde l’historique Git propre. Les agents les lisent et y répondent
  via MCP.
- **Mentions et notifications.** Tapez `@` dans un commentaire pour choisir une
  personne de l’espace. La cloche signale une mention et une réponse dans un
  fil auquel vous avez participé.
- **Rien ne se perd.** Le navigateur conserve une copie locale jusqu’à ce que
  le serveur confirme avoir reçu vos modifications. S’il ne peut pas les
  confirmer, l’en-tête affiche **Non enregistré** et la fermeture de l’onglet
  demande une confirmation.

## Fonctionne hors ligne

Dans le train, dans l’avion, avec le wifi douteux d’un hôtel : continuez à
écrire.

- Les pages et tableaux blancs que vous avez ouverts restent modifiables hors
  ligne.
- Vous pouvez créer de nouvelles pages et de nouveaux tableaux blancs hors
  ligne ; ils apparaissent aussitôt dans l’arborescence.
- Tout est enregistré sur l’appareil et parvient au serveur tout seul au retour
  de la connexion, au même endroit et sans doublons.
- Les tableaux de données, les formulaires et l’envoi de fichiers nécessitent
  une connexion.

## Et aussi dans Folio

- **Diagrammes Mermaid**, **tableaux blancs**, **tableaux de données**,
  formulaires et un graphe de liens entre pages.
- **Artefacts** : publiez des artefacts interactifs de Claude et des canvas de
  Cursor comme pages du wiki.
- **Docs as code sans l’IDE** : le dossier `docs/` du dépôt d’un produit
  devient un espace que l’on édite depuis le navigateur.
- **Gestion des accès** : rôles, matrice d’accès, journal d’audit, groupes et
  SSO.
- **Publier un espace comme site web** en lecture seule, avec recherche et
  « Ask AI ».

Liste complète : [docs/FEATURES.md](docs/FEATURES.md).

## Folio AI

Un assistant dans le panneau latéral qui travaille avec votre wiki, et non à
côté.

- **Demander** : lecture seule. Il cherche, résume, compare et explique à
  partir des pages auxquelles vous avez accès.
- **Agent** : lit et écrit. Il rédige une page, met à jour un tableau, dessine
  un tableau blanc, crée un formulaire ; toujours dans le cadre de vos droits,
  jamais au-delà.
- **Il s’exécute sur le serveur.** Fermez le navigateur et le travail continue ;
  revenez et reprenez là où vous en étiez.
- **Les mêmes outils qu’un agent externe.** L’assistant utilise les mêmes outils
  que ceux reçus par un agent externe via MCP ; en mode Demander, les outils
  d’écriture sont désactivés côté serveur, pas seulement masqués.

---

## Conçu pour les agents

Folio est un wiki LLM pour une équipe : le schéma où un agent entretient un
wiki de pages Markdown, mais ici le wiki est partagé, vit dans Git et apporte
droits, historique et un serveur MCP. Il devient le second cerveau partagé de
l’équipe : ce qu’écrivent les personnes et ce qu’apprennent les agents se
retrouvent dans les mêmes pages.

[![evergreen-it-dev/folio MCP server](https://glama.ai/mcp/servers/evergreen-it-dev/folio/badges/score.svg)](https://glama.ai/mcp/servers/evergreen-it-dev/folio)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-evergreen-it-dev-folio-10654578/badge.svg)](https://www.tensorblock.co/mcp/servers/github-evergreen-it-dev-folio-10654578)


**Serveur MCP.** 59 outils sur `/mcp` : lister et rechercher les espaces, lire,
écrire et déplacer des pages, des formulaires, des tableaux de données, des
tableaux blancs, des bases Obsidian, des artefacts, l’historique, des fils de
commentaires, vérifier une page selon les règles de rédaction de l’espace, et
plus encore. Connectez-le avec un jeton d’accès personnel ou via OAuth 2.1 depuis
des clients qui s’exécutent dans le cloud d’un fournisseur (claude.ai, Claude
Desktop, ChatGPT).

```bash
claude mcp add folio --transport http https://wiki.example.com/mcp \
  --header "Authorization: Bearer folio_pat_…"
```

**Configurations prêtes à l’emploi.** Les fichiers pour Claude Code (un plugin
et une skill), Cursor, VS Code, Codex, n8n, Open WebUI, ChatGPT et Claude se
trouvent dans [integrations/](integrations/) : configurations avec
espaces réservés, règles pour l’agent et instructions pas à pas.

**Relecture des modifications des agents.** Un administrateur de l’espace peut
passer de **Modifier directement** à **Soumettre les modifications pour
relecture** : les changements de l’agent deviennent des propositions et la page
ne change que lorsqu’un éditeur ou un administrateur les accepte, en voyant les
différences ligne par ligne.

**Skills d’équipe.** Une page portant l’étiquette `skill` et une propriété
`description` est proposée à tous les agents connectés, de sorte que les
instructions de l’équipe vivent dans le wiki et non dans un fichier de prompts
sur chaque machine. Détails : [docs/TEAM-SKILLS.md](docs/TEAM-SKILLS.md).

**Markdown pour un agent.** N’importe quelle page, avec ses pages enfants si
vous le souhaitez, est un lien qui renvoie du Markdown propre. Sans scraping,
sans HTML et sans parcours de connexion :

```bash
curl https://wiki.example.com/share/<token>.md
```

**claude.ai et ChatGPT.** Ajoutez `https://wiki.example.com/mcp` comme
connecteur personnalisé, connectez-vous à Folio et autorisez `read` ou
`read` + `write`. Le connecteur agit avec vos droits et ses écritures sont
enregistrées dans Git en votre nom. Étapes :
[docs/MCP.md](docs/MCP.md#oauth-connect-from-claudeai--chatgpt). Guides sur le
site : [Folio avec Claude](https://foliowiki.online/integrations/claude/?utm_source=github&utm_medium=readme&utm_campaign=repo-fr) et [Folio avec Claude Code](https://foliowiki.online/integrations/claude-code/?utm_source=github&utm_medium=readme&utm_campaign=repo-fr).

**Sûr par conception.** Un jeton ou une autorisation OAuth n’a jamais plus de
droits que son propriétaire, un jeton `read` ne peut pas écrire et les actions
d’administration ne sont disponibles ni pour l’un ni pour l’autre. Détails :
[docs/MCP.md](docs/MCP.md).

---

## Migrer depuis Confluence

Indiquez à Folio une page Confluence ou une arborescence entière et il
importera les pages en Markdown, avec images, code et listes de tâches ; les
panneaux deviennent des callouts. Cela fonctionne avec Confluence Cloud comme
avec les installations sur site ; les tableaux blancs de Confluence Cloud sont
convertis en tableaux blancs Excalidraw.

Faites d’abord un import d’essai : toutes les macros n’ont pas d’équivalent.
[Ce qui n’existe pas encore](docs/LIMITATIONS.md) est documenté en toute
franchise. Vous n’avez besoin que du Markdown ? Essayez le [convertisseur
Confluence vers Markdown](https://foliowiki.online/tools/confluence-to-markdown/?utm_source=github&utm_medium=readme&utm_campaign=repo-fr).

---

## Lancez-le

Il vous suffit de [Docker](https://docs.docker.com/get-docker/) et de
[Git](https://git-scm.com/downloads).

```bash
git clone https://github.com/evergreen-it-dev/folio.git
cd folio
docker compose up -d
```

Le premier démarrage compile l’application et prend quelques minutes. Ouvrez
ensuite <http://localhost:4870> et créez le premier compte : ce sera
l’administrateur.

| Où | Comment |
|---|---|
| Votre ordinateur | `docker compose up -d` |
| Un serveur ou un VPS | une commande depuis l’image publiée : [`deploy/vps`](deploy/vps/) |
| Coolify, Railway, Render, DigitalOcean, Dokploy, CapRover, Easypanel, Portainer, Fly.io, Unraid, Umbrel, CasaOS | kits prêts à l’emploi dans [`deploy/`](deploy/), voir [One-click and PaaS](docs/INSTALL.md#one-click-and-paas) |
| Toute autre plateforme de conteneurs | à partir du `Dockerfile`, avec PostgreSQL, Redis et un volume persistant ; voir les [prérequis](docs/INSTALL.md#other-platforms) |
| Vercel, Netlify et autres hébergements serverless | non pris en charge : Folio est un serveur de longue durée qui conserve des dépôts Git sur disque et maintient des connexions en direct |

Domaines, HTTPS, mises à jour et sauvegardes : [docs/INSTALL.md](docs/INSTALL.md).

**Sans télémétrie.** Un Folio que vous exécutez vous-même n’envoie à personne
la moindre information sur son usage : aucune bibliothèque d’analyse n’est
chargée et aucune connexion n’est ouverte vers les auteurs de Folio ni vers des
tiers. La seule exception est facultative et destinée à qui exécute une démo
publique.

---

## Documentation

- [Site web : foliowiki.online](https://foliowiki.online)
- [Démo publique : demo.foliowiki.online](https://demo.foliowiki.online/?utm_source=github&utm_medium=readme&utm_campaign=repo-fr) : accès partagé, réinitialisée toutes les 24 heures
- [Installation, HTTPS, mises à jour, sauvegardes](docs/INSTALL.md)
- [Fonctionnalités](docs/FEATURES.md)
- [Ce qui n’existe pas encore](docs/LIMITATIONS.md)
- [MCP et REST pour les agents](docs/MCP.md)
- [Skills d’équipe : instructions pour agents sous forme de pages du wiki](docs/TEAM-SKILLS.md)
- [Aperçus de liens dans Slack et Microsoft Teams](docs/CHAT-PREVIEWS.md)
- [Journal des modifications](CHANGELOG.md)

## Développement

```bash
cp .env.dev.example .env
docker compose -f docker-compose.dev.yml up -d   # PostgreSQL, Redis, MinIO
npm install
npm run dev                                      # http://localhost:4871
```

Node.js 22.12 ou supérieur (22.13 ou supérieur pour l’assistant). Voir
[CONTRIBUTING.md](CONTRIBUTING.md) et [AGENTS.md](AGENTS.md) si la personne
qui contribue est un agent.

## Aide et sécurité

Questions et signalements de bogues : [SUPPORT.md](SUPPORT.md). Signalez les
vulnérabilités en privé, comme décrit dans [SECURITY.md](SECURITY.md).

## Licence

[MIT](LICENSE)

---

*La documentation complète et à jour est en anglais, dans [README.md](README.md) ; la traduction peut avoir du retard sur l’original.*
