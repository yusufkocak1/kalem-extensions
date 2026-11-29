# Kalem Eklentileri

[Kalem](https://github.com/yusufkocak1/kalem) için imzalı eklenti kataloğu.
`main` dalına yapılan her push eklentileri paketler, `index.json` dosyasını
imzalar ve GitHub Pages'te yayınlar.

| Eklenti | Ne yapar |
|---|---|
| `graylog` | Graylog 5/6/7'de arama, asistana log araçları |
| `run-configurations` | Çalıştırma ayarları: Tomcat (artifact'leri kendisi bulur), Maven, npm (Vue/React)…; hot swap (kaydedince derleyip yeniden başlatmadan yükler) |
| `rest-client` | REST istemcisi: koleksiyon, ortam değişkenleri, kimlik doğrulama; tarayıcıdan cURL/fetch/HAR, Postman koleksiyonu içe aktarma |
| `soap-client` | SOAP istemcisi (WSDL'den örnek zarflar); cURL, zarf ve WSDL dosyası içe aktarma; test suite'leri (test case, adımlar, assertion'lar, property transfer) ve SoapUI proje XML'i içe aktarma |
| `jenkins` | Jenkins ve içinde QuickPipeline: ortam ağacı, hızlı aksiyonlar, build takibi |
| `log-viewer` | Log dosyalarını büyüdükçe izleme, seviye renkleri, arama |
| `git` | Git penceresi: Local Changes ve commit, Shelf, Stash, dal grafiğiyle Log ve commit işlemleri, dallar, Console; farklar belgelerin yerinde sekmede |
| `mock-server` | Yerel HTTP sunucusu: route'lar (`{id}`, `*`, `**`), sorgu/başlık/gövde koşulları, `{{şablonlar}}`, gecikme, eşleşmeyeni gerçek servise proxy ve cevabını mock olarak kaydetme, istek günlüğü, OpenAPI (JSON) içe aktarma; `.kalem/mocks.json` ekiple paylaşılır. Java 17+ ister |
| `database` | Veritabanı istemcisi: PostgreSQL, Oracle, SQL Server, MySQL, MariaDB, Db2, H2, SQLite ya da herhangi bir JDBC sürücüsü (Maven'dan ya da kendi Nexus'unuzdan indirilir); şema ağacı, belgelerin yerinde SQL konsolu, sıralanabilir sonuçlar, CSV/TSV/JSON/Markdown/INSERT kopyalama, transaction'lar, geçmiş, production için salt okunur bağlantı. Java 17+ ister |
| `dev-tools` | Geliştirici araçları, yalnız bu bilgisayarda: JWT çözme ve imza doğrulama (HS/RS/PS/ES/EdDSA), Base64/Base64URL, JSON ↔ XML dönüşümü ve biçimlendirme, zaman damgası (s/ms/µs/ns, ISO, saat dilimleri), UUID v4/v7 üretme ve inceleme; hepsi asistanın da aracı |
| `sonarqube` | SonarQube (Server ya da Cloud): durum çubuğunda kalite kapısı, ölçümler (bütün kod ve yeni kod), dosyalara göre sorunlar ve süzgeçler, güvenlik hotspot'ları; bir sorun kodu ve kuralın açıklamasıyla sekmede açılır. Proje `sonar-project.properties`, `pom.xml` ya da `build.gradle`'dan bulunur |

## Kalem'e eklemek

Kalem 3.38.0 ve sonrasında bu katalog Market'te hazır gelir. Elle eklemek için
Eklentiler › Eklentileri Yönet… › **Kataloglar**:

- **index.json adresi:** `https://yusufkocak1.github.io/kalem-extensions/index.json`
- **Açık anahtar:** `MCowBQYDK2VwAyEAefVQwZSxeRXlfROTZMXbOEQHRId/rGxZKMWl4flq4NI=`

## Geliştirme

Eklentiler gerçek bir Kalem'in içinde test edilir. Bu reponun yanında
`kalem` reposunun derlenmiş bir kopyası olmalı (varsayılan `../kalem`,
başka bir yer için `KALEM_DIR`):

```sh
# ../kalem içinde bir kez
pnpm install && pnpm build && pnpm --dir apps/desktop build

# burada
npm install
npx playwright test                 # hepsi
npx playwright test tests/jenkins   # biri
```

Linux'ta ekransız ortamda `xvfb-run -a npx playwright test`. Tomcat testi
yalnızca `KALEM_TEST_TOMCAT` bir Tomcat klasörünü gösterdiğinde çalışır.
Mock Server ve Database testleri PATH'te Java 17+ (`java`, `javac`, `jar`)
ister; Database testi `tests/fake-jdbc` altındaki sahte sürücüyü derleyip
yerel bir sahte Maven deposundan indirtir, internete çıkmaz.

Eklenti API'si (`window.kalem`, izinler, panel kiti) Kalem'in belgelerinde:
`kalem` reposunda `apps/desktop/extension-samples/README.md`. En küçük
örnek oradaki `hello-api`.

### Akış

1. Bir dal açın, `extensions/<ad>/` altında değişikliği yapın,
   `manifest.json` içinde `version` değerini artırın.
2. PR açın: **Test extensions** işi Kalem'in `main`'ini derleyip testleri
   çalıştırır. Yeni bir çekirdek API'si gerekiyorsa önce `kalem`'e girer;
   işi elle çalıştırıp `kalem_ref` ile o dalı seçebilirsiniz.
3. PR birleşince testler `main`'de tekrar çalışır, geçerse **Publish
   catalog** yeni sürümü imzalayıp yayınlar.

## Bir kez: imza anahtarı

Paketleme ve imzalama araçları `kalem` reposunda
(`apps/desktop/scripts/`), CI onları oradan alır.

```sh
node ../kalem/apps/desktop/scripts/extension-registry.mjs keygen keys
```

1. `keys/private.pem` dosyasının **içeriğini** bu reponun
   Settings › Secrets and variables › Actions › **New repository secret**
   bölümüne `KALEM_REGISTRY_KEY` adıyla ekleyin. Dosyayı hiçbir yere commit
   etmeyin (`.gitignore` zaten dışarıda tutar).
2. Settings › Pages › Source: **Deploy from a branch**, `gh-pages` / `(root)`.
3. Anahtar değişirse Kalem'deki gömülü açık anahtar da değişmeli
   (`apps/desktop/src/shared/extension-registry.ts` › `KALEM_REGISTRY`).

## Eklenti eklemek veya güncellemek

- Yeni eklenti: `extensions/<ad>/` klasörü (`manifest.json`, `host.js`…).
- Güncelleme: `manifest.json` içindeki `version` değerini artırın.
  Yayınlanmış bir sürüm asla değiştirilmez; aynı sürümle değişiklik
  yapılırsa yayın durur.
- Kalem kataloğu açılışta ve 6 saatte bir kontrol eder: yeni sürümler
  uygulama güncellenmeden görünür. `engines.kalem` daha yeni bir Kalem
  istiyorsa eklenti "güncelleme gerekiyor" olarak gösterilir.

## Bir sürümü durdurmak

`blocked.json`:

```json
[{ "id": "kalem.jenkins", "versions": "<1.0.1", "reason": "Token'ı loga yazıyordu" }]
```

Push'tan sonraki kontrolde kurulu olduğu her yerde kapatılır.

## Elle yayın (şirket içi sunucu)

```sh
KALEM_REGISTRY_KEY="$(cat keys/private.pem)" \
  node ../kalem/apps/desktop/scripts/extension-registry.mjs build extensions site --name "Kalem Eklentileri" --blocked blocked.json
```

`site/` klasörünü herhangi bir web sunucusuna kopyalayın.
