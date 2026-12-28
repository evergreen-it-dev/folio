# Folio

[English](README.md) · [Українська](README.uk.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Español](README.es.md) · [Português (Brasil)](README.pt-BR.md) · [Français](README.fr.md) · [Deutsch](README.de.md)

**Folio (foliowiki): ein KI-Wiki und ein gemeinsames zweites Gehirn für
Menschen und KI-Agenten, die Open-Source-Alternative zu Notion und
Confluence.**
Das Wiki deines Teams liegt in Git. Menschen schreiben im Browser, gemeinsam
und in Echtzeit. KI-Agenten lesen und schreiben dieselben Seiten über MCP. Ein
einziger Befehl genügt, um es selbst zu betreiben.

Website: <https://foliowiki.online> · Vorgestellt in [Self-Host Weekly (9. Oktober 2026)](https://selfh.st/weekly/2026-10-09/)

### 👉 [Live-Demo ausprobieren](https://demo.foliowiki.online/?utm_source=github&utm_medium=readme&utm_campaign=repo-de)

Ohne Installation und ohne Registrierung: Öffne sie und wähle bei der Anmeldung Sam aus. Alle nutzen denselben Zugang, und die Daten werden alle 24 Stunden zurückgesetzt. Gib dort keine persönlichen Daten und keine API-Schlüssel ein.

![Folio: eine Seite, an der Folio AI arbeitet, ein Whiteboard und eine Datentabelle](docs/images/overview.png)

```bash
git clone https://github.com/evergreen-it-dev/folio.git
cd folio
docker compose up -d
```

Öffne <http://localhost:4870>, lege das erste Konto an und schreib los.

Noch nichts installieren? Probiere zuerst die [Live-Demo](https://demo.foliowiki.online/?utm_source=github&utm_medium=readme&utm_campaign=repo-de) aus.

---

## Warum Folio

- **Die Inhalte gehören dir.** Jede Seite ist eine einfache Datei in einem
  Git-Repository, das du kontrollierst. Du musst nichts exportieren und bist an
  keinen Anbieter gebunden: Wenn du Folio morgen nicht mehr nutzt, sind die
  Dateien immer noch da und in jedem Editor lesbar.
- **Es funktioniert, wie ein Wiki funktionieren soll.** Bearbeiten in Echtzeit,
  Seitenbaum, Suche, Zugriffsrechte, Verlauf und Freigabelinks. An bereits
  geöffneten Dokumenten und Whiteboards kannst du auch offline weiterarbeiten.
- **Agenten sind vollwertige Nutzer.** Kein nachträglich angebauter Chatbot,
  sondern ein eingebauter Assistent, dein eigener Agent in jedem Bereich, ein
  vollständiger MCP-Server und Markdown-Links für Agenten.
- **Dokumente, Tabellen, Whiteboards, Diagramme und Dateien in einem Baum.**
  Die Roadmap-Tabelle liegt neben der Spezifikation, neben dem Whiteboard zur
  Architektur, neben dem unterschriebenen PDF. Canvas-Dateien und Bases aus
  Obsidian öffnen sich als Seiten, ebenso interaktive Artefakte, die deine
  Agenten erstellen.
- **Sieh, wie deine Seiten zusammenhängen.** Ein Graph für den ganzen Bereich
  und ein lokaler Graph neben jeder Seite. Beide entstehen aus den Links, die
  dein Team ohnehin setzt, und zeigen nur, was die lesende Person öffnen darf.
- **Für Teams gemacht.** Gruppen, Single Sign-on mit OpenID Connect und SAML
  2.0, Kontenverwaltung über SCIM, ein Audit-Protokoll und Einschränkungen für
  Seiten, die auch für ihre Unterseiten gelten.
- **Veröffentliche, was öffentlich sein soll.** Mach aus einem Bereich eine
  Website zum Lesen, mit Suche und auf Wunsch mit „KI fragen“ für Besucher: unter
  einem Pfad deiner Instanz, einer Subdomain oder deiner eigenen Domain.
- **Mit einem Befehl gestartet.** Docker genügt, und vor dem ersten Start gibt
  es nichts zu konfigurieren.

---

## Git von Anfang bis Ende

Die meisten Wikis speichern ihre Inhalte in einer Datenbank und bieten Git als
Export an. Folio macht es umgekehrt: **Das Git-Repository ist das Wiki.** In der
Datenbank stehen der Index, die Rechte und der Stand laufender Bearbeitungen,
aber nie die einzige Kopie deiner Texte.

Auf der Festplatte ist ein Bereich ein gewöhnlicher Ordner: Seiten sind
`.md`-Dateien, Datentabellen `.table.md`, Formulare `.form.md` und Whiteboards
`.excalidraw.svg`. PDF- und DOCX-Dateien sind ebenfalls Seiten.

Kommt ein Bereich zur Ruhe, erstellt Folio einen Commit im Namen der Person, die
zuletzt etwas bearbeitet hat. Klicke auf **Synchronisieren**, und die Änderungen
werden ins Remote-Repository übertragen. Pusht jemand aus dem Team Commits aus
dem Terminal, erscheinen auch diese Änderungen auf der Seite.

## Gemeinsam schreiben

Dokumente, Datentabellen und Whiteboards lassen sich von mehreren Personen
gleichzeitig bearbeiten. Du siehst, wer auf der Seite ist und wo der jeweilige
Cursor steht. Änderungen erscheinen schon beim Tippen.

- **Kommentare am Text.** Markiere eine Stelle und klicke auf **Kommentieren**.
  Die Diskussion bleibt neben der Seite, und antworten kann, wer die Seite sehen
  darf. Kommentare liegen in der Datenbank und nicht im Markdown, damit der
  Git-Verlauf sauber bleibt. Agenten lesen und beantworten sie über MCP.
- **Erwähnungen und Benachrichtigungen.** Tippe `@` in einen Kommentar, um eine
  Person aus dem Bereich auszuwählen. Die Glocke meldet Erwähnungen und
  Antworten in Diskussionen, an denen du beteiligt bist.
- **Änderungen bleiben beim Moduswechsel erhalten.** Der Browser behält eine
  lokale Kopie, bis der Server deine Änderungen bestätigt hat. Bleibt die
  Bestätigung aus, steht oben auf der Seite **Nicht gespeichert**, und beim
  Schließen des Tabs wird nachgefragt.

## Funktioniert offline

Im Zug, im Flugzeug, im wackligen Hotel-WLAN: Schreib einfach weiter.

- Seiten und Whiteboards, die du geöffnet hattest, lassen sich offline weiter
  bearbeiten.
- Neue Seiten und Whiteboards kannst du auch offline anlegen. Sie erscheinen
  sofort im Seitenbaum.
- Alles wird auf dem Gerät gespeichert und gelangt von selbst zum Server, sobald
  die Verbindung zurück ist: an dieselbe Stelle und ohne Duplikate.
- Datentabellen, Formulare und das Hochladen von Dateien brauchen eine
  Verbindung.

## Außerdem in Folio

- **Mermaid-Diagramme**, **Whiteboards**, **Datentabellen**, Formulare und ein
  Graph der Links zwischen den Seiten.
- **Artefakte**: Veröffentliche interaktive Artefakte aus Claude und
  Canvases aus Cursor als Wiki-Seiten.
- **Docs as Code ohne IDE**: Der Ordner `docs/` eines Produkt-Repositorys wird
  zu einem Bereich, den du im Browser bearbeitest.
- **Zugriffsverwaltung**: Rollen, Zugriffsmatrix, Audit-Protokoll, Gruppen und
  SSO.
- **Einen Bereich als Website veröffentlichen**, nur zum Lesen, mit Suche und
  „KI fragen“.

Vollständige Liste: [docs/FEATURES.md](docs/FEATURES.md).

## Folio AI

Ein Assistent in der Seitenleiste, der mit deinem Wiki arbeitet und nicht
daneben her.

- **Fragen**: nur lesen. Er sucht, fasst zusammen, vergleicht und erklärt
  anhand der Seiten, auf die du Zugriff hast.
- **Agent**: lesen und schreiben. Er entwirft eine Seite, aktualisiert eine
  Tabelle, zeichnet ein Whiteboard oder erstellt ein Formular, immer im Rahmen
  deiner Rechte und nie darüber hinaus.
- **Er läuft auf dem Server.** Schließe den Browser, und die Arbeit geht weiter.
  Komm zurück und mach dort weiter, wo du warst.
- **Dieselben Tools wie ein externer Agent.** Der Assistent nutzt dieselben
  Tools, die ein externer Agent über MCP bekommt. Im Modus „Fragen“ sind die
  schreibenden Tools auf dem Server abgeschaltet und nicht nur ausgeblendet.

---

## Für Agenten gebaut

Folio ist ein LLM-Wiki für ein Team. Das Muster ist bekannt: Ein Agent pflegt
ein Wiki aus Markdown-Seiten. Hier aber gehört das Wiki allen gemeinsam, liegt
in Git und bringt Rechte, Verlauf und einen MCP-Server mit. So wird es zum
gemeinsamen zweiten Gehirn des Teams: Was Menschen schreiben und was Agenten
lernen, landet auf denselben Seiten.

[![evergreen-it-dev/folio MCP server](https://glama.ai/mcp/servers/evergreen-it-dev/folio/badges/score.svg)](https://glama.ai/mcp/servers/evergreen-it-dev/folio)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-evergreen-it-dev-folio-10654578/badge.svg)](https://www.tensorblock.co/mcp/servers/github-evergreen-it-dev-folio-10654578)


**MCP-Server.** 59 Tools unter `/mcp`: Bereiche auflisten und durchsuchen,
Seiten lesen, schreiben und verschieben, Formulare, Datentabellen, Whiteboards,
Obsidian-Bases, Artefakte, Verlauf und Diskussionen, eine Seite anhand der
Schreibregeln des Bereichs prüfen und mehr. Verbinde dich mit einem persönlichen
Zugriffstoken oder per OAuth 2.1 von Clients aus, die in der Cloud eines
Anbieters laufen (claude.ai, Claude Desktop, ChatGPT).

```bash
claude mcp add folio --transport http https://wiki.example.com/mcp \
  --header "Authorization: Bearer folio_pat_…"
```

**Fertige Konfigurationen.** Die Dateien für Claude Code (ein Plugin und ein
Skill), Cursor, VS Code, Codex, n8n, Open WebUI, ChatGPT und Claude liegen in
[integrations/](integrations/): Konfigurationen mit Platzhaltern, Regeln für den
Agenten und Anleitungen Schritt für Schritt.

**Änderungen von Agenten prüfen.** Bereichs-Admins können im Bereichsmenü unter
**KI-Agenten…** von **Sofort ändern** auf **Änderungen zur Prüfung vorlegen**
umstellen. Neue und geänderte Markdown-Seiten eines Agenten werden dann zu
Vorschlägen: Unter **Zur Prüfung** stehen die Unterschiede Zeile für Zeile, und
übernommen wird erst, was jemand mit der Rolle Bearbeiter oder Admin annimmt.
Kommentare erscheinen weiterhin sofort. Fast alle anderen Änderungen, etwa an
Whiteboards oder Datentabellen, sind für Agenten in diesem Modus gesperrt.

**Team-Skills.** Eine Seite mit dem Tag `skill` und einer Eigenschaft
`description` wird jedem verbundenen Agenten angeboten, der sie lesen darf. So
stehen die Anweisungen des Teams im Wiki und nicht in einer Prompt-Datei auf
jedem Rechner. Mehr dazu: [docs/TEAM-SKILLS.md](docs/TEAM-SKILLS.md).

**Markdown für Agenten.** Jede Seite lässt sich, auf Wunsch samt Unterseiten, per
Freigabelink teilen. Mit der Endung `.md` liefert der Link sauberes Markdown,
ohne Scraping, ohne HTML und ohne Anmeldung:

```bash
curl https://wiki.example.com/share/<token>.md
```

**claude.ai und ChatGPT.** Füge `https://wiki.example.com/mcp` als eigenen
Connector hinzu, melde dich bei Folio an und erlaube `read` oder
`read` + `write`. Der Connector handelt mit deinen Rechten, und was er schreibt,
steht unter deinem Namen in Git. Die Schritte:
[docs/MCP.md](docs/MCP.md#oauth-connect-from-claudeai--chatgpt). Anleitungen auf
der Website: [Folio mit Claude](https://foliowiki.online/integrations/claude/?utm_source=github&utm_medium=readme&utm_campaign=repo-de) und [Folio mit Claude Code](https://foliowiki.online/integrations/claude-code/?utm_source=github&utm_medium=readme&utm_campaign=repo-de).

**Von Grund auf sicher.** Weder ein Token noch eine OAuth-Freigabe hat mehr
Rechte als die Person dahinter. Ein `read`-Token kann nicht schreiben, und
Verwaltungsaktionen sind mit beiden nicht möglich. Mehr dazu:
[docs/MCP.md](docs/MCP.md).

---

## Von Confluence umziehen

Gib den Link zu einer Confluence-Seite oder einem ganzen Seitenbaum ein, und
Folio importiert die Seiten als Markdown, mit Bildern, Code und Aufgabenlisten. Panels
werden zu Hinweisboxen. Das klappt mit Confluence Cloud und mit selbst
betriebenen Installationen. Whiteboards aus Confluence Cloud werden in
Excalidraw-Whiteboards umgewandelt.

Mach zuerst einen Probeimport, denn nicht jedes Makro hat eine Entsprechung.
[Was es noch nicht gibt](docs/LIMITATIONS.md), ist offen dokumentiert. Du
brauchst nur das Markdown? Dann nimm den [Konverter von Confluence nach
Markdown](https://foliowiki.online/tools/confluence-to-markdown/?utm_source=github&utm_medium=readme&utm_campaign=repo-de).

---

## Folio betreiben

Du brauchst nur [Docker](https://docs.docker.com/get-docker/) und
[Git](https://git-scm.com/downloads).

```bash
git clone https://github.com/evergreen-it-dev/folio.git
cd folio
docker compose up -d
```

Beim ersten Start wird die Anwendung gebaut, das dauert ein paar Minuten. Öffne
danach <http://localhost:4870> und lege das erste Konto an. Es wird das
Admin-Konto.

| Wo | Wie |
|---|---|
| Dein Rechner | `docker compose up -d` |
| Ein Server oder VPS | ein Befehl mit dem veröffentlichten Image: [`deploy/vps`](deploy/vps/) |
| Coolify, Railway, Render, DigitalOcean, Dokploy, CapRover, Easypanel, Portainer, Fly.io, Unraid, Umbrel, CasaOS | fertige Vorlagen in [`deploy/`](deploy/), siehe [One-click and PaaS](docs/INSTALL.md#one-click-and-paas) |
| Jede andere Container-Plattform | aus dem `Dockerfile`, mit PostgreSQL, Redis und einem dauerhaften Volume, siehe [Voraussetzungen](docs/INSTALL.md#other-platforms) |
| Vercel, Netlify und anderes Serverless-Hosting | nicht unterstützt: Folio ist ein dauerhaft laufender Server, der Git-Repositorys auf der Festplatte hält und Live-Verbindungen offen lässt |

Domains, HTTPS, Updates und Backups: [docs/INSTALL.md](docs/INSTALL.md).

**Keine Telemetrie.** Ein Folio, das du selbst betreibst, schickt niemandem
Daten über deine Nutzung: Es lädt keine Analysebibliothek und öffnet keine
Verbindung zu den Entwicklern von Folio oder zu Dritten. Ausnahmen gibt es nur,
wenn du sie selbst einschaltest, etwa für eine öffentliche Demo.

---

## Dokumentation

- [Website: foliowiki.online](https://foliowiki.online)
- [Öffentliche Demo: demo.foliowiki.online](https://demo.foliowiki.online/?utm_source=github&utm_medium=readme&utm_campaign=repo-de), gemeinsamer Zugang, alle 24 Stunden zurückgesetzt
- [Installation, HTTPS, Updates, Backups](docs/INSTALL.md)
- [Funktionen](docs/FEATURES.md)
- [Was es noch nicht gibt](docs/LIMITATIONS.md)
- [MCP und REST für Agenten](docs/MCP.md)
- [Team-Skills: Anweisungen für Agenten als Wiki-Seiten](docs/TEAM-SKILLS.md)
- [Linkvorschauen in Slack und Microsoft Teams](docs/CHAT-PREVIEWS.md)
- [Änderungsprotokoll](CHANGELOG.md)

## Entwicklung

```bash
cp .env.dev.example .env
docker compose -f docker-compose.dev.yml up -d   # PostgreSQL, Redis, MinIO
npm install
npm run dev                                      # http://localhost:4871
```

Node.js 22.12 oder neuer (für den Assistenten 22.13 oder neuer). Siehe
[CONTRIBUTING.md](CONTRIBUTING.md) und, wenn ein Agent beiträgt,
[AGENTS.md](AGENTS.md).

## Hilfe und Sicherheit

Fragen und Fehlermeldungen: [SUPPORT.md](SUPPORT.md). Melde Sicherheitslücken
bitte vertraulich, wie in [SECURITY.md](SECURITY.md) beschrieben.

## Lizenz

[MIT](LICENSE)

---

*Die vollständige und aktuelle Dokumentation ist auf Englisch und steht in [README.md](README.md). Diese Übersetzung kann hinter dem Original zurückliegen.*
