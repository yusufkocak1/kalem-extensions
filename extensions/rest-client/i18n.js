import { SHARE_TR } from "./case-share-i18n.js";
import { TRANSFER_TR } from "./transfer-cards-i18n.js";
import { FIND_TR } from "./find-i18n.js";
import { SUITE_TREE_TR } from "./suite-tree-i18n.js";
import { TESTS_TR } from "./tests-i18n.js";

const TR = {
	"More": "Diğer",
	"Show": "Göster",
	"Hide": "Gizle",
	"Delete?": "Silinsin mi?",
	Collection: "Koleksiyon",
	History: "Geçmiş",
	"New request": "Yeni istek",
	Filter: "Filtrele",
	"This request's body was too large to be kept in the history.": "Bu isteğin gövdesi geçmişte tutulamayacak kadar büyüktü.",
	"No saved requests yet": "Henüz kayıtlı istek yok",
	"Save a request to keep it here.": "Burada tutmak için bir isteği kaydedin.",
	"Nothing sent yet": "Henüz bir şey gönderilmedi",
	Clear: "Temizle",
	Environment: "Ortam",
	"No environment": "Ortam yok",
	Environments: "Ortamlar",
	"Untitled request": "Adsız istek",
	Save: "Kaydet",
	Saved: "Kaydedildi",
	"Copy as cURL": "cURL olarak kopyala",
	Copied: "Kopyalandı",
	Send: "Gönder",
	"Enter a URL, e.g. {{baseUrl}}/users": "Bir adres girin, örn. {{baseUrl}}/users",
	Params: "Parametreler",
	Headers: "Başlıklar",
	Body: "Gövde",
	Auth: "Yetki",
	Key: "Anahtar",
	Value: "Değer",
	"Add row": "Satır ekle",
	Remove: "Kaldır",
	none: "Yok",
	"No body": "Bu istek gövde göndermiyor.",
	"No auth": "Bu istek yetki bilgisi göndermiyor.",
	Token: "Token",
	Username: "Kullanıcı adı",
	Password: "Parola",
	"Add to": "Nereye",
	Header: "Başlık",
	Query: "Sorgu",
	Response: "Yanıt",
	"Send a request": "Bir istek gönderin",
	"Its response shows here: status, time, size, headers and the body, pretty.":
		"Yanıtı burada görünür: durum, süre, boyut, başlıklar ve düzenlenmiş gövde.",
	Sending: "Gönderiliyor…",
	Pretty: "Düzenli",
	Raw: "Ham",
	Copy: "Kopyala",
	"Request failed": "İstek başarısız",
	"Add environment": "Ortam ekle",
	Variables: "Değişkenler",
	Done: "Tamam",
	"New environment": "Yeni ortam",
	Name: "Ad",
	"Use {{name}} in addresses, headers and bodies.":
		"Adreslerde, başlıklarda ve gövdelerde {{ad}} olarak kullanın.",
	Delete: "Sil",
	Import: "İçe aktar",
	Imported: "İçe aktarıldı",
	"Text to import": "İçe aktarılacak metin",
	"Choose a file": "Bir dosya seçin",
	"Choose file…": "Dosya seç…",
	Open: "Aç",
	Cancel: "Vazgeç",
	"Add to collection": "Koleksiyona ekle",
	"Add {n} to the collection": "{n} isteği koleksiyona ekle",
	"1 request": "1 istek",
	"{n} requests": "{n} istek",
	"{n} variables, as an environment": "{n} değişken, bir ortam olarak",
	"1 header": "1 başlık",
	"{n} headers": "{n} başlık",
	"This is not a request Kalem can read.": "Bu, Kalem'in okuyabildiği bir istek değil.",
	"In the browser's DevTools, Network tab: right-click a request › Copy › Copy as cURL (or fetch, or all as HAR), then paste it here.":
		"Tarayıcının geliştirici araçlarında, Ağ (Network) sekmesinde bir isteğe sağ tıklayın › Copy › Copy as cURL (ya da fetch, ya da tümünü HAR olarak) ve buraya yapıştırın.",
	"cURL (bash or cmd), fetch, PowerShell, a raw HTTP request, HAR or a Postman collection.":
		"cURL (bash ya da cmd), fetch, PowerShell, ham HTTP isteği, HAR ya da Postman koleksiyonu.",
	"Keep the browser's own headers (sec-*, user-agent…)":
		"Tarayıcının kendi başlıklarını da al (sec-*, user-agent…)",
};

export function translator(language) {
	const words = language === "tr" ? { ...SHARE_TR, ...TRANSFER_TR, ...FIND_TR, ...SUITE_TREE_TR, ...TESTS_TR, ...TR } : {};
	return (text) => words[text] ?? text;
}
