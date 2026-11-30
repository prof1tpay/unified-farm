import { open } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";

/**
 * Проверка APK при загрузке (Blueprint E: «проверка подписи и хэша»).
 * - SHA-256 файла: именно этот хэш попадает в подписанное Gate действие, агент ставит только файл с ним.
 * - Подпись: APK должен быть подписан (v1 — META-INF/*.RSA|DSA|EC, v2+ — APK Signing Block). Криптографическую
 *   проверку подписи и совпадение ключа при обновлении делает сам Android при `adb install` (Verified:
 *   INSTALL_PARSE_FAILED_NO_CERTIFICATES / INSTALL_FAILED_UPDATE_INCOMPATIBLE).
 * - Манифест: имя пакета и версия — чтобы человек видел, что именно подтверждает.
 */

export class ApkError extends Error {}

export interface ApkInfo {
  package: string;
  versionCode: number | null;
  versionName: string | null;
  signature: "v1" | "v2+" | "v1+v2+";
}

const MAX_CD = 16 * 1024 * 1024;
const MAX_MANIFEST = 4 * 1024 * 1024;

export async function inspectApkFile(file: string): Promise<ApkInfo> {
  const fh = await open(file, "r");
  try {
    const { size } = await fh.stat();
    const read = async (pos: number, len: number) => {
      if (pos < 0 || len < 0 || pos + len > size) throw new ApkError("повреждённый ZIP");
      const b = Buffer.alloc(len);
      await fh.read(b, 0, len, pos);
      return b;
    };
    const tailLen = Math.min(size, 65_557);
    const tail = await read(size - tailLen, tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new ApkError("это не ZIP/APK");
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (cdOffset === 0xffffffff || cdSize > MAX_CD) throw new ApkError("ZIP64 и огромные каталоги не поддерживаются");
    const cd = await read(cdOffset, cdSize);

    const names: string[] = [];
    let manifest: { method: number; comp: number; uncomp: number; local: number } | null = null;
    for (let p = 0; p + 46 <= cd.length;) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new ApkError("повреждённый каталог ZIP");
      const method = cd.readUInt16LE(p + 10);
      const comp = cd.readUInt32LE(p + 20);
      const uncomp = cd.readUInt32LE(p + 24);
      const nLen = cd.readUInt16LE(p + 28);
      const eLen = cd.readUInt16LE(p + 30);
      const cLen = cd.readUInt16LE(p + 32);
      const local = cd.readUInt32LE(p + 42);
      const name = cd.subarray(p + 46, p + 46 + nLen).toString("utf8");
      names.push(name);
      if (name === "AndroidManifest.xml") manifest = { method, comp, uncomp, local };
      p += 46 + nLen + eLen + cLen;
    }
    if (!manifest) throw new ApkError("в архиве нет AndroidManifest.xml — это не APK");
    if (manifest.uncomp > MAX_MANIFEST) throw new ApkError("слишком большой манифест");

    const v1 = names.some((n) => /^META-INF\/[^/]+\.(RSA|DSA|EC)$/i.test(n));
    const v2 = cdOffset >= 16 && (await read(cdOffset - 16, 16)).toString("latin1") === "APK Sig Block 42";
    if (!v1 && !v2) throw new ApkError("APK не подписан — Android его не установит");

    const lh = await read(manifest.local, 30);
    if (lh.readUInt32LE(0) !== 0x04034b50) throw new ApkError("повреждённый ZIP");
    const dataAt = manifest.local + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
    const raw = await read(dataAt, manifest.comp);
    let xml: Buffer;
    if (manifest.method === 0) xml = raw;
    else if (manifest.method === 8) xml = inflateRawSync(raw, { maxOutputLength: MAX_MANIFEST });
    else throw new ApkError(`неизвестное сжатие ${manifest.method}`);

    return { ...parseManifest(xml), signature: v1 && v2 ? "v1+v2+" : v2 ? "v2+" : "v1" };
  } finally {
    await fh.close();
  }
}

const ATTR_VERSION_CODE = 0x0101021b;
const ATTR_VERSION_NAME = 0x0101021c;
const TYPE_STRING = 0x03;
const TYPE_INT_DEC = 0x10;
const TYPE_INT_HEX = 0x11;

/** Бинарный XML Android (AXML): пул строк, карта ресурсов, первый элемент <manifest>. */
export function parseManifest(x: Buffer): Omit<ApkInfo, "signature"> {
  const fail = (m: string): never => { throw new ApkError(`манифест: ${m}`); };
  if (x.length < 8 || x.readUInt16LE(0) !== 0x0003) fail("не бинарный XML");
  const total = Math.min(x.length, x.readUInt32LE(4));
  let strings: string[] = [];
  let resIds: number[] = [];
  for (let off = x.readUInt16LE(2); off + 8 <= total;) {
    const type = x.readUInt16LE(off);
    const hsize = x.readUInt16LE(off + 2);
    const csize = x.readUInt32LE(off + 4);
    if (csize < 8 || off + csize > total) fail("повреждён");
    if (type === 0x0001) strings = readStringPool(x, off, hsize);
    else if (type === 0x0180) resIds = Array.from({ length: (csize - hsize) / 4 }, (_, i) => x.readUInt32LE(off + hsize + i * 4));
    else if (type === 0x0102) {
      const name = strings[x.readUInt32LE(off + 20)];
      if (name === "manifest") {
        const attrStart = x.readUInt16LE(off + 24);
        const attrSize = x.readUInt16LE(off + 26);
        const count = x.readUInt16LE(off + 28);
        let pkg: string | null = null;
        let versionCode: number | null = null;
        let versionName: string | null = null;
        for (let i = 0; i < count; i++) {
          const a = off + 16 + attrStart + i * attrSize;
          const nameIdx = x.readUInt32LE(a + 4);
          const attr = strings[nameIdx] ?? "";
          const res = resIds[nameIdx];
          const raw = x.readUInt32LE(a + 8);
          const dataType = x.readUInt8(a + 15);
          const data = x.readUInt32LE(a + 16);
          const str = dataType === TYPE_STRING ? strings[data] ?? null : raw !== 0xffffffff ? strings[raw] ?? null : null;
          if (attr === "package") pkg = str;
          else if (attr === "versionCode" || res === ATTR_VERSION_CODE) versionCode = dataType === TYPE_INT_DEC || dataType === TYPE_INT_HEX ? data : str ? Number(str) : null;
          else if (attr === "versionName" || res === ATTR_VERSION_NAME) versionName = str;
        }
        if (!pkg || !/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/.test(pkg) || pkg.length > 255) fail("нет корректного имени пакета");
        return { package: pkg!, versionCode, versionName: versionName?.slice(0, 64) ?? null };
      }
    }
    off += csize;
  }
  return fail("нет элемента <manifest>");
}

function readStringPool(x: Buffer, off: number, hsize: number): string[] {
  const count = x.readUInt32LE(off + 8);
  const utf8 = (x.readUInt32LE(off + 16) & 0x100) !== 0;
  const start = off + x.readUInt32LE(off + 20);
  if (count > 200_000) throw new ApkError("манифест: слишком много строк");
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    let p = start + x.readUInt32LE(off + hsize + i * 4);
    if (utf8) {
      const len = (q: number): [number, number] => (x[q]! & 0x80 ? [((x[q]! & 0x7f) << 8) | x[q + 1]!, q + 2] : [x[q]!, q + 1]);
      [, p] = len(p); // длина в UTF-16 символах — не нужна
      const [n, q] = len(p);
      out.push(x.subarray(q, q + n).toString("utf8"));
    } else {
      let n = x.readUInt16LE(p);
      p += 2;
      if (n & 0x8000) { n = ((n & 0x7fff) << 16) | x.readUInt16LE(p); p += 2; }
      out.push(x.subarray(p, p + n * 2).toString("utf16le"));
    }
  }
  return out;
}
