# Backup Butler for Home Assistant

English first, [Deutsch weiter unten](#deutsch).

## English

Shows in Home Assistant what the [Backup Butler](https://github.com/cryd-s/backup-butler) app on your Unraid server
backs up, where it goes, when it last ran, and whether everything is fine. The integration only reads: it asks the app
once a minute and shows the answer. It cannot start, change or delete anything in the app.

<img src="images/card-en.png" width="420" alt="The Backup Butler card: a sentence on how things stand, the running backup, every folder and container with its destinations, and how full each destination is">

### What you get

- A dashboard card, `custom:backup-butler-card`, that shows all of it at a glance: one sentence on how things stand,
  every folder, container and VM with the destinations it goes to, how full each destination is and how much
  of it is still free, and a history of the last runs.
- One device "Backup Butler" for the app: the status in the app's own words (everything backed up, attention, error,
  not everything backed up yet, nothing backed up yet), a problem sensor, a running sensor, the last and the next
  backup, and the amount of protected data.
- One device for each destination (for example "Storage Box"): its status, free and used space, and the last backup.
  Where the app does not know a number (for example the free space of a USB drive), the sensor shows "unknown".
- For each folder, container and VM you added in the app: its status and its last backup, on the device of the app.

New entries and destinations appear by themselves; those you remove in the app disappear again.

### Set it up

You need the app (Backup Butler 0.1.0 or newer with the section "Home Assistant" in its settings) and Home Assistant
2026.10 or newer.

1. **Create a connection code.** In the app, open "Settings", go to "Home Assistant" and choose "Create connection
   code". Copy the code; the app shows it only once.
2. **Install the integration.**
   - Home Assistant 2026.11 or newer: the button "Open in the Marketplace" in the same section of the app opens this
     repository in the Marketplace of your Home Assistant
     ([the same link](https://my.home-assistant.io/redirect/marketplace_repository/?owner=cryd-s&repository=backup-butler-homeassistant&category=integration)).
     Choose "Install". If the Marketplace does not find it, add it there with "Add from link" and the address
     `https://github.com/cryd-s/backup-butler-homeassistant`. After the installation Home Assistant asks for the
     connection code right away.
   - Older versions: add this repository as a custom repository in HACS (category "Integration") and install "Backup
     Butler". Or take what the app itself hands out in its section "Home Assistant": one command for the app
     "Terminal & SSH" that puts the files into `/config/custom_components/`, or a ZIP file that you unpack there so
     that the folder `custom_components/backup_butler/` exists. Restart Home Assistant afterwards and add the
     integration under "Settings", "Devices & services", "Add integration", "Backup Butler".
3. **Paste the connection code** when Home Assistant asks for it. If Home Assistant cannot reach the app at the
   address inside the code (it is the address your browser used), it asks for another one: enter the address with
   the IP address of the server, in the form `http://<IP address>:8484`.
4. **Add the card.** In your dashboard choose "Add card" and search for "Backup Butler". If it is not in the list,
   reload the page of Home Assistant once.

If you create a new connection code in the app, the old one stops working and Home Assistant asks for the new one. The
address can be changed later under "Reconfigure" of the integration. "Disconnect" in the app ends the connection.

### The card

The integration loads the card into every dashboard by itself; nothing has to be added as a resource.

```yaml
type: custom:backup-butler-card
```

All options are optional; the card finds its sensor by itself.

| Option | Meaning |
|---|---|
| `entity` | the status sensor, if you want to name it |
| `title` | a heading |
| `show` | a list of `status`, `entries`, `destinations`, `history` (all four by default, the history last); place the card several times to split it up |
| `entries` | `all` (default) or `problems` (only entries that are not fine) |
| `show_off` | `true` also lists entries that are switched off in the app |
| `history` | how many of the last runs the history shows, 1 to 10 (default 5) |

The history lists the last finished runs of the app, newest first: when, what, how it ended and how much was newly
backed up. A run that backed up entries unfolds to list them with their destination. An app that does not tell its
runs yet leaves the history out.

### Entities

| Where | Entity | Meaning |
|---|---|---|
| App | `sensor.backup_butler_status` | `ok`, `warning`, `problem`, `waiting` or `idle`; carries all data for the card as attributes |
| App | `binary_sensor.backup_butler_problem` | on with a warning or a problem |
| App | `binary_sensor.backup_butler_running` | on while a backup runs |
| App | `sensor.backup_butler_last_backup`, `sensor.backup_butler_next_backup` | timestamps |
| App | `sensor.backup_butler_protected_data` | amount of protected data |
| Destination | `sensor.<destination>_status`, `_free_space`, `_used_space`, `_last_backup` | per destination |
| Entry | `sensor.backup_butler_<name>_status`, `sensor.backup_butler_<name>_last_backup` | per folder, container or VM; the status can also be `off` |

Home Assistant builds the ids from the language it is set to when the entities are created, so they can differ from
this table.

### What leaves the app

The names of your entries and destinations, their sizes, times and states, the sentences the app shows when
something is wrong, and the last runs (time, result, amount, which entry went to which destination). No paths, no
passwords, no keys of your backups. The connection code only allows reading this status.

### Help

Problems with the integration or the app: <https://github.com/cryd-s/backup-butler/issues>. Attach the diagnostics of
the integration ("Settings", "Devices & services", "Backup Butler", the three dots, "Download diagnostics"); they do
not hold the connection code.

## Deutsch

Zeigt in Home Assistant, was die App [Backup Butler](https://github.com/cryd-s/backup-butler) auf deinem Unraid-Server
sichert, wohin es geht, wann zuletzt gesichert wurde und ob alles in Ordnung ist. Die Integration liest nur: Sie fragt
die App einmal pro Minute und zeigt die Antwort. Starten, ändern oder löschen kann sie in der App nichts.

<img src="images/card-de.png" width="420" alt="Die Karte von Backup Butler: ein Satz zum Stand, das laufende Backup, jeder Ordner und Container mit seinen Zielen, und wie voll jedes Ziel ist">

### Was du bekommst

- Eine Karte fürs Dashboard, `custom:backup-butler-card`, die alles auf einen Blick zeigt: ein Satz zum Stand, jeder
  Ordner, Container und jede VM mit ihren Zielen, wie voll jedes Ziel ist und wie viel dort noch frei ist, und ein
  Verlauf der letzten Läufe.
- Ein Gerät „Backup Butler“ für die App: den Stand in den Worten der App (alles gesichert, Achtung, Fehler, noch nicht
  alles gesichert, noch nichts gesichert), einen Problem-Sensor, einen Läuft-Sensor, das letzte und das nächste Backup
  und die Menge der gesicherten Daten.
- Ein Gerät je Ziel (zum Beispiel „Storage Box“): Stand, freier und belegter Platz und das letzte Backup. Kennt die App
  eine Zahl nicht (zum Beispiel den freien Platz einer USB-Platte), zeigt der Sensor „unbekannt“.
- Zu jedem Ordner, Container und jeder VM, die du in der App angelegt hast: Stand und letztes Backup, am Gerät der App.

Neue Einträge und Ziele erscheinen von selbst; was du in der App entfernst, verschwindet wieder.

### Einrichten

Du brauchst die App (Backup Butler ab 0.1.0 mit dem Abschnitt „Home Assistant“ in den Einstellungen) und Home
Assistant 2026.10 oder neuer.

1. **Verbindungscode erzeugen.** Öffne in der App „Einstellungen“, geh zu „Home Assistant“ und wähle
   „Verbindungscode erzeugen“. Kopiere den Code; die App zeigt ihn nur einmal.
2. **Integration installieren.**
   - Home Assistant 2026.11 oder neuer: Der Knopf „Im Marketplace öffnen“ im selben Abschnitt der App öffnet dieses
     Repository im Marketplace deines Home Assistant
     ([derselbe Link](https://my.home-assistant.io/redirect/marketplace_repository/?owner=cryd-s&repository=backup-butler-homeassistant&category=integration)).
     Installiere die Integration dort. Findet der Marketplace sie nicht, füge sie dort über ihre Adresse hinzu:
     `https://github.com/cryd-s/backup-butler-homeassistant`. Nach dem Installieren fragt Home Assistant gleich nach
     dem Verbindungscode.
   - Ältere Versionen: Füge dieses Repository in HACS als eigenes Repository hinzu (Kategorie „Integration“) und
     installiere „Backup Butler“. Oder nimm, was die App selbst im Abschnitt „Home Assistant“ anbietet: einen Befehl
     für die App „Terminal & SSH“, der die Dateien nach `/config/custom_components/` legt, oder eine ZIP-Datei, die
     du dort entpackst, sodass der Ordner `custom_components/backup_butler/` entsteht. Starte danach Home Assistant
     neu und füge die Integration unter „Einstellungen“, „Geräte & Dienste“, „Integration hinzufügen“, „Backup
     Butler“ hinzu.
3. **Verbindungscode einfügen**, wenn Home Assistant danach fragt. Erreicht Home Assistant die App unter der Adresse
   im Code nicht (es ist die Adresse, die dein Browser benutzt hat), fragt es nach einer anderen: Gib die Adresse mit der
   IP-Adresse des Servers ein, in der Form `http://<IP-Adresse>:8484`.
4. **Karte hinzufügen.** Wähle in deinem Dashboard „Karte hinzufügen“ und such nach „Backup Butler“. Fehlt sie in der
   Liste, lade die Seite von Home Assistant einmal neu.

Erzeugst du in der App einen neuen Verbindungscode, gilt der alte nicht mehr, und Home Assistant fragt nach dem neuen.
Die Adresse kannst du später über „Neu konfigurieren“ der Integration ändern. „Verbindung trennen“ in der App beendet
die Verbindung.

### Die Karte

Die Integration lädt die Karte selbst in jedes Dashboard; es muss keine Ressource hinzugefügt werden.

```yaml
type: custom:backup-butler-card
```

Alle Optionen sind freiwillig; die Karte findet ihren Sensor selbst.

| Option | Bedeutung |
|---|---|
| `entity` | der Status-Sensor, wenn du ihn nennen willst |
| `title` | eine Überschrift |
| `show` | eine Liste aus `status`, `entries`, `destinations`, `history` (ohne Angabe alle vier, der Verlauf zuletzt); setz die Karte mehrfach ein, um sie aufzuteilen |
| `entries` | `all` (Vorgabe) oder `problems` (nur Einträge, die nicht in Ordnung sind) |
| `show_off` | `true` zeigt auch Einträge, die in der App ausgeschaltet sind |
| `history` | wie viele der letzten Läufe der Verlauf zeigt, 1 bis 10 (Vorgabe 5) |

Der Verlauf listet die letzten abgeschlossenen Läufe der App, den neuesten zuerst: wann, was, wie er ausging und wie
viel neu gesichert wurde. Ein Lauf, der Einträge gesichert hat, lässt sich aufklappen und nennt sie mit ihrem Ziel.
Eine App, die ihre Läufe noch nicht meldet, lässt den Verlauf weg.

### Entitäten

Es sind dieselben wie in der englischen Tabelle oben. Home Assistant bildet ihre Namen und IDs aus der Sprache, die
beim Anlegen eingestellt ist; die IDs können also deutsche Wörter enthalten. Die Zustände sind `ok`, `warning`,
`problem`, `waiting`, `idle` (bei Einträgen auch `off`), angezeigt als Text in deiner Sprache.

### Was die App verlässt

Die Namen deiner Einträge und Ziele, ihre Größen, Zeiten und Zustände, die Sätze, die die App zeigt, wenn etwas
nicht stimmt, und die letzten Läufe (Zeit, Ergebnis, Menge, welcher Eintrag in welches Ziel ging). Keine Pfade, keine
Passwörter, keine Schlüssel deiner Backups. Der Verbindungscode erlaubt nur, diesen Stand zu lesen.

### Hilfe

Probleme mit der Integration oder der App: <https://github.com/cryd-s/backup-butler/issues>. Häng an das Issue die
Diagnose der Integration an („Einstellungen“, „Geräte & Dienste“, „Backup Butler“, die drei Punkte, „Diagnose
herunterladen“); der Verbindungscode steht nicht darin.
