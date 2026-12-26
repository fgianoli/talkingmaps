# TalkingMaps – Guida Amministratore

## 1. Installazione e Deploy

### 1.1 Requisiti

- **Docker Desktop** (Windows/Mac) o Docker Engine + Docker Compose (Linux)
- **8 GB RAM** minimo consigliato
- **2 GB disco** per i container, più spazio per upload media

### 1.2 Primo avvio

```bash
# Clona/copia il progetto
cd C:\Users\...\talkingmaps-master

# Configura l'ambiente
cp .env.example .env
# Modifica .env con un editor di testo:
# - SECRET_KEY: genera una stringa random (es. openssl rand -hex 32)
# - POSTGRES_PASSWORD: password sicura per il database
# - ADMIN_PASSWORD: password per l'utente admin iniziale
# - ALLOWED_ORIGINS: URL pubblico del servizio (es. https://maps.tuosito.it)

# Avvia
docker-compose up -d --build

# Verifica che tutto funzioni
docker-compose ps
# Tutti i container devono essere "Up"
```

### 1.3 Aggiornamento

```bash
# Scarica le nuove versioni dei file
git pull  # oppure copia manualmente i file aggiornati

# Ricostruisci e riavvia
docker-compose up -d --build

# Il database viene aggiornato automaticamente al primo avvio
```

Le migrazioni del database partono all'avvio del backend. La configurazione di nginx cambia insieme al codice, quindi va riavviato anche il container `frontend` (lo fa già `up -d --build`).

Cosa cambia per gli utenti con l'aggiornamento che introduce registrazione, quota estesa e pubblicazione programmata:

- la password minima passa a 8 caratteri (le password esistenti restano valide);
- un editor vede solo i propri layer e quelli pubblici;
- chi ha un account con password non può entrarci con Google, Microsoft o GitHub (vedi 2.6);
- i file caricati prima dell'aggiornamento non sono conteggiati nella quota.

### 1.4 Backup

```bash
# Backup database
docker-compose exec db pg_dump -U talkingmaps -d talkingmaps > backup_$(date +%Y-%m-%d).sql

# Backup media uploads
docker cp $(docker-compose ps -q backend):/var/www/uploads ./uploads_backup

# Restore database
docker-compose exec -T db psql -U talkingmaps -d talkingmaps < backup.sql
```

### 1.5 Deploy in produzione

Per un deploy in produzione, aggiungere davanti un reverse proxy con HTTPS (es. Nginx Proxy Manager, Traefik, Caddy).

```bash
# Esempio con Nginx Proxy Manager
# 1. Modificare docker-compose.yml: togliere il mapping porta 8080
# 2. Aggiungere una network esterna condivisa con NPM
# 3. In NPM: proxy su http://frontend:80

# Oppure con Caddy (auto-HTTPS):
# caddy reverse-proxy --from maps.tuosito.it --to localhost:8080
```

## 2. Gestione Utenti

### 2.1 Ruoli

| Ruolo | Permessi |
|---|---|
| **admin** | Tutto: gestione utenti, basemap, layer, storie di tutti |
| **editor** | Crea/modifica storie, carica layer e media, gestisce propri contenuti |
| **viewer** | Visualizza storie pubbliche e condivise |

### 2.2 Creare un utente

1. Login come admin
2. Menu utente → **Utenti**
3. Click **Nuovo utente**
4. Compilare: username, password, nome, ruolo

### 2.3 Disabilitare un utente

1. Menu utente → **Utenti**
2. Click l'icona **pausa** accanto all'utente
3. L'utente non potrà più accedere ma i suoi contenuti restano

### 2.4 Reset password

1. Menu utente → **Utenti**
2. Click l'icona **chiave** accanto all'utente
3. Inserire la nuova password (almeno 8 caratteri)

Disabilitare un utente o reimpostarne la password chiude subito le sue sessioni aperte.

### 2.5 Registrazione

Menu utente → **Impostazioni**. Tre voci regolano chi può crearsi un account da solo.

| Impostazione | Valori | Effetto |
|---|---|---|
| `registration_mode` | `open`, `invite`, `closed` | Registrazione aperta a tutti, solo con codice invito, o chiusa |
| `registration_invite_code` | testo libero | Codice da dare a chi può registrarsi, usato con `invite` |
| `registration_default_role` | `editor`, `viewer` | Ruolo dei nuovi account |

Il valore iniziale è `open` con ruolo `editor`. Con `closed` gli account si creano solo da **Utenti**. La modalità vale anche per il primo accesso con un provider esterno.

### 2.6 Accesso con Google, Microsoft e GitHub

Un accesso con provider esterno entra in un account esistente solo in due casi.

- L'account era stato creato con lo stesso provider.
- L'account non ha una password e il provider garantisce che l'email è verificata.

Negli altri casi l'accesso viene rifiutato e l'utente deve usare la password. La regola impedisce di prendere un account altrui registrando la sua email presso un provider. Un account nuovo viene creato solo con email verificata e registrazione aperta.

### 2.7 Quota di spazio

Media, layer GeoJSON, import CKAN e dati 3D contano tutti nella quota dell'utente. La cancellazione di un file libera lo spazio.

- Il limite predefinito è l'impostazione `default_storage_limit_mb` (500 MB se non impostata).
- Il limite del singolo utente, se presente, prevale su quello predefinito.

### 2.8 Protezioni sull'accesso

- Dopo 15 tentativi falliti in 15 minuti sullo stesso username il login risponde con errore 429 fino allo scadere della finestra.
- Nginx limita le richieste di login e di registrazione per indirizzo IP. Dietro un reverse proxy verificare che l'indirizzo del client arrivi a nginx, altrimenti tutti gli utenti condividono lo stesso limite.

## 3. Gestione Basemap

Le basemap sono le mappe di sfondo disponibili per tutte le storie.

1. Menu utente → **Basemap**
2. Per aggiungere: specificare nome, tipo (xyz/wms/wmts), URL
3. Le basemap possono essere attivate/disattivate

### Basemap predefinite
- OpenStreetMap
- Satellite (ESRI)
- Light Gray (ESRI), chiara
- Dark Gray (ESRI), scura
- Sentinel-2 cloudless 2016 (EOX), satellite

Sentinel-2 cloudless è un mosaico unico di tutta la Terra a 10 m, senza nuvole e con un anno dichiarato, mentre l'immagine ESRI unisce fonti e anni diversi ma arriva a un dettaglio maggiore. Sulle installazioni esistenti viene aggiunta da sola all'aggiornamento.

La versione predefinita è quella del 2016 perché è l'unica con licenza CC BY 4.0. Gli anni successivi, fino al 2025, hanno licenza CC BY-NC-SA 4.0 e non si possono usare a fini commerciali. Chi può usarli li aggiunge come basemap di tipo `xyz` cambiando l'anno nell'indirizzo, per esempio `https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2025_3857/default/g/{z}/{y}/{x}.jpg`, e l'anno nell'attribuzione. L'attribuzione a EOX è obbligatoria in ogni caso.

Le due basemap grigie sostituiscono CartoDB Positron e Dark Matter, i cui tasselli ora richiedono una chiave API e arrivano con la scritta "API KEY REQUIRED". Sulle installazioni esistenti la sostituzione avviene da sola all'aggiornamento, e le slide che le usavano restano con uno sfondo chiaro o scuro.

### Aggiungere WMS regionale come basemap

```
Nome: Ortofoto Veneto
Tipo: wms
URL: https://idt2-geoserver.regione.veneto.it/geoserver/wms
Config: {"layers": "ortofoto_2020", "format": "image/png", "transparent": true}
```

## 4. Configurazione WMS Proxy

Il proxy WMS gestisce le richieste verso servizi WMS esterni, risolvendo problemi CORS.

### Whitelist

La lista degli host consentiti è in `backend/routers/wms_proxy.py`. Per aggiungere un nuovo host:

```python
ALLOWED_HOSTS = [
    # ... host esistenti ...
    "geoserver.tuoente.it",  # Aggiungi qui
]
```

Riavviare il backend dopo la modifica:
```bash
docker-compose restart backend
```

Il proxy WMS restituisce solo immagini e quello WFS solo dati JSON o testo. Gli indirizzi interni alla rete del server sono rifiutati.

## 4bis. Embed, anteprime social e file caricati

- **Embed**. Nginx permette di caricare l'applicazione dentro un altro sito solo per gli indirizzi con il parametro `embed`. Ogni autore può limitare i siti autorizzati dalla propria storia.
- **Anteprime social**. L'indirizzo `/s/ID` risponde con i meta tag della storia (titolo, descrizione, copertina) e poi porta alla storia. Funziona solo per storie pubblicate come pubbliche o non in elenco.
- **File caricati**. La cartella `/uploads/` è servita senza esecuzione di script. Gli archivi 3D scartano i file HTML, SVG e JS durante l'estrazione e hanno un tetto alla dimensione estratta.
- **Pubblicazione programmata**. Il backend controlla ogni minuto le date di pubblicazione e ritiro impostate dagli autori. Non serve configurare un cron.

## 5. Import dati CKAN

TalkingMaps può importare dataset da portali open data CKAN.

### Portali pre-configurati
- dati.gov.it (portale nazionale)
- data.europa.eu
- dati.venezia.it
- dati.trentino.it

### Formati supportati
- **GeoJSON** → importato direttamente come layer
- **CSV con coordinate** → convertito in GeoJSON (specificare campi lat/lon)
- **WMS/WFS** → aggiunto come servizio remoto

## 6. Monitoraggio

### Logs
```bash
# Tutti i log
docker-compose logs -f

# Solo backend
docker-compose logs -f backend

# Solo database
docker-compose logs -f db
```

### Health check
```bash
curl http://localhost:8080/health
# {"status":"ok"}
```

### Swagger API
```
http://localhost:8080/api/docs
```

## 7. Troubleshooting

| Problema | Soluzione |
|---|---|
| Container non partono | `docker-compose down -v && docker-compose up -d --build` |
| Errore database | Controllare log: `docker-compose logs db` |
| Upload fallisce | Verificare spazio disco e permessi volume `uploads` |
| WMS non funziona | Verificare che l'host sia nella whitelist del proxy |
| Login non funziona | Verificare che Redis sia attivo: `docker-compose logs redis` |
| Porta occupata | Cambiare porta in docker-compose.yml |
| Accesso con Google rifiutato (errore 409) | L'account ha una password: l'utente deve entrare con quella (vedi 2.6) |
| Login bloccato (errore 429) | Troppi tentativi falliti: attendere 15 minuti |
| Upload rifiutato per quota | Aumentare il limite dell'utente o `default_storage_limit_mb` |
| Embed non si carica in un altro sito | Usare l'indirizzo con `?embed=ID` e controllare i siti autorizzati della storia |
