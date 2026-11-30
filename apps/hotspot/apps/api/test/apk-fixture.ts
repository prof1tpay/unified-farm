import { crc32, deflateRawSync } from "node:zlib";

/** Минимальный бинарный AndroidManifest.xml (AXML) с package/versionCode/versionName. */
export function buildManifest(pkg: string, versionCode: number, versionName: string): Buffer {
  const strings = ["package", "versionCode", "versionName", "manifest", pkg, versionName];
  const enc = strings.map((s) => {
    const b = Buffer.from(s, "utf8");
    return Buffer.concat([Buffer.from([s.length, b.length]), b, Buffer.from([0])]);
  });
  const offsets: number[] = [];
  let o = 0;
  for (const e of enc) { offsets.push(o); o += e.length; }
  let data = Buffer.concat(enc);
  if (data.length % 4) data = Buffer.concat([data, Buffer.alloc(4 - (data.length % 4))]);
  const poolHeader = Buffer.alloc(28);
  const poolSize = 28 + strings.length * 4 + data.length;
  poolHeader.writeUInt16LE(0x0001, 0); poolHeader.writeUInt16LE(28, 2); poolHeader.writeUInt32LE(poolSize, 4);
  poolHeader.writeUInt32LE(strings.length, 8); poolHeader.writeUInt32LE(0, 12); poolHeader.writeUInt32LE(0x100, 16);
  poolHeader.writeUInt32LE(28 + strings.length * 4, 20); poolHeader.writeUInt32LE(0, 24);
  const offs = Buffer.alloc(strings.length * 4);
  offsets.forEach((v, i) => offs.writeUInt32LE(v, i * 4));
  const pool = Buffer.concat([poolHeader, offs, data]);

  const resMap = Buffer.alloc(8 + 12);
  resMap.writeUInt16LE(0x0180, 0); resMap.writeUInt16LE(8, 2); resMap.writeUInt32LE(20, 4);
  resMap.writeUInt32LE(0, 8); resMap.writeUInt32LE(0x0101021b, 12); resMap.writeUInt32LE(0x0101021c, 16);

  const attr = (name: number, raw: number, type: number, value: number) => {
    const a = Buffer.alloc(20);
    a.writeUInt32LE(0xffffffff, 0); a.writeUInt32LE(name, 4); a.writeUInt32LE(raw, 8);
    a.writeUInt16LE(8, 12); a.writeUInt8(0, 14); a.writeUInt8(type, 15); a.writeUInt32LE(value, 16);
    return a;
  };
  const attrs = [attr(0, 4, 0x03, 4), attr(1, 0xffffffff, 0x10, versionCode), attr(2, 5, 0x03, 5)];
  const el = Buffer.alloc(36);
  el.writeUInt16LE(0x0102, 0); el.writeUInt16LE(16, 2); el.writeUInt32LE(36 + attrs.length * 20, 4);
  el.writeUInt32LE(1, 8); el.writeUInt32LE(0xffffffff, 12);
  el.writeUInt32LE(0xffffffff, 16); el.writeUInt32LE(3, 20);
  el.writeUInt16LE(20, 24); el.writeUInt16LE(20, 26); el.writeUInt16LE(attrs.length, 28);
  const body = Buffer.concat([pool, resMap, el, ...attrs]);
  const head = Buffer.alloc(8);
  head.writeUInt16LE(0x0003, 0); head.writeUInt16LE(8, 2); head.writeUInt32LE(8 + body.length, 4);
  return Buffer.concat([head, body]);
}

/** ZIP: entries (stored или deflate), опционально блок подписи v2 перед центральным каталогом. */
export function buildZip(entries: { name: string; data: Buffer; deflate?: boolean }[], v2Block = false): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const payload = e.deflate ? deflateRawSync(e.data) : e.data;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(e.deflate ? 8 : 0, 8);
    lh.writeUInt32LE(crc32(e.data), 14); lh.writeUInt32LE(payload.length, 18); lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    locals.push(lh, name, payload);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(e.deflate ? 8 : 0, 10);
    ch.writeUInt32LE(crc32(e.data), 16); ch.writeUInt32LE(payload.length, 20); ch.writeUInt32LE(e.data.length, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += 30 + name.length + payload.length;
  }
  const sig = v2Block ? Buffer.concat([Buffer.alloc(24, 7), Buffer.from("APK Sig Block 42", "latin1")]) : Buffer.alloc(0);
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset + sig.length, 16);
  return Buffer.concat([...locals, sig, cd, eocd]);
}

export function buildApk(opts: { pkg?: string; versionCode?: number; versionName?: string; v1?: boolean; v2?: boolean } = {}) {
  const manifest = buildManifest(opts.pkg ?? "com.example.app", opts.versionCode ?? 42, opts.versionName ?? "1.2.3");
  const entries = [{ name: "AndroidManifest.xml", data: manifest, deflate: true }, { name: "classes.dex", data: Buffer.from("dex\n035\0") }];
  if (opts.v1) entries.push({ name: "META-INF/CERT.RSA", data: Buffer.from([1, 2, 3]) });
  return buildZip(entries, opts.v2 ?? false);
}
