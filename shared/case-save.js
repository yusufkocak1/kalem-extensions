/** Writes a file into a folder the user picks, beside one of the same name; gives its path, or null when none was picked. */
export async function saveCaseFile(kalem, t, { name, text }) {
	const folder = await kalem.ui.pickPath({ title: t("The folder to save the test case in"), folder: true });
	if (folder === null) return null;
	const base = String(name).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-").replace(/^[. ]+|[. ]+$/g, "").slice(0, 80) || "test-case";
	const path = (n) => `${folder.replace(/[\\/]$/, "")}${kalem.platform === "win32" ? "\\" : "/"}${base}${n === 1 ? "" : ` ${n}`}.kalem-test.json`;
	let n = 1;
	while (await kalem.fs.exists(path(n))) n += 1;
	await kalem.fs.writeText(path(n), String(text));
	return path(n);
}
