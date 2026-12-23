import { counted } from "./plural.js";

const TR = {
	"Connect to Graylog": "Graylog'a bağlanın",
	"Open settings": "Ayarları aç",
	"Search Graylog": "Graylog'da ara",
	"Write a query, or start from one of these:": "Bir sorgu yazın ya da şunlardan biriyle başlayın:",
	Search: "Ara",
	"All streams": "Tüm akışlar",
	"Last 5 minutes": "Son 5 dakika",
	"Last 15 minutes": "Son 15 dakika",
	"Last hour": "Son 1 saat",
	"Last 4 hours": "Son 4 saat",
	"Last day": "Son 1 gün",
	"Last 7 days": "Son 7 gün",
	Searching: "Aranıyor…",
	"No messages matched": "Eşleşen mesaj yok",
	"Widen the time, or loosen the query.": "Zaman aralığını genişletin ya da sorguyu gevşetin.",
	"{0} of {1} messages": "{1} mesajdan {0} tanesi",
	"{0} ms": "{0} ms",
	Copy: "Kopyala",
	Copied: "Kopyalandı",
	"Could not copy": "Kopyalanamadı",
	Connected: "Bağlı",
	"Not connected": "Bağlı değil",
	Fields: "Alanlar",
	"Save this search": "Bu aramayı kaydet",
	Saved: "Kayıtlı",
	"Saved searches": "Kayıtlı aramalar",
	Remove: "Kaldır",
	Name: "Ad",
	"With these fields": "Bu alanlarla birlikte",
	Cancel: "Vazgeç",
	Save: "Kaydet",
	Show: "Göster",
	"Filter fields": "Alanları süz",
	"No field matches.": "Eşleşen alan yok.",
	"{0} of {1} fields shown": "{1} alandan {0} tanesi gösteriliyor",
	"Every field Graylog has in this stream. Pick the columns to show.":
		"Graylog'un bu akışta bildiği tüm alanlar. Gösterilecek sütunları seçin.",
	"Back to the defaults": "Varsayılana dön",
	Trend: "Trend",
	"Split by": "Böl",
	"No split": "Bölme",
	other: "diğer",
	"{0} messages": "{0} mesaj",
	"peak {0} at {1}": "en yüksek {0} ({1})",
	"bars of {0}": "{0} aralıklarla",
	approximate: "yaklaşık",
	"Back to {0}": "{0} aralığına dön",
	"Add to query": "Sorguya ekle",
	"Exclude from results": "Sonuçlardan çıkar",
	"Only messages with this field": "Yalnız bu alanı olan mesajlar",
	"Show top values": "En sık değerleri göster",
	"Top values of {0}": "{0} için en sık değerler",
	"Remove column": "Sütunu kaldır",
	"Add as column": "Sütun olarak ekle",
	"Split the trend by this field": "Trendi bu alana göre böl",
	"Copy value": "Değeri kopyala",
	Close: "Kapat",
	"Set the Graylog address in Settings › Extensions › Graylog.":
		"Graylog adresini Ayarlar › Eklentiler › Graylog'dan girin.",
	"Save a Graylog access token in Settings › Extensions › Graylog.":
		"Ayarlar › Eklentiler › Graylog'dan bir erişim token'ı kaydedin.",
	"Graylog did not accept the token (401).": "Graylog token'ı kabul etmedi (401).",
	"The token's user may not do this in Graylog (403).":
		"Token'ın kullanıcısının Graylog'da buna yetkisi yok (403).",
};

export function translator(language) {
	const words = language === "tr" ? TR : {};
	return (text, ...values) =>
		(words[text] ?? counted(text, values)).replace(/\{(\d+)\}/g, (match, index) =>
			index < values.length ? String(values[index]) : match,
		);
}
