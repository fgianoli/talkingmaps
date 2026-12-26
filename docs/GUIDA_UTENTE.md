# TalkingMaps – Guida Utente

## 1. Primi passi

### 1.1 Accesso

1. Aprire il browser all'indirizzo del servizio (es. `http://localhost:8080`)
2. Inserire **username** e **password**
3. Click **Accedi**

Per esplorare le storie pubbliche senza login: click su **"Esplora le storie pubbliche"**.

Se l'amministratore ha lasciato aperta la registrazione puoi creare un account da solo. La password deve avere almeno 8 caratteri. Se la registrazione è su invito ti serve il codice che ti ha dato l'amministratore.

Dopo 15 tentativi di accesso falliti in 15 minuti l'account resta bloccato fino allo scadere dei 15 minuti. Quando cambi la password, le sessioni aperte su altri dispositivi vengono chiuse.

### 1.2 Dashboard

Dopo il login vedrai la **Dashboard** con:
- **Statistiche**: numero totale storie, pubblicate, bozze
- **Griglia storie**: tutte le tue storie con anteprima
- **Filtri**: cerca per titolo o filtra per stato (bozza/pubblicata/archiviata)

## 2. Creare una storia

### 2.1 Nuova storia

1. Click **+ Nuova storia** nella barra superiore
2. Inserisci il titolo
3. Si apre l'**Editor** con la prima slide (copertina)

### 2.2 L'Editor

L'editor è diviso in 3 pannelli:

```
┌──────────────┬──────────────────┬──────────────┐
│  SLIDE       │     MAPPA        │  PROPRIETÀ   │
│  (sinistra)  │    (centro)      │  (destra)    │
└──────────────┴──────────────────┴──────────────┘
```

- **Sinistra**: lista slide, drag & drop per riordinare
- **Centro**: anteprima mappa interattiva
- **Destra**: proprietà della slide selezionata

### 2.3 Aggiungere slide

1. Click **+** nel pannello slide
2. La nuova slide viene aggiunta in fondo
3. Trascina per riordinare

### 2.4 Layout slide

Ogni slide può avere un layout diverso:

| Layout | Descrizione |
|---|---|
| **Copertina** | Testo centrato, ideale per il titolo |
| **Lato SX** | Testo a sinistra, mappa a destra |
| **Lato DX** | Testo a destra, mappa a sinistra |
| **Centro** | Testo sovrapposto al centro della mappa |
| **Solo Mappa** | Solo mappa, senza testo |
| **Solo Media** | Immagine/video a schermo pieno con testo in basso |

### 2.5 Scrivere il testo narrativo

L'editor di testo supporta:
- **Grassetto**, *corsivo*
- Liste puntate e numerate
- Link (click icona catena)
- Immagini inline (click icona immagine)
- Embed iframe (click icona codice) – YouTube, Google Sheets, dashboard esterne

### 2.6 Configurare la vista mappa

Per ogni slide puoi impostare una vista mappa diversa:

1. Naviga la mappa nell'editor fino alla vista desiderata
2. Click **📷 Cattura vista corrente** (o bottone fotocamera)
3. La posizione (centro, zoom, rotazione, inclinazione) viene salvata
4. Scegli il tipo di **animazione**: Volo (flyTo), Scorrevole (easeTo), Istantanea (jumpTo)

Con **Inquadra per estensione** la slide non ricorda un centro e uno zoom ma l'area visibile in quel momento. Il viewer la adatta allo schermo del lettore e la tiene fuori dal riquadro del testo, così la stessa area si vede sia su un monitor largo sia su un telefono. Attiva l'opzione e poi cattura la vista.

#### Confronto a tendina

In **Confronto mappe** attiva il confronto e scegli che cosa mostrare sul lato destro.

- **Solo la mappa di confronto**: il confronto è tra due mappe di base, come una satellitare e una stradale.
- **Layer sul lato destro**: spunta uno o più layer immagine della storia (PMTiles, XYZ, WMTS, WMS, COG). Il lato sinistro mostra i layer attivi nella slide, il destro quelli spuntati. È il modo per confrontare due date o due prodotti sulla stessa area.

Puoi dare un'etichetta a ciascun lato, per esempio le due date. La maniglia si trascina con il mouse o con il dito e si sposta anche con le frecce della tastiera.

#### Legenda della slide

Il viewer ricava la legenda dai layer vettoriali visibili. Un layer immagine non ha simboli da leggere, quindi per quelle slide la legenda si scrive a mano, nella sezione **Legenda della slide**.

- **Automatica, dai layer** è il comportamento predefinito.
- **Personalizzata** apre i campi. Le classi vanno una per riga, colore e testo, come `#1f4e63 Acqua permanente`. Con `-` davanti la classe è disegnata come linea, con `o` come punto. Per i dati continui indica i colori della scala in ordine e le tacche nella forma `testo@posizione`, con la posizione da 0 a 100, per esempio `27 °C@0, 29 °C@50, 31 °C@100`.
- **Nessuna** toglie la legenda da quella slide.

### 2.7 Aggiungere marker

1. Click l'icona **📍** nella toolbar mappa
2. Click sulla mappa dove vuoi il marker
3. Inserisci il titolo
4. Il marker verrà mostrato solo nella slide corrente

### 2.8 Gestire i layer

1. Click l'icona **layer** nella toolbar mappa
2. Si apre il pannello layer dove puoi:
   - **Caricare un GeoJSON** dal tuo computer
   - **Aggiungere un WMS** da un servizio esterno
   - **Aggiungere PMTiles**, un archivio che contiene un'intera piramide di tile in un solo file. Basta l'indirizzo del file su un hosting statico che risponda alle richieste Range, senza tile server. Per un archivio di tile vettoriali indica anche il nome del layer al suo interno
   - Aggiungere/rimuovere layer dalla storia
3. Per ogni slide puoi controllare la **visibilità** dei layer nel pannello proprietà

Nel catalogo vedi i tuoi layer e quelli segnati come pubblici. Per far usare un tuo layer ad altri utenti segnalo come pubblico.

## 3. Grafici e Dashboard

### 3.1 Aggiungere un grafico a una slide

Nel pannello proprietà, sezione **Dati & Grafici**, inserisci la configurazione JSON:

```json
{
    "type": "bar",
    "labels": ["Gen", "Feb", "Mar", "Apr", "Mag"],
    "data": [120, 190, 300, 250, 420],
    "options": {
        "label": "Visitatori mensili"
    }
}
```

**Tipi disponibili:**
- `bar` – Grafico a barre (orizzontale con `options.horizontal: true`)
- `line` – Grafico a linee (con riempimento)
- `pie` – Grafico a torta
- `doughnut` – Ciambella
- `scatter` – Dispersione
- `radar` – Radar

### 3.2 Dashboard KPI

Puoi aggiungere widget KPI nelle slide. Nella configurazione dello style_overrides:

```json
{
    "dashboard": [
        {"label": "Popolazione", "value": "59.5M", "icon": "people", "color": "#1a73e8"},
        {"label": "Superficie", "value": "301,340 km²", "icon": "geo-alt", "color": "#34a853"},
        {"label": "Comuni", "value": "7,904", "icon": "building", "color": "#fbbc04"}
    ]
}
```

## 4. Importare dati

### 4.1 Upload GeoJSON

1. Editor → icona layer → **Carica GeoJSON**
2. Seleziona il file `.geojson` dal tuo computer
3. Il layer viene creato automaticamente con stile predefinito

### 4.2 Aggiungere servizi WMS

1. Editor → icona layer → **Aggiungi WMS**
2. Inserisci l'URL del servizio (es. `https://geoserver.regione.veneto.it/geoserver/wms`)
3. Inserisci il nome del layer WMS

### 4.3 Import da CKAN (Open Data)

Tramite API puoi cercare e importare dataset da portali open data:

```
GET /api/ckan/search?portal_url=https://dati.gov.it&q=comuni
```

## 5. Vista 3D

### 5.1 Attivare la vista 3D

Nel viewer della storia, click il bottone **3D** nella toolbar. La mappa 2D viene sostituita dal globe CesiumJS con:
- Terreno 3D realistico
- Navigazione orbitale
- Marker 3D

### 5.2 Nuvole di punti

Se configurate dall'amministratore, le slide possono includere visualizzazioni di nuvole di punti LiDAR (via Potree).

### 5.3 3D Tiles

Il sistema supporta l'aggiunta di dataset 3D Tiles (edifici, mesh, modelli) nelle impostazioni della storia.

## 6. Pubblicare e Condividere

### 6.1 Anteprima

Nell'editor, click **👁 Anteprima** per vedere la storia come la vedranno i lettori.

### 6.2 Pubblicare

1. Dashboard → click **⋯** sulla card della storia
2. Click **Pubblica**
3. La storia diventa visibile a tutti (se pubblica) o tramite link (se non listata)

### 6.3 Condividere

1. Dashboard → click **⋯** → **Condividi**
2. Il link di condivisione viene copiato negli appunti, oppure mostrato in una finestra se il browser non consente la copia
3. Il link funziona anche per chi non ha un account

### 6.4 Incorporare (Embed)

Per incorporare una storia in un altro sito:

1. Editor → **Condividi** → **Configuratore embed**
2. Scegli larghezza, altezza, slide iniziale, tema, autoplay e se nascondere barra strumenti o navigazione
3. Click **Copia codice** e incolla il codice nella pagina del tuo sito

Il codice generato ha questa forma:

```html
<iframe src="https://tuo-server/?embed=ID_STORIA&slide=2&nav=false"
        width="100%" height="600" frameborder="0"
        allow="fullscreen"></iframe>
```

L'indirizzo deve usare il parametro `embed`. Gli altri indirizzi dell'applicazione non si lasciano caricare dentro un altro sito.

| Parametro | Effetto |
|---|---|
| `slide` | Slide da cui partire (la prima è 0) |
| `lang` | Lingua della storia, se esistono traduzioni (es. `en`) |
| `autoplay=true` | Avanza da sola |
| `nav=false` | Nasconde la navigazione |
| `toolbar=false` | Nasconde la barra strumenti |
| `theme` | Tema grafico |

La storia deve essere pubblicata come pubblica o non in elenco. Per limitare i siti che possono incorporarla vedi 6.6.

### 6.5 Link per i social

Editor → **Pubblicazione e accesso** → **Link per i social**. L'indirizzo ha la forma `https://tuo-server/s/ID_STORIA`. Incollato su social e chat mostra titolo, descrizione e copertina della storia, poi porta chi clicca alla storia.

L'anteprima funziona solo per le storie pubblicate come pubbliche o non in elenco.

### 6.6 Password, programmazione e siti autorizzati

Il pulsante **Pubblicazione e accesso** dell'editor raccoglie tre impostazioni.

- **Password**. Chi apre la storia deve inserirla (minimo 4 caratteri). Tu e i collaboratori no. **Rimuovi** la toglie.
- **Pubblicazione programmata**. Con **Pubblica il** la storia viene pubblicata da sola alla data indicata, con **Ritira il** torna bozza. Il controllo avviene ogni minuto. Lascia vuoto per non programmare nulla.
- **Siti autorizzati a incorporare la storia**. Uno per riga, ad esempio `example.org` oppure `*.example.org`. Lascia vuoto per consentire qualsiasi sito.

### 6.7 Traduzioni

1. Editor → **Traduzioni** → **+ Aggiungi lingua**
2. Traduci titolo e descrizione della storia e i testi di ogni slide
3. I campi lasciati vuoti mostrano il testo originale
4. **Traduci i campi vuoti con l'AI** li compila con l'assistente AI, se hai configurato una chiave. Controlla i testi prima di salvare

Quando una storia ha più lingue, nel viewer compare un selettore. Il parametro `lang` nell'indirizzo apre direttamente una lingua (es. `?story=12&lang=en`).

### 6.8 Pacchetto statico

Editor → **Condividi** → **Pacchetto statico** → **Scarica pacchetto**. Ottieni uno zip con HTML, JS, dati e file caricati della storia, da pubblicare su qualunque spazio web senza server TalkingMaps. Basta scompattarlo in una cartella del sito. Il file `README.txt` dentro lo zip spiega i passi.

Con l'opzione **Includi le librerie nel pacchetto** lo zip contiene anche le librerie, e non dipende più dai CDN. Restano comunque online i tasselli della mappa di base, il globo 3D di Cesium e il foglio di stile di TimelineJS, quindi il pacchetto non funziona senza connessione.

Il pacchetto è una copia ferma al momento dell'esportazione. I contributi dei lettori restano quelli approvati fino a quel momento e non se ne possono aggiungere. La password della storia non protegge il pacchetto, perché i dati sono dentro lo zip.

## 7. Navigazione delle storie

### Controlli disponibili nel viewer

| Controllo | Azione |
|---|---|
| **Scroll** | Avanza/indietro tra le slide |
| **Freccia giù/su** | Slide successiva/precedente |
| **Freccia dx/sx** | Slide successiva/precedente |
| **Spazio** | Slide successiva |
| **Esc** | Chiudi il viewer |
| **F** | Schermo intero |
| **Bottoni ▲▼** | Navigazione in basso a destra |
| **Icona mappa** | Cambia basemap, scegliendola da un menu con l'anteprima di ognuna |
| **Icona 3D** | Attiva/disattiva vista 3D |
| **Icona lente** | Cerca un luogo e porta lì la mappa |
| **Icona stampante** | Apre la slide corrente, mappa e testo, pronta per la stampa |
| **Icona condividi** | Copia il link della storia |
| **Bottone indice** | Elenco dei capitoli, in basso a destra sopra i bottoni ▲▼ (storie con capitoli) |

La barra in alto si nasconde dopo qualche secondo. Torna muovendo il puntatore, toccando lo schermo o premendo un tasto, e resta visibile finché il puntatore è sopra.

Se il browser non consente la copia negli appunti, il link compare in una finestra da cui copiarlo a mano. Succede per esempio su un sito servito in `http://` con un browser che blocca la copia.

Tra le basemap c'è anche **Sentinel-2 cloudless 2016 (EOX)**, un mosaico satellitare senza nuvole a 10 m, in aggiunta a **Satellite (ESRI)**.

## 8. Libreria Media

### 8.1 Caricare file

1. Menu utente → **Libreria Media**
2. Trascina file nella zona di upload, oppure click per selezionare
3. Formati supportati: JPEG, PNG, GIF, WebP, SVG, MP4, WebM, MP3, OGG, WAV, PDF

### 8.2 Usare i media nelle storie

- Come **sfondo slide**: nel pannello proprietà, sezione Sfondo
- Come **immagine nel testo**: nell'editor narrativo, click icona immagine
- Come **copertina storia**: nelle impostazioni della storia

### 8.3 Limiti

- Dimensione massima file: 50 MB (configurabile dall'amministratore)
- Le immagini vengono ridimensionate automaticamente per le thumbnail (400px)
- Il contenuto del file deve corrispondere al tipo dichiarato. Un file rinominato con un'altra estensione viene rifiutato
- Media, layer GeoJSON e dati 3D contano tutti nella tua quota di spazio. Cancellando un file lo spazio torna disponibile. Se la quota è esaurita chiedi all'amministratore di aumentarla
