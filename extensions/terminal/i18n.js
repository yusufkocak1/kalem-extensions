import { counted } from "./plural.js";

const TR = {
	"Clear": "Temizle",
	"Close": "Kapat",
	"Close {0}": "{0} kapat",
	"New terminal": "Yeni terminal",
	"New terminal in…": "Şurada yeni terminal…",
	"No real terminal is available here (python3 or script): each line you type runs when you press Enter; programs that take over the screen (vi, top) do not work.": "Burada gerçek bir terminal yok (python3 ya da script): yazdığınız her satır Enter'a basınca çalışır; ekranı kaplayan programlar (vi, top) çalışmaz.",
	"No terminal is open": "Açık terminal yok",
	"Open a terminal in": "Terminali şurada aç",
	"python3 was not found: set it in the extension's settings, or choose another mode.": "python3 bulunamadı: eklentinin ayarlarında belirtin ya da başka bir kip seçin.",
	"Start again": "Yeniden başlat",
	"Terminals": "Terminaller",
	"This runs inside the shell itself and cannot be stopped: close the terminal to end it.":
		"Bu, kabuğun kendi içinde çalışıyor ve durdurulamıyor: bitirmek için terminali kapatın.",
	"The shell ended (exit {0}).": "Kabuk kapandı (çıkış kodu {0}).",
	"This terminal is not there any more.": "Bu terminal artık yok.",
	"This terminal's shell has ended.": "Bu terminalin kabuğu kapandı.",
};

export function translator(language) {
	const words = language === "tr" ? TR : {};
	return (text, ...values) =>
		(words[text] ?? counted(text, values)).replace(/\{(\d+)\}/g, (match, index) => (index < values.length ? String(values[index]) : match));
}
