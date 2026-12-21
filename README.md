# FootyCardscz

E-shop se sběratelskými kartami: katalog, košík, objednávka s QR platbou,
oznámení o objednávce na Telegram (a/nebo e-mail) a správa pro prodejce
chráněná heslem. Karty, sklad a objednávky jsou ve sdílené databázi, takže
zákazníci vidí přesně to, co přidáš ty.

## Jak to funguje

- **Zákazník** vidí jen karty skladem, přidá je do košíku, vyplní jméno, telefon a e-mail,
  souhlasí s podmínkami a odešle objednávku. Hned dostane QR kód k platbě.
- **Server** při objednávce atomicky odečte sklad (dva lidé nekoupí poslední kus),
  cenu spočítá sám (z prohlížeče ji nelze podvrhnout), uloží objednávku
  a pošle ti zprávu na Telegram / e-mail.
- **Ty (správce)** se přihlásíš odkazem „Správce“ úplně dole na stránce. Pak můžeš
  přidávat, upravovat a mazat karty, vidíš všechny objednávky (s telefonem
  zákazníka). Po kontrole banky ji můžeš označit za zaplacenou nebo nezaplacenou zrušit a vrátit karty na sklad.

## Nasazení krok za krokem

### 1. GitHub a Vercel
Nahraj obsah této složky do nového repozitáře na GitHubu (soubory musí být
přímo v kořeni repozitáře, ne ve složce). Na [vercel.com](https://vercel.com)
přihlášení přes GitHub → **Add New → Project** → vyber repozitář → **Deploy**
(nastavení nech výchozí, Vercel pozná Vite).

### 2. Databáze (zdarma)
Ve Vercelu otevři projekt → záložka **Storage** → **Create Database** →
**Upstash for Redis** → zvol bezplatný tarif → **Connect to Project**.
Vercel sám přidá potřebné proměnné (`KV_REST_API_URL`, `KV_REST_API_TOKEN`
nebo `UPSTASH_REDIS_REST_URL/TOKEN` — appka umí obě varianty).
Názvy tlačítek se mohou mírně lišit podle aktuální podoby Vercelu.

### 3. Proměnné prostředí
**Settings → Environment Variables**, přidej:

| Název | Hodnota | Povinné |
|---|---|---|
| `ADMIN_PASSWORD` | unikátní dlouhé heslo pro správu | ano |
| `ADMIN_SESSION_EPOCH` | změň při rotaci hesla nebo pro odhlášení všech správců | ne |
| `ORDER_RESERVATION_MINUTES` | 30–10 080 min; výchozí je 1 440 min (24 hodin) | ne |
| `SHOP_PUBLIC_ORIGIN` | pevná veřejná HTTPS adresa obchodu pro náhledy sdílených karet | doporučeno |
| `PAYMENT_ACCOUNT` | číslo účtu, např. `19-2000145399/0800` nebo `123456789/0100` | pro QR platbu |
| `TELEGRAM_BOT_TOKEN` | token bota z @BotFather | pro Telegram |
| `TELEGRAM_CHAT_ID` | tvoje číslo z @userinfobot | pro Telegram |
| `SMTP_USER` | celý Gmail účet pro odesílání (např. ověřená adresa účtu) | pro e-mail (volitelné) |
| `SMTP_PASS` | heslo aplikace Google; nevkládej běžné heslo k účtu | pro e-mail (volitelné) |
| `SHOP_EMAIL` | cílová adresa oznámení prodejci; může být jiná než SMTP účet | pro e-mail (volitelné) |
| `VITE_PACKETA_API_KEY` | veřejný klíč widgetu Zásilkovny z klientské sekce Packeta | pro výběr výdejního místa |

Bez `PAYMENT_ACCOUNT` se QR nezobrazí (zákazníkovi se napíše, že platbu domluvíš).
IBAN se dopočítá sám.

`VITE_PACKETA_API_KEY` je veřejný klíč určený pro widget; nevkládej API heslo. Nastav ho ve Vercelu pro produkční prostředí a aplikaci znovu nasaď. Objednávky zatím obsahují vybrané výdejní místo, zásilky vytváříš ručně v klientské sekci Packeta a cenu dopravy potvrzuješ před uzavřením smlouvy.

### 4. Redeploy
**Deployments → ⋯ → Redeploy**, aby se proměnné načetly.

### 5. První spuštění
1. Otevři adresu appky, dole klikni na **Správce**, zadej `ADMIN_PASSWORD`.
2. V záložce **Přidat kartu** přidej první karty (fotky se při nahrání zmenší samy).
3. Odhlas se a zkus udělat zkušební objednávku jako zákazník. Zkontroluj nastavená oznámení a pak ji v záložce **Objednávky** zruš, aby se karty vrátily na sklad.

### E-mailová oznámení

E-mailová oznámení prodejci i potvrzení objednávek kupujícímu se odesílají přes Gmail SMTP (`smtp.gmail.com`, výchozí port `465`). Ve Vercelu → **Settings → Environment Variables** nastav:

- `SMTP_USER`: úplná adresa Gmail účtu, který bude poštu odesílat.
- `SMTP_PASS`: heslo aplikace Google; běžné heslo k účtu nepoužívej ani nikam neposílej.
- `SHOP_EMAIL`: adresa, na kterou se doručují oznámení prodejci; může být jiná než odesílací Gmail účet.

Po změně proměnných proveď **Redeploy**. Aplikace jako odesílatele použije `SMTP_USER`; nastavení `SMTP_HOST` a `EMAIL_FROM` se nepoužívá. E-mail zákazníka se odešle na adresu uvedenou v objednávce.

### Telegram
1. V Telegramu napiš **@BotFather** → `/mybots` → tvůj bot → **API Token**.
2. Napiš **@userinfobot** — odpoví ti tvým číslem **Id** (to je `TELEGRAM_CHAT_ID`).
3. Otevři svého bota a klikni **Start** (jinak ti nemůže psát).

Token nikdy nevkládej do kódu ani na GitHub, patří jen do proměnných ve Vercelu.
Pokud ho někdo uvidí, v @BotFather ho zneplatníš (**Revoke current token**)
a ve Vercelu nahradíš novým.

### Když oznámení nechodí
1. Vytvoř zkušební objednávku a potom se přihlas jako správce → **Objednávky**.
2. U objednávky zkontroluj stav e-mailu a Telegramu. Objednávka se uloží i při selhání oznámení; můžeš ji proto vyřídit ručně a zkušební objednávku zrušit, aby se karty vrátily na sklad.
3. Ověř názvy a hodnoty proměnných ve Vercelu. Po každé změně udělej **Redeploy**.

## Obrázky karet

- U každé karty lze nahrát **přední i zadní stranu**. Zákazník si kartu v obchodě otočí tlačítkem
  „Otočit“ a kliknutím ji zvětší (líc i rub vedle sebe).
- Fotka se zobrazí **celá, bez ořezu**, v poměru skutečné karty 5:7. Velké fotky z telefonu
  se při nahrání samy zmenší (delší strana 800 px) a zkomprimují, takže stačí vyfotit a nahrát.
- U existující karty jde zadní stranu přidat, vyměnit nebo odebrat v **Upravit**.

## Dobré vědět

- Heslo se použije pouze při přihlášení. Relace trvá hodinu a odhlášení ji ruší na serveru. Po 10 požadavcích na přihlášení z jedné IP za 15 minut se další odmítnou. Jde o jedno sdílené heslo, nikoli náhradu MFA.
- Nové objednávky jsou rezervované do uvedeného termínu. Propadlé rezervace se uvolní při dalším načtení katalogu, seznamu objednávek nebo objednání (max. 100 na požadavek). Není potřeba plánovač. Staré objednávky bez stavu se automaticky nemění.
- Platbu kontroluje správce v bance ručně, nejde o bankovní integraci. Platbu došlou po expiraci musí vyřešit zvlášť, protože zboží mohlo být znovu nabídnuto.
- Jedna IP může odeslat max. 5 objednávek za hodinu (ochrana proti zahlcení skladu).
- V prohlížeči se trvale ukládá jen košík. Aktuální účtenky jsou v paměti stránky; potvrzení e-mailem závisí na nastavení služby.
- Identifikační a kontaktní údaje prodávajícího jsou v konstantě `SELLER` v `src/App.jsx`.
- Karty z dřívější verze appky (ukládané jen v prohlížeči) se nepřenášejí,
  obchod začíná prázdný.


## Ověření před vydáním

Použij Node.js 24 a izolované testovací prostředí, nikdy produkční Redis. Lokálně:
`npm ci`, `npm run build`, `npm audit`, `npm test`. Testy vyžadují
`redis-server` a `redis-cli` v PATH nebo proměnné `REDIS_SERVER` / `REDIS_CLI`.
Použijí vlastní Redis na loopbacku bez persistence, žádné ostré SMTP.

Samostatná větev `fix/security-hardening` má vypnuté automatické Vercel nasazení.
Před vydáním ověř na testovacím Vercelu s vlastní Upstash DB a testovacím e-mailem
přihlášení i odhlášení, náhled karty, objednávku, stav platby a storno. Po přechodu
je nutné nové přihlášení správce; starý otevřený košík je nutné obnovit.
