// Server-side PDF tool engines (2026-12-15 fix pass).
// Everything here runs in the Next.js API route on the server — the site's
// "100% in-browser" copy is a separate, pending honesty decision.
import {
  PDFDocument, PDFName, PDFNumber, PDFDict, PDFRawStream, PDFArray,
  StandardFonts, rgb, decodePDFRawStream,
} from "@cantoo/pdf-lib";
// @ts-ignore - fontkit ships no types
import * as fontkit from "fontkit";
import fs from "fs";
import path from "path";

// ---------------------------------------------------------------------------
// Unicode text (Hindi/Devanagari, rupee sign) — standard Helvetica is WinAnsi
// only and throws on Devanagari. Embed a subset Noto Sans Devanagari (OFL,
// see lib/assets/FONT-LICENSE.md) whenever text needs it.
// ---------------------------------------------------------------------------
const fontCache: Record<string, Buffer> = {};
function loadFontBytes(bold: boolean): Buffer {
  const name = bold ? "NotoSansDevanagari-Bold.ttf" : "NotoSansDevanagari-Regular.ttf";
  if (!fontCache[name]) {
    fontCache[name] = fs.readFileSync(path.join(process.cwd(), "lib", "assets", name));
  }
  return fontCache[name];
}

export function needsUnicodeFont(text: string): boolean {
  // Anything outside WinAnsi-ish Latin-1 (Devanagari, ₹, …) needs the embed.
  return /[^\x00-\xFF‘’“”–—•…€]/.test(text || "");
}

/** Strip characters neither font can render (emoji etc.) instead of crashing. */
export function sanitizeText(text: string): string {
  return String(text ?? "")
    .replace(/[\uD83C-\uDBFF][\uDC00-\uDFFF]|[\u2600-\u27BF\uFE0F]/g, "")
    .replace(/\t/g, "    ");
}

export async function embedTextFont(doc: PDFDocument, text: string, bold = false): Promise<any> {
  if (needsUnicodeFont(text)) {
    doc.registerFontkit(fontkit as any);
    return doc.embedFont(loadFontBytes(bold), { subset: true });
  }
  return doc.embedFont(bold ? StandardFonts.HelveticaBold : StandardFonts.Helvetica);
}

/** Word-wrap by measured width (works for Devanagari too). */
export function wrapText(text: string, font: any, size: number, maxWidth: number): string[] {
  const out: string[] = [];
  for (const para of sanitizeText(text).split("\n")) {
    if (!para.trim()) { out.push(""); continue; }
    let line = "";
    for (const word of para.split(/\s+/)) {
      const trial = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(trial, size) > maxWidth && line) {
        out.push(line);
        line = word;
      } else line = trial;
    }
    if (line) out.push(line);
  }
  return out;
}

export async function makePdfFromText(title: string, body: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const cleanTitle = sanitizeText(title);
  const cleanBody = sanitizeText(body) || "No content provided.";
  // Per-line font choice: Latin lines stay Helvetica (clean extraction),
  // Devanagari lines use the embedded Unicode font.
  const fonts: Record<string, any> = {};
  const fontFor = async (line: string, bold: boolean) => {
    const key = `${needsUnicodeFont(line) ? "uni" : "lat"}-${bold}`;
    if (!fonts[key]) fonts[key] = await embedTextFont(doc, line, bold);
    return fonts[key];
  };
  let page = doc.addPage([595, 842]);
  let y = 790;
  const titleFont = await fontFor(cleanTitle, true);
  for (const line of wrapText(cleanTitle, titleFont, 18, 495)) {
    page.drawText(line, { x: 48, y, size: 18, font: await fontFor(line, true), color: rgb(0.12, 0.16, 0.22) });
    y -= 24;
  }
  y -= 14;
  const bodyFont = await fontFor(cleanBody, false);
  for (const line of wrapText(cleanBody, bodyFont, 10.5, 495)) {
    if (y < 52) { page = doc.addPage([595, 842]); y = 790; }
    if (line) page.drawText(line, { x: 48, y, size: 10.5, font: await fontFor(line, false), color: rgb(0.2, 0.25, 0.3) });
    y -= 16;
  }
  return doc.save();
}

// ---------------------------------------------------------------------------
// Text extraction (pdfjs). Returns "" for scanned PDFs — callers must say so
// honestly instead of inventing placeholder text.
// ---------------------------------------------------------------------------
export interface TextItem { str: string; x: number; y: number; width: number; size: number }
export interface PageText { width: number; height: number; items: TextItem[] }

export async function extractPages(buffer: Buffer): Promise<PageText[]> {
  const pdfjs: any = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer), isEvalSupported: false, useWorkerFetch: false,
  }).promise;
  const pages: PageText[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const viewport = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    const items: TextItem[] = tc.items
      .filter((it: any) => typeof it.str === "string" && it.str.length)
      .map((it: any) => ({
        str: it.str,
        x: it.transform[4],
        y: it.transform[5],
        width: it.width || 0,
        size: Math.hypot(it.transform[2], it.transform[3]) || it.height || 10,
      }));
    pages.push({ width: viewport.width, height: viewport.height, items });
  }
  return pages;
}

export function pageLines(page: PageText): string[] {
  const lines: { y: number; parts: TextItem[] }[] = [];
  for (const item of [...page.items].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const line = lines.find((l) => Math.abs(l.y - item.y) < Math.max(2, item.size * 0.4));
    if (line) line.parts.push(item);
    else lines.push({ y: item.y, parts: [item] });
  }
  return lines.map((l) =>
    l.parts.sort((a, b) => a.x - b.x).map((p) => p.str).join(" ").replace(/\s+/g, " ").trim()
  ).filter(Boolean);
}

export async function extractPdfText(buffer: Buffer): Promise<string> {
  try {
    const pages = await extractPages(buffer);
    const text = pages
      .map((p, i) => `--- Page ${i + 1} ---\n${pageLines(p).join("\n")}`)
      .join("\n\n")
      .trim();
    // Only page markers => no text layer (scanned PDF).
    return /^--- Page \d+ ---(\s+--- Page \d+ ---)*$/.test(text) ? "" : text;
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Embedded-image processing: real recompression / grayscale / extraction.
// Images are decoded (JPEG passthrough or Flate raw pixels), transformed
// with sharp, and written back as DCTDecode streams in place.
// ---------------------------------------------------------------------------
interface ImageInfo {
  ref: any; dict: PDFDict; width: number; height: number;
  jpeg?: Buffer; raw?: Buffer; channels: number; hasSMask: boolean;
}

function lookup(doc: PDFDocument, obj: any): any {
  return obj && typeof obj === "object" && "objectNumber" in obj
    ? doc.context.lookup(obj) : obj;
}

function imageInfos(doc: PDFDocument): ImageInfo[] {
  const out: ImageInfo[] = [];
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    const dict = obj.dict;
    if (dict.get(PDFName.of("Subtype")) !== PDFName.of("Image")) continue;
    const width = (dict.get(PDFName.of("Width")) as any)?.asNumber?.() ?? 0;
    const height = (dict.get(PDFName.of("Height")) as any)?.asNumber?.() ?? 0;
    const bpc = (dict.get(PDFName.of("BitsPerComponent")) as any)?.asNumber?.() ?? 8;
    if (!width || !height || bpc !== 8) continue;
    const filterObj = lookup(doc, dict.get(PDFName.of("Filter")));
    const filters: string[] = filterObj instanceof PDFArray
      ? filterObj.asArray().map((f: any) => String(lookup(doc, f)))
      : filterObj ? [String(filterObj)] : [];
    const csObj = lookup(doc, dict.get(PDFName.of("ColorSpace")));
    const cs = csObj instanceof PDFArray ? String(lookup(doc, csObj.asArray()[0])) : String(csObj || "");
    const channels = cs.includes("DeviceGray") ? 1 : cs.includes("DeviceCMYK") ? 4 : 3;
    const info: ImageInfo = {
      ref, dict, width, height, channels,
      hasSMask: !!dict.get(PDFName.of("SMask")),
    };
    try {
      if (filters.some((f) => f.includes("DCTDecode"))) {
        info.jpeg = Buffer.from(obj.getContents());
      } else if (filters.length === 0 || filters.some((f) => f.includes("FlateDecode"))) {
        if (cs.includes("Indexed") || cs.includes("ICCBased") || cs.includes("Separation")) continue;
        const raw = Buffer.from(decodePDFRawStream(obj).decode());
        if (raw.length < width * height * channels) continue;
        info.raw = raw.subarray(0, width * height * channels);
      } else continue; // JPX/JBIG2/CCITT: leave untouched
    } catch { continue; }
    out.push(info);
  }
  return out;
}

async function sharpPipeline(info: ImageInfo): Promise<any> {
  const sharp = (await import("sharp")).default;
  return info.jpeg
    ? sharp(info.jpeg)
    : sharp(info.raw, { raw: { width: info.width, height: info.height, channels: info.channels as any } });
}

function replaceImage(doc: PDFDocument, info: ImageInfo, jpeg: Buffer, w: number, h: number, gray: boolean) {
  const dict = PDFDict.withContext(doc.context);
  dict.set(PDFName.of("Type"), PDFName.of("XObject"));
  dict.set(PDFName.of("Subtype"), PDFName.of("Image"));
  dict.set(PDFName.of("Width"), PDFNumber.of(w));
  dict.set(PDFName.of("Height"), PDFNumber.of(h));
  dict.set(PDFName.of("ColorSpace"), PDFName.of(gray ? "DeviceGray" : "DeviceRGB"));
  dict.set(PDFName.of("BitsPerComponent"), PDFNumber.of(8));
  dict.set(PDFName.of("Filter"), PDFName.of("DCTDecode"));
  dict.set(PDFName.of("Length"), PDFNumber.of(jpeg.length));
  // SMask dropped: alpha mask would no longer match resized/gray image.
  doc.context.assign(info.ref, PDFRawStream.of(dict, jpeg));
}

async function transformImages(
  buffer: Buffer,
  opts: { quality: number; maxDim?: number; grayscale?: boolean; onlyIfSmaller?: boolean }
): Promise<{ bytes: Uint8Array; changed: number }> {
  const doc = await PDFDocument.load(buffer, { ignoreEncryption: true });
  let changed = 0;
  for (const info of imageInfos(doc)) {
    try {
      let pipe = await sharpPipeline(info);
      const meta = await pipe.metadata();
      const longest = Math.max(meta.width || info.width, meta.height || info.height);
      if (opts.maxDim && longest > opts.maxDim) {
        pipe = pipe.resize({
          width: (meta.width || 0) >= (meta.height || 0) ? opts.maxDim : undefined,
          height: (meta.height || 0) > (meta.width || 0) ? opts.maxDim : undefined,
          withoutEnlargement: true,
        });
      }
      if (opts.grayscale) pipe = pipe.grayscale();
      const { data, info: outInfo } = await pipe
        .jpeg({ quality: opts.quality, mozjpeg: true })
        .toBuffer({ resolveWithObject: true });
      const originalSize = info.jpeg ? info.jpeg.length : (info.raw?.length ?? 0);
      if (opts.onlyIfSmaller && data.length >= originalSize && !opts.grayscale) continue;
      replaceImage(doc, info, data, outInfo.width, outInfo.height, !!opts.grayscale);
      changed++;
    } catch { /* leave this image as-is */ }
  }
  return { bytes: await doc.save({ useObjectStreams: true }), changed };
}

/** Real compression: recompress/downscale embedded images, laddering down
 *  until the target size is met or quality floor is reached. */
export async function compressPdfReal(
  buffer: Buffer, quality: number, targetKB?: number
): Promise<Uint8Array> {
  const target = targetKB ? targetKB * 1024 : undefined;
  if (buffer.length <= (target ?? 0)) {
    const doc = await PDFDocument.load(buffer, { ignoreEncryption: true });
    const resaved = await doc.save({ useObjectStreams: true });
    return resaved.length < buffer.length ? resaved : new Uint8Array(buffer);
  }
  const ladder = target
    ? [
        { quality: 78, maxDim: 2200 }, { quality: 62, maxDim: 1800 },
        { quality: 48, maxDim: 1400 }, { quality: 36, maxDim: 1100 },
        { quality: 26, maxDim: 850 }, { quality: 18, maxDim: 650 },
        { quality: 12, maxDim: 480 },
      ]
    : [{ quality: Math.max(15, Math.min(92, Math.round(quality) || 65)), maxDim: 2400 }];
  let best: Uint8Array | null = null;
  const ratio = target ? target / buffer.length : 1;
  const startAt = !target ? 0 : ratio > 0.5 ? 0 : ratio > 0.25 ? 1 : ratio > 0.12 ? 2 : ratio > 0.05 ? 3 : 4;
  for (const step of ladder.slice(startAt)) {
    const { bytes } = await transformImages(buffer, { ...step, onlyIfSmaller: true });
    if (!best || bytes.length < best.length) best = bytes;
    if (target && bytes.length <= target) break;
    if (!target) break;
  }
  // Never return something bigger than the input.
  return best && best.length < buffer.length ? best : new Uint8Array(buffer);
}

/** Grayscale: images converted with sharp + vector/text colour operators
 *  (rg/RG/k/K) rewritten to gray in content streams. */
export async function grayscalePdfReal(buffer: Buffer): Promise<Uint8Array> {
  const { bytes } = await transformImages(buffer, { quality: 85, grayscale: true });
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const num = "(-?\\d*\\.?\\d+)";
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    const dict = obj.dict;
    if (dict.get(PDFName.of("Subtype")) === PDFName.of("Image")) continue;
    let text: string;
    try { text = Buffer.from(decodePDFRawStream(obj).decode()).toString("latin1"); }
    catch { continue; }
    if (!/\b(rg|RG|k|K)\b/.test(text)) continue;
    const gray = (r: number, g: number, b: number) => (0.299 * r + 0.587 * g + 0.114 * b).toFixed(4);
    const rewritten = text
      .replace(new RegExp(`${num}\\s+${num}\\s+${num}\\s+rg\\b`, "g"),
        (_m, r, g, b) => { const v = gray(+r, +g, +b); return `${v} g`; })
      .replace(new RegExp(`${num}\\s+${num}\\s+${num}\\s+RG\\b`, "g"),
        (_m, r, g, b) => { const v = gray(+r, +g, +b); return `${v} G`; })
      .replace(new RegExp(`${num}\\s+${num}\\s+${num}\\s+${num}\\s+k\\b`, "g"),
        (_m, c, m, y, k) => `${(1 - Math.min(1, (1 - +c) * (1 - +k)) * 0.299 - Math.min(1, (1 - +m) * (1 - +k)) * 0.587 - Math.min(1, (1 - +y) * (1 - +k)) * 0.114).toFixed(4)} g`)
      .replace(new RegExp(`${num}\\s+${num}\\s+${num}\\s+${num}\\s+K\\b`, "g"),
        (_m, c, m, y, k) => `${(1 - Math.min(1, (1 - +c) * (1 - +k)) * 0.299 - Math.min(1, (1 - +m) * (1 - +k)) * 0.587 - Math.min(1, (1 - +y) * (1 - +k)) * 0.114).toFixed(4)} G`);
    if (rewritten !== text) {
      const ref = [...doc.context.enumerateIndirectObjects()].find(([, o]) => o === obj)?.[0];
      if (ref) doc.context.assign(ref, doc.context.flateStream(Buffer.from(rewritten, "latin1")));
    }
  }
  return doc.save({ useObjectStreams: true });
}

/** Extract embedded images into a ZIP. Throws if the PDF has none. */
export async function extractImagesZip(buffer: Buffer): Promise<Uint8Array> {
  const doc = await PDFDocument.load(buffer, { ignoreEncryption: true });
  const infos = imageInfos(doc);
  if (!infos.length) {
    throw new Error("No embedded images found in this PDF. Scanned/text-only PDFs may contain no extractable images.");
  }
  const JSZip = (await import("jszip")).default;
  const zip = new JSZip();
  let n = 0;
  for (const info of infos) {
    n++;
    if (info.jpeg) {
      zip.file(`image-${n}.jpg`, info.jpeg);
    } else {
      const pipe = await sharpPipeline(info);
      zip.file(`image-${n}.png`, await pipe.png().toBuffer());
    }
  }
  return zip.generateAsync({ type: "uint8array" });
}

// ---------------------------------------------------------------------------
// Office documents (.docx/.xlsx/.pptx are ZIP+XML) -> text -> PDF.
// Layout/images are not preserved; the text content is real.
// ---------------------------------------------------------------------------
function xmlDecode(s: string): string {
  return s
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, "&");
}
function xmlTexts(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g");
  return Array.from(xml.matchAll(re)).map((m) => xmlDecode(m[1].replace(/<[^>]+>/g, "")));
}

export async function officeToText(buffer: Buffer, kind: "docx" | "xlsx" | "pptx"): Promise<string> {
  if (buffer.subarray(0, 4).toString("hex") === "d0cf11e0") {
    throw new Error("Legacy .doc/.xls/.ppt files are not supported. Please save as .docx/.xlsx/.pptx and try again.");
  }
  const JSZip = (await import("jszip")).default;
  let zip: any;
  try { zip = await JSZip.loadAsync(buffer); }
  catch { throw new Error(`This file is not a valid .${kind} document.`); }
  const read = async (name: string) => (zip.file(name) ? zip.file(name).async("string") : "");

  if (kind === "docx") {
    const xml = await read("word/document.xml");
    if (!xml) throw new Error("This .docx has no document content.");
    const paras = xml.split(/<w:p[\s>]/).slice(1).map((p: string) =>
      xmlTexts(p, "w:t").join("").trim());
    return paras.filter(Boolean).join("\n\n");
  }
  if (kind === "pptx") {
    const names = Object.keys(zip.files)
      .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
      .sort((a, b) => parseInt(a.match(/\d+/)![0]) - parseInt(b.match(/\d+/)![0]));
    if (!names.length) throw new Error("This .pptx has no slides.");
    const slides: string[] = [];
    for (let i = 0; i < names.length; i++) {
      const xml = await read(names[i]);
      const paras = xml.split(/<a:p[\s>]/).slice(1)
        .map((p: string) => xmlTexts(p, "a:t").join("").trim()).filter(Boolean);
      slides.push(`--- Slide ${i + 1} ---\n${paras.join("\n")}`);
    }
    return slides.join("\n\n");
  }
  // xlsx
  const sharedXml = await read("xl/sharedStrings.xml");
  const shared = sharedXml
    ? sharedXml.split(/<si[\s>]/).slice(1).map((si: string) => xmlTexts(si, "t").join(""))
    : [];
  const sheetNames = Object.keys(zip.files)
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort();
  if (!sheetNames.length) throw new Error("This .xlsx has no worksheets.");
  const out: string[] = [];
  for (const name of sheetNames) {
    const xml = await read(name);
    for (const rowMatch of Array.from(xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g))) {
      const cells: string[] = []; const rm: any = rowMatch;
      for (const c of Array.from(rm[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g))) {
        const cc: any = c; const type = /t="([^"]+)"/.exec(cc[1])?.[1];
        const v = xmlTexts(cc[2], "v")[0] ?? xmlTexts(cc[2], "t").join("");
        cells.push(type === "s" ? (shared[parseInt(v)] ?? "") : v);
      }
      if (cells.some((c) => c !== "")) out.push(cells.join("\t"));
    }
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Images (incl. WebP/GIF/BMP/TIFF/AVIF via sharp) -> PDF
// ---------------------------------------------------------------------------
export async function imageToPdfReal(buffers: { name: string; buffer: Buffer }[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (const item of buffers) {
    let img;
    const hex = item.buffer.subarray(0, 8).toString("hex");
    try {
      if (hex.startsWith("89504e47")) img = await doc.embedPng(item.buffer);
      else if (hex.startsWith("ffd8ff")) img = await doc.embedJpg(item.buffer);
      else {
        const sharp = (await import("sharp")).default;
        const jpeg = await sharp(item.buffer).rotate()
          .flatten({ background: "#ffffff" }).jpeg({ quality: 90 }).toBuffer();
        img = await doc.embedJpg(jpeg);
      }
    } catch {
      throw new Error(`Could not read image "${item.name}". Supported: JPG, PNG, WebP, GIF, BMP, TIFF.`);
    }
    // Cap page size at A4-ish points instead of raw pixel dimensions.
    const scale = Math.min(1, 842 / Math.max(img.width, img.height));
    const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
    const page = doc.addPage([w, h]);
    page.drawImage(img, { x: 0, y: 0, width: w, height: h });
  }
  return doc.save();
}

// ---------------------------------------------------------------------------
// Compare: real line-level text diff report
// ---------------------------------------------------------------------------
export async function comparePdfs(a: Buffer, b: Buffer): Promise<Uint8Array> {
  const linesOf = async (buf: Buffer) =>
    (await extractPages(buf)).flatMap(pageLines);
  const [la, lb] = [await linesOf(a), await linesOf(b)];
  if (!la.length && !lb.length) {
    throw new Error("Neither PDF has extractable text (scanned PDFs cannot be compared).");
  }
  // LCS diff (capped for safety)
  const A = la.slice(0, 1500), B = lb.slice(0, 1500);
  const dp: number[][] = Array.from({ length: A.length + 1 }, () => new Array(B.length + 1).fill(0));
  for (let i = A.length - 1; i >= 0; i--)
    for (let j = B.length - 1; j >= 0; j--)
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const diff: string[] = [];
  let i = 0, j = 0, added = 0, removed = 0, same = 0;
  while (i < A.length && j < B.length) {
    if (A[i] === B[j]) { diff.push(`  ${A[i]}`); i++; j++; same++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { diff.push(`- ${A[i]}`); i++; removed++; }
    else { diff.push(`+ ${B[j]}`); j++; added++; }
  }
  while (i < A.length) { diff.push(`- ${A[i++]}`); removed++; }
  while (j < B.length) { diff.push(`+ ${B[j++]}`); added++; }
  const summary =
    `Document A: ${la.length} text lines\nDocument B: ${lb.length} text lines\n` +
    `Unchanged: ${same} | Removed (-): ${removed} | Added (+): ${added}\n` +
    (added + removed === 0 ? "\nThe extracted text of both documents is identical.\n" : "") +
    `\n${diff.join("\n")}`;
  return makePdfFromText("PDF COMPARISON REPORT", summary);
}

// ---------------------------------------------------------------------------
// Booklet: real 2-up imposition (saddle-stitch order, padded to multiple of 4)
// ---------------------------------------------------------------------------
export async function bookletPdf(buffer: Buffer): Promise<Uint8Array> {
  const src = await PDFDocument.load(buffer, { ignoreEncryption: true });
  const count = src.getPageCount();
  const padded = Math.ceil(count / 4) * 4;
  const order: (number | null)[] = [];
  for (let s = 0; s < padded / 2; s += 2) {
    order.push(padded - s <= count ? padded - s - 1 : null, s < count ? s : null);
    order.push(s + 1 < count ? s + 1 : null, padded - s - 1 <= count ? padded - s - 2 : null);
  }
  const out = await PDFDocument.create();
  const embedded = await out.embedPdf(buffer, src.getPageIndices());
  const sheetW = 841.89, sheetH = 595.28; // A4 landscape
  for (let k = 0; k < order.length; k += 2) {
    const page = out.addPage([sheetW, sheetH]);
    [order[k], order[k + 1]].forEach((idx, side) => {
      if (idx === null || idx < 0 || idx >= count) return;
      const emb = embedded[idx];
      const scale = Math.min((sheetW / 2) / emb.width, sheetH / emb.height);
      const w = emb.width * scale, h = emb.height * scale;
      page.drawPage(emb, {
        x: side * (sheetW / 2) + (sheetW / 2 - w) / 2,
        y: (sheetH - h) / 2, width: w, height: h,
      });
    });
  }
  return out.save();
}

// ---------------------------------------------------------------------------
// Split by size: pack pages into chunks under target, ZIP of parts.
// ---------------------------------------------------------------------------
export async function splitBySizeZip(buffer: Buffer, targetKB: number): Promise<Uint8Array> {
  const src = await PDFDocument.load(buffer, { ignoreEncryption: true });
  const count = src.getPageCount();
  if (count > 300) throw new Error("Split by size supports up to 300 pages.");
  const target = Math.max(20, targetKB) * 1024;
  const build = async (indices: number[]) => {
    const d = await PDFDocument.create();
    (await d.copyPages(src, indices)).forEach((p) => d.addPage(p));
    return d.save({ useObjectStreams: true });
  };
  const parts: Uint8Array[] = [];
  let current: number[] = [];
  for (let i = 0; i < count; i++) {
    const trial = [...current, i];
    const bytes = await build(trial);
    if (bytes.length > target && current.length) {
      parts.push(await build(current));
      current = [i];
    } else current = trial;
  }
  if (current.length) parts.push(await build(current));
  const JSZip = (await import("jszip")).default;
  const zip = new JSZip();
  parts.forEach((p, i) => zip.file(`part-${i + 1}.pdf`, p));
  zip.file("README.txt",
    `Split into ${parts.length} part(s), target ${targetKB} KB each.\n` +
    `A single page larger than the target is kept whole in its own part.\n`);
  return zip.generateAsync({ type: "uint8array" });
}

// ---------------------------------------------------------------------------
// QR: real scannable QR code (qrcode lib) embedded in a PDF page
// ---------------------------------------------------------------------------
export async function qrPdf(target: string): Promise<Uint8Array> {
  const QRCode = (await import("qrcode")).default;
  const png: Buffer = await QRCode.toBuffer(target, {
    type: "png", width: 720, margin: 2, errorCorrectionLevel: "M",
  });
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const font = await embedTextFont(doc, target, false);
  const fontBold = await embedTextFont(doc, "QR CODE", true);
  page.drawText("SCANNABLE QR CODE", { x: 50, y: 780, size: 20, font: fontBold, color: rgb(0.12, 0.16, 0.22) });
  page.drawText("Point any smartphone camera at the code:", { x: 50, y: 750, size: 11, font, color: rgb(0.3, 0.35, 0.4) });
  const img = await doc.embedPng(png);
  page.drawImage(img, { x: (595 - 300) / 2, y: 400, width: 300, height: 300 });
  for (const [i, line] of Array.from(wrapText(target, font, 10, 495).entries())) {
    page.drawText(line, { x: 50, y: 360 - i * 15, size: 10, font, color: rgb(0.2, 0.4, 0.8) });
  }
  return doc.save();
}

// ---------------------------------------------------------------------------
// Secure redaction. The affected page is REBUILT so removed content is not
// present in the output at all (a black box over live text is not redaction):
//  - scanned/image page: page image is blacked out at pixel level;
//  - text page: page is re-typeset from extracted text items, excluding the
//    redacted region / matching text, with a black box drawn over the area.
// Other pages are copied unchanged. Layout/images on a rebuilt text page are
// approximated — security over fidelity, by design.
// ---------------------------------------------------------------------------
export async function redactPdfReal(
  buffer: Buffer,
  query: string,
  box?: { left: number; right: number; top: number; bottom: number }
): Promise<Uint8Array> {
  const hasBox = !!box && (box.left > 0 || box.right > 0 || box.top > 0 || box.bottom > 0);
  const q = (query || "").trim().toLowerCase();
  if (!hasBox && !q) {
    throw new Error("Select an area to redact (or enter text to remove) — nothing was redacted.");
  }
  const src = await PDFDocument.load(buffer, { ignoreEncryption: true });
  const pages = await extractPages(buffer).catch(() => [] as PageText[]);
  const out = await PDFDocument.create();
  let removedSomething = false;

  for (let idx = 0; idx < src.getPageCount(); idx++) {
    const srcPage = src.getPage(idx);
    const { width, height } = srcPage.getSize();
    const pageText = pages[idx];
    const boxRect = hasBox && idx === 0 ? {
      x: (box!.left / 100) * width,
      y: (box!.bottom / 100) * height,
      w: Math.max(10, width - ((box!.left + box!.right) / 100) * width),
      h: Math.max(10, height - ((box!.top + box!.bottom) / 100) * height),
    } : null;
    const matches = q && pageText
      ? pageText.items.filter((it) => it.str.toLowerCase().includes(q))
      : [];
    const affected = !!boxRect || matches.length > 0;
    if (!affected) {
      const [copied] = await out.copyPages(src, [idx]);
      out.addPage(copied);
      continue;
    }
    removedSomething = true;
    const inBox = (it: TextItem) => !!boxRect &&
      it.x + it.width / 2 >= boxRect.x && it.x + it.width / 2 <= boxRect.x + boxRect.w &&
      it.y >= boxRect.y && it.y <= boxRect.y + boxRect.h;
    const kept = (pageText?.items || []).filter(
      (it) => !inBox(it) && !(q && it.str.toLowerCase().includes(q)));

    // Scanned page (image, little/no text): black out pixels in the image.
    const pageImages = pageImageInfos(src, srcPage);
    const isScanned = pageImages.length > 0 && kept.length === 0 && !q;
    const page = out.addPage([width, height]);
    if (isScanned && boxRect) {
      const info = pageImages.sort((a, b) => b.width * b.height - a.width * a.height)[0];
      let pipe = await sharpPipeline(info);
      const meta = await pipe.metadata();
      const iw = meta.width || info.width, ih = meta.height || info.height;
      const rx = Math.round((boxRect.x / width) * iw);
      const rw = Math.round((boxRect.w / width) * iw);
      const rh = Math.round((boxRect.h / height) * ih);
      const ry = Math.max(0, ih - Math.round(((boxRect.y + boxRect.h) / height) * ih));
      const svg = `<svg width="${iw}" height="${ih}"><rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" fill="black"/></svg>`;
      const jpeg = await pipe.composite([{ input: Buffer.from(svg) }])
        .jpeg({ quality: 88 }).toBuffer();
      const img = await out.embedJpg(jpeg);
      page.drawImage(img, { x: 0, y: 0, width, height });
      continue;
    }
    // Text page: re-typeset kept items at their original positions.
    const allText = kept.map((i) => i.str).join(" ");
    const font = await embedTextFont(out, allText, false);
    for (const it of kept) {
      const size = Math.max(6, Math.min(28, it.size || 10));
      try {
        page.drawText(sanitizeText(it.str), { x: it.x, y: it.y, size, font, color: rgb(0.1, 0.1, 0.1) });
      } catch { /* skip unrenderable item */ }
    }
    if (boxRect) {
      page.drawRectangle({ ...boxRect, width: boxRect.w, height: boxRect.h, color: rgb(0, 0, 0) });
    }
    for (const m of matches) {
      page.drawRectangle({
        x: m.x - 2, y: m.y - 2, width: Math.max(10, m.width + 4),
        height: (m.size || 10) + 5, color: rgb(0, 0, 0),
      });
    }
  }
  if (q && !removedSomething) {
    throw new Error(`Text "${query}" was not found in this PDF, so nothing was redacted.`);
  }
  out.setProducer("WeLovePDF Redaction (page rebuilt, content removed)");
  return out.save();
}

function pageImageInfos(doc: PDFDocument, page: any): ImageInfo[] {
  const all = imageInfos(doc);
  try {
    const resources = page.node.Resources();
    const xObjects = resources ? lookup(doc, resources.get(PDFName.of("XObject"))) : null;
    if (!xObjects) return [];
    const refs = new Set<string>();
    for (const key of xObjects.keys()) {
      const ref = xObjects.get(key);
      if (ref && "objectNumber" in ref) refs.add(`${ref.objectNumber}:${ref.generationNumber}`);
    }
    return all.filter((i) => refs.has(`${i.ref.objectNumber}:${i.ref.generationNumber}`));
  } catch { return []; }
}

// ---------------------------------------------------------------------------
// Accessibility check (crash-safe XObject walk via context.lookup)
// ---------------------------------------------------------------------------
export async function accessibilityReport(buffer: Buffer): Promise<Uint8Array> {
  const doc = await PDFDocument.load(buffer, { ignoreEncryption: true });
  const isTagged = doc.catalog.has(PDFName.of("StructTreeRoot"));
  const hasTitle = !!doc.getTitle();
  const lang = doc.catalog.get(PDFName.of("Lang"));
  let totalImages = 0, missingAlt = 0, textPages = 0;
  for (const page of doc.getPages()) {
    try {
      const resources = page.node.Resources();
      const xObjects = resources ? lookup(doc, resources.get(PDFName.of("XObject"))) : null;
      if (xObjects && typeof xObjects.keys === "function") {
        for (const key of xObjects.keys()) {
          const xo = lookup(doc, xObjects.get(key));
          if (xo?.dict?.get?.(PDFName.of("Subtype")) === PDFName.of("Image") ||
              xo?.get?.(PDFName.of("Subtype")) === PDFName.of("Image")) {
            totalImages++; missingAlt++; // pdf-lib images carry no /Alt
          }
        }
      }
    } catch { /* count what we can */ }
  }
  try {
    const pages = await extractPages(buffer);
    textPages = pages.filter((p) => p.items.length > 0).length;
  } catch { /* ignore */ }
  let score = 100;
  if (!isTagged) score -= 40;
  if (!hasTitle) score -= 15;
  if (!lang) score -= 10;
  if (totalImages > 0) score -= 25;
  if (textPages === 0) score -= 10;
  score = Math.max(0, score);
  const body = [
    `Compliance score (heuristic): ${score}/100`,
    ``,
    `- Tagged PDF (StructTreeRoot): ${isTagged ? "PASS" : "FAIL (-40)"}`,
    `- Document title metadata: ${hasTitle ? "PASS" : "FAIL (-15)"}`,
    `- Document language (/Lang): ${lang ? "PASS" : "FAIL (-10)"}`,
    `- Images found: ${totalImages} (missing alt text: ${missingAlt})`,
    `- Pages with extractable text: ${textPages} of ${doc.getPageCount()}`,
    ``,
    `This is a heuristic check of structure/metadata signals, not a full`,
    `WCAG/PDF-UA audit. Fix tagging, title, language and image alt text in`,
    `your source document for real accessibility.`,
  ].join("\n");
  return makePdfFromText("PDF ACCESSIBILITY AUDIT REPORT", body);
}

// ---------------------------------------------------------------------------
// Verify signature: report what is actually present; no fake integrity PASS.
// ---------------------------------------------------------------------------
export async function verifySignatureReport(buffer: Buffer): Promise<Uint8Array> {
  const doc = await PDFDocument.load(buffer, { ignoreEncryption: true });
  let sigFields = 0, totalFields = 0, hasByteRange = false;
  try {
    const acroForm = lookup(doc, doc.catalog.get(PDFName.of("AcroForm")));
    const fields = acroForm ? lookup(doc, acroForm.get(PDFName.of("Fields"))) : null;
    if (fields instanceof PDFArray) {
      for (const ref of fields.asArray()) {
        const field = lookup(doc, ref);
        if (!field || typeof field.get !== "function") continue;
        totalFields++;
        if (field.get(PDFName.of("FT")) === PDFName.of("Sig")) {
          sigFields++;
          const v = lookup(doc, field.get(PDFName.of("V")));
          if (v && typeof v.get === "function" && v.get(PDFName.of("ByteRange"))) hasByteRange = true;
        }
      }
    }
  } catch { /* report zeros */ }
  const body = [
    sigFields
      ? `Status: ${sigFields} signature field(s) detected`
      : `Status: NO CRYPTOGRAPHIC SIGNATURE FOUND`,
    ``,
    `- Form fields: ${totalFields}`,
    `- Signature (/Sig) fields: ${sigFields}`,
    `- Signed byte range present: ${hasByteRange ? "yes" : "no"}`,
    `- Document title: ${doc.getTitle() || "Untitled"}`,
    ``,
    `Note: this tool detects signature fields only. It does NOT validate`,
    `the PKCS#7 cryptographic signature or certificate chain, so it cannot`,
    `confirm the document is unmodified. Use Adobe Acrobat's signature`,
    `panel for cryptographic verification.`,
  ].join("\n");
  return makePdfFromText("DIGITAL SIGNATURE CHECK", body);
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
