# Kalem Eklentileri

[Kalem](https://github.com/yusufkocak1/kalem) için imzalı eklenti kataloğu.
`main` dalına yapılan her push, testini geçen yeni eklenti sürümlerini
paketler, `index.json` dosyasını imzalar ve GitHub Pages'te yayınlar.

| Eklenti | Ne yapar |
|---|---|
| `graylog` | Graylog 5/6/7'de arama, asistana log araçları |
| `run-configurations` | Çalıştırma ayarları: Tomcat (artifact'leri kendisi bulur), Maven, npm (Vue/React)…; hot swap (kaydedince derleyip yeniden başlatmadan yükler) |
| `rest-client` | REST istemcisi: koleksiyon, ortam değişkenleri, kimlik doğrulama; istek ve yanıt metninde arama (Ctrl+F), gövdeyi tek tıkla güzelleştirme; tarayıcıdan cURL/fetch/HAR, Postman koleksiyonu içe aktarma; test suite'lerini iç içe gruplara ayırma, grup, suite, test case ve adımları sürükle bırakla (ya da Alt+↑/↓) taşıma, listede arama, suite ve test case'leri Jira kaydı ya da Confluence sayfasıyla ilişkilendirme, asistanda düğmeyle ya da @ ile referans verme |
| `soap-client` | SOAP istemcisi (WSDL'den örnek zarflar, metin ya da form olarak, yazarken şemaya göre doğrulama); istek ve yanıt metninde arama (Ctrl+F), zarfı tek tıkla güzelleştirme; Basic, Bearer, API key ve WS-Security UsernameToken (PasswordText/PasswordDigest) yetkisi, tek pencereden girilir, WSDL başına saklanır ve korumalı WSDL'leri yüklerken de kullanılır; servisler, projeler ve isteklerdeki değişiklikler saklanır, panel bırakıldığı yerden açılır; ortamlar (Dev/Test/Prod: sunucu, property ve kimlik bilgileri, production onayı); aranabilir çağrı geçmişi ve XML-duyarlı yanıt karşılaştırma; kod olarak kopyalama (cURL, PowerShell, Python, Java, Spring WS, C#, Node.js); WSDL değişiklik takibi; yanıtı Mock Server route'u olarak kaydetme; yük testi (p50–p99, hata oranı, canlı grafik); cURL, zarf ve WSDL dosyası içe aktarma; test suite'leri (test case, adımlar, yanıt ağacından tek tıkla assertion ve property transfer, SoapUI'nin `log`, `context` ve `testRunner`'ı ile Groovy adımları, script assertion'ları ve `${=…}` ifadeleri) ve SoapUI proje XML'i içe aktarma; test suite'lerini iç içe gruplara ayırma, grup, suite, test case ve adımları sürükle bırakla (ya da Alt+↑/↓) taşıma, listede arama, suite ve test case'leri Jira kaydı ya da Confluence sayfasıyla ilişkilendirme, asistanda düğmeyle ya da @ ile referans verme |
| `jenkins` | Jenkins ve içinde QuickPipeline: ortam ağacı, hızlı aksiyonlar, build takibi |
| `log-viewer` | Log dosyalarını büyüdükçe izleme, seviye renkleri, arama |
| `git` | Git penceresi: Local Changes ve commit, Shelf, Stash, dal grafiğiyle Log ve commit işlemleri, dallar, Console; farklar belgelerin yerinde sekmede |
| `mock-server` | Yerel HTTP sunucusu: route'lar (`{id}`, `*`, `**`), sorgu/başlık/gövde koşulları, `{{şablonlar}}`, gecikme, eşleşmeyeni gerçek servise proxy ve cevabını mock olarak kaydetme, istek günlüğü, OpenAPI (JSON) içe aktarma; `.kalem/mocks.json` ekiple paylaşılır. Java 17+ ister |
| `database` | Veritabanı istemcisi: PostgreSQL, Oracle, SQL Server, MySQL, MariaDB, Db2, H2, SQLite ya da herhangi bir JDBC sürücüsü (Maven'dan ya da kendi Nexus'unuzdan indirilir); şema ağacı, belgelerin yerinde SQL konsolu, sıralanabilir sonuçlar, CSV/TSV/JSON/Markdown/INSERT kopyalama, transaction'lar, geçmiş, production için salt okunur bağlantı. Java 17+ ister |
| `dev-tools` | Geliştirici araçları, yalnız bu bilgisayarda: JWT çözme ve imza doğrulama (HS/RS/PS/ES/EdDSA), Base64/Base64URL, JSON ↔ XML dönüşümü ve biçimlendirme, zaman damgası (s/ms/µs/ns, ISO, saat dilimleri), UUID v4/v7 üretme ve inceleme; hepsi asistanın da aracı |
| `sonarqube` | SonarQube (Server ya da Cloud): durum çubuğunda kalite kapısı, ölçümler (bütün kod ve yeni kod), dosyalara göre sorunlar ve süzgeçler, güvenlik hotspot'ları; bir sorun kodu ve kuralın açıklamasıyla sekmede açılır. Proje `sonar-project.properties`, `pom.xml` ya da `build.gradle`'dan bulunur |
| `redis` | Redis istemcisi (Redis, Valkey, TLS'li yönetilen Redis): anahtarları SCAN ile ön eklerine göre ağaçta gezme, desen ve tipe göre süzme; string, hash, list, set, sorted set, stream ve JSON değerlerini görme ve değiştirme, TTL, yeniden adlandırma, silme; belgelerin yanında redis-cli konsolu; production için salt okunur bağlantı. Java 17+ ister |
| `kafka` | Kafka istemcisi: cluster özeti (broker'lar, controller, eksik replikalı ve çevrimdışı partition'lar, broker ayarları); topic'ler, partition ve offset'ler, ayarlar, topic'i okuyan consumer group'lar, partition ekleme; consumer group'lar, üyeleri ve lag'i; mesajları sondan, baştan, bir offset'ten ya da bir zamandan okuma (group'a katılmadan), anahtar/değer/başlığa göre süzme, canlı takip; Schema Registry ile Avro, Protobuf ve JSON Schema mesajlarını çözerek okuma ve şemayla gönderme; anahtar ve başlıklarla mesaj gönderme; topic oluşturma, ayar değiştirme, boşaltma, silme; group offset'lerini taşıma; ACL'ler; Schema Registry (subject'ler, sürümler, uyumluluk kontrolü, kayıt); Kafka Connect (connector'lar, task'lar, durdurma, sürdürme, yeniden başlatma, ayarlar); ksqlDB (stream, tablo, sorgular ve konsol). PLAINTEXT, SSL, SASL (PLAIN, SCRAM). Kafka istemcisi Maven'dan iner, Java 17+ ister |
| `s3` | AWS S3 ve S3 uyumlu sunucular (MinIO, Ceph, Wasabi, R2) için dosya yöneticisi: bucket'ları klasör gibi gezme, metin dosyalarını sekmede açıp kaydetme, dosya/klasör yükleme (sürükle-bırak da), indirme, yeniden adlandırma, silme, metadata, 7 gün geçerli bağlantı. İmza (SigV4) eklentinin içinde, Java 17+ ister |
| `ssh` | SSH (SFTP) ile sunucu dosya yöneticisi: klasörleri gezme, metin dosyalarını sekmede açıp kaydetme, yükleme, indirme, yeniden adlandırma, silme, izinler; sunucuda komut çalıştıran sekme (cd ile gidilen klasörü hatırlar). Parola ya da özel anahtar; sunucu anahtarı ilk bağlantıda kaydedilir, değişirse bağlanmaz. JSch Maven'dan iner, Java 17+ ister |
| `elasticsearch` | Elasticsearch ve OpenSearch istemcisi, doğrudan ya da Kibana / OpenSearch Dashboards üzerinden: küme sağlığı, indeksler, alias'lar, data stream'ler; dokümanları sorgu metniyle ya da JSON ile arama, seçilen sütunlar, sayfalama; doküman düzenleme ve silme; mapping ve ayarlar; Dev Tools benzeri konsol |
| `prometheus` | Prometheus (ya da Thanos, Mimir, VictoriaMetrics) ve Grafana: PromQL sorgularını zaman aralığında grafikle ya da anlık değerleriyle görme, otomatik yenileme; alarm veren uyarılar, kurallar, çökmüş hedefler; Grafana'nın Prometheus veri kaynakları, kendi uyarıları ve dashboard'ları |
| `mq` | Mesaj kuyrukları, web API'leri üzerinden: RabbitMQ (management), ActiveMQ Classic ve Artemis (Jolokia), IBM MQ (mqweb REST). Kuyruklar ve bekleyen mesaj sayısı, mesajlara göz atma, başlıklı mesaj gönderme, tek mesaj silme, mesajları başka kuyruğa taşıma (dead-letter'ı geri oynatma), kuyruğu boşaltma |
| `terminal` | Kalem içinde sekmeli terminaller (alt panelde): kabuğunuz (bash, zsh, fish, PowerShell…) açık klasörde ya da seçtiğiniz başka bir klasörde. Renkler, sekme tamamlama, geçmiş, Ctrl+C ve panelin boyutuna uyan tam ekran programlar (vi, top, less) çalışır. Linux ve macOS'ta gerçek terminal python3 ile (yoksa sistemin `script` komutuyla) kurulur; diğer sistemlerde satır Enter'da çalışır. Asistan terminalin çıktısını okuyup hatayı açıklayabilir; terminale komut yazması önce sorulur |
| `kubernetes` | Kubernetes ve OpenShift, kendi `kubectl` (ya da `oc`) ve kubeconfig'inizle: context, namespace (OpenShift'te proje) ve türe göre kendini yenileyen tablo, sorunlu olanlar işaretli; kaynak sekmesi (özet, YAML düzenleyip uygulama, describe, event'ler, pod'ları); pod ya da bütün deployment loglarını izleme ve arama; container'da shell; port yönlendirme; restart, scale, silme, cronjob'u hemen çalıştırma. Context'ler salt okunur yapılabilir, adında prod geçenler öyle başlar. Asistan bir namespace'te neyin bozuk olduğunu bulur, logları ve kaynakları okur |
| `helm` | Helm, kendi `helm` ve kubeconfig'inizle: context ve namespace'e göre release'ler; release sekmesi (NOTES, kurulum values'ı, manifest, geçmiş): values'ı değiştirip kümede neyin değişeceğini görerek upgrade, herhangi bir revizyona rollback, iki revizyonu karşılaştırma; chart repoları (ekle, güncelle, ara) ve dry-run'dan sonra kurulum; açık klasördeki chart'lar için lint, values dosyasıyla template, bağımlılık güncelleme, kurulum. Context'ler salt okunur yapılabilir, adında prod geçenler öyle başlar |
| `nosql` | MongoDB ve Couchbase. MongoDB resmî Java sürücüsüyle (Maven'dan iner, Java 17+ ister): veritabanları ve koleksiyonlar; Extended JSON süzgeç, projeksiyon ve sıralamayla sayfalı belge arama, belge ya da tablo görünümü; ekleme, düzenleme, silme; aggregation pipeline; index oluşturma ve kaldırma. Couchbase (Server ya da Capella) REST ve sorgu servisleriyle: bucket, scope ve koleksiyonlar; anahtarla ya da SQL++ koşuluyla belgeler, yazma ve silme; SQL++ konsolu; index'ler, gerektiğinde primary index. Production için salt okunur bağlantılar; asistan yapıyı görür, belge bulur, aggregate ve okuyan SQL++ çalıştırır |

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
npm run test:changed                # yalnızca değiştirdiğiniz eklentiler
node scripts/extensions.mjs test jenkins mq   # adı verilenler
```

Bir test dosyası, adının başındaki eklentinindir: `soap-client-import.spec.ts`
`soap-client`'ın testidir. Bir dosya iki eklentiyi birden denemez. Yalnızca bir
eklentinin kullandığı sahte sunucu da (`fake-mq.ts` gibi) onunla birlikte sayılır.

Birkaç eklentide aynı olan dosyalar (`dom.js`, `common.css`; REST ve SOAP
istemcilerinin Groovy motoru, SoapUI okuyucusu, test paylaşma ekranı, metin araması ve güzelleştirme, test suite ağacı) `shared/` altındadır. Orada değiştirip `npm run share` ile eklentilere kopyalayın.

Linux'ta ekransız ortamda `xvfb-run -a npx playwright test`. Tomcat testi
yalnızca `KALEM_TEST_TOMCAT` bir Tomcat klasörünü gösterdiğinde çalışır.
Mock Server, Database, Redis, S3, SSH ve Kafka testleri PATH'te Java 17+
(`java`, `javac`, `jar`) ister; SSH ve Kafka testleri gerekenleri (Apache MINA
SSHD, JSch, Kafka istemcisi) bir kez Maven Central'dan indirir, Kafka testi
broker'ı `mvn` ile toplayıp yerelde çalıştırır (erişilemezlerse atlanır).
Database testi `tests/fake-jdbc` altındaki sahte sürücüyü derleyip yerel bir
sahte Maven deposundan indirtir, internete çıkmaz.

Testler `test`'i `tests/test.ts`'ten alır: test bitince açtığı Kalem'i, sonra
`cleanup`'a eklenen sahte sunucuları kapatır. Süre beklemek yerine ekranda
görüleni bekleyin (`expect(...)`): bir tıklama listeyi yeniliyorsa sıradaki
adımdan önce yeni listeyi bekleyin.

Eklenti API'si (`window.kalem`, izinler, panel kiti) Kalem'in belgelerinde:
`kalem` reposunda `apps/desktop/extension-samples/README.md`. En küçük
örnek oradaki `hello-api`.

### Akış

1. Bir dal açın, `extensions/<ad>/` altında değişikliği yapın,
   `manifest.json` içinde `version` değerini artırın.
2. PR açın: **Test extensions** yalnızca dokunduğunuz eklentileri dener, her
   birini kendi işinde. Ortak test dosyaları (`launch.ts`, `test.ts`…), iş
   akışları ya da `package.json` değişirse hepsi çalışır.
3. PR birleşince yayınlanmamış sürümler `main`'de yeniden denenir. **Publish
   catalog** geçenleri imzalayıp yayınlar; düşen eklenti katalogda eski
   sürümüyle kalır, ötekileri bekletmez. Bir sonraki push'ta ya da
   "Re-run failed jobs" ile yeniden denenir.

Testler Kalem'in `.github/kalem-ref` dosyasında yazan sürümüyle yapılır. Yeni
bir çekirdek API'si gerekiyorsa önce `kalem`'e girer, sonra bu dosyadaki sürüm
yükseltilir. Her gece bütün eklentiler Kalem'in `main`'iyle denenir; düşen
olursa GitHub e-posta gönderir.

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

- Yeni eklenti: `extensions/<ad>/` klasörü (`manifest.json`, `host.js`…) ve
  testi, `tests/<ad>.spec.ts`.
- Güncelleme: `manifest.json` içindeki `version` değerini artırın.
- `description` ve `descriptions.tr` en çok 300 karakter, ayar adları 80; her
  panelin 24×24 çizim yollarından bir `icon`'u olmalı (`npm run test:scripts` bakar).
  Yayınlanmış bir sürüm asla değiştirilmez; aynı sürümle değişiklik
  yapılırsa o eklentinin testi düşer.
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
