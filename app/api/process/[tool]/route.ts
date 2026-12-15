import { NextRequest, NextResponse } from "next/server";
import { PDFDocument, PDFName, PDFString, PDFDict, PDFNumber, PDFRef, rgb, degrees } from "@cantoo/pdf-lib";
import { isRateLimited } from "../../../../lib/rate-limit";
import { fetchGemini } from "../../../../lib/gemini";
import {
  embedTextFont, sanitizeText, wrapText, makePdfFromText, extractPdfText,
  extractPages, pageLines, compressPdfReal, grayscalePdfReal, extractImagesZip,
  officeToText, imageToPdfReal, comparePdfs, bookletPdf, splitBySizeZip,
  qrPdf, redactPdfReal, accessibilityReport, verifySignatureReport, escapeHtml,
} from "../../../../lib/server-tools";
import fs from "fs";
import path from "path";
import os from "os";

// NOTE: all processing happens server-side in this route. The site copy
// claiming 100% in-browser processing is false and awaits a product decision
// (client-side rewrite vs honest server copy) — do not add new such claims.
export const maxDuration = 60;

const KNOWN_TOOLS = new Set([
  "merge-pdf","split-pdf","delete-pages","extract-pages","reorder-pages","rotate-pdf","duplicate-pages","add-blank-page","crop-pdf","page-numbers","watermark-pdf","header-footer","metadata-editor","flatten-pdf","annotate-pdf","redact-pdf","compare-pdf","bookmark-editor","compress-pdf","compress-pdf-to-100kb","compress-pdf-to-200kb","compress-pdf-to-50kb","compress-pdf-to-500kb","compress-pdf-for-ssc-upsc","grayscale-pdf","repair-pdf","remove-hidden-data","deskew-scan","auto-enhance-scan","remove-background","ocr-pdf","pdf-to-text","pdf-to-markdown","pdf-to-jpg","pdf-to-png","pdf-to-long-image","pdf-to-word","pdf-to-excel","pdf-to-powerpoint","pdf-to-html","pdf-to-csv","jpg-to-pdf","png-to-pdf","image-to-pdf","word-to-pdf","excel-to-pdf","powerpoint-to-pdf","html-to-pdf","markdown-to-pdf","text-to-pdf","url-to-pdf","protect-pdf","unlock-pdf","sign-pdf","verify-signature","bates-numbering","accessibility-checker","invert-colors","pdf-reader","search-in-pdf","ask-pdf","summarize-pdf","translate-pdf","quiz-from-pdf","invoice-extractor","resume-to-pdf","hindi-invoice-generator","pdf-to-qr","pdf-to-pdfa","extract-pdf-images","redact-pdf-blackout","split-pdf-by-size","booklet-pdf","flatten-pdf-form","add-page-margins",
]);

const MAX_FILES = 20;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_PAGES = 500;

class ToolError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

// --- signature validation ---------------------------------------------------
const sig = (b: Buffer, hex: string) => b.subarray(0, hex.length / 2).toString("hex") === hex;
const isPdf = (b: Buffer) => sig(b, "25504446");
const isZip = (b: Buffer) => sig(b, "504b0304") || sig(b, "504b0506");
const isOle = (b: Buffer) => sig(b, "d0cf11e0");
const isImage = (b: Buffer) =>
  sig(b, "ffd8ff") || sig(b, "89504e47") || sig(b, "47494638") || // jpg/png/gif
  (b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WEBP") ||
  sig(b, "424d") || sig(b, "49492a00") || sig(b, "4d4d002a"); // bmp/tiff

function validate(buffers: { name: string; buffer: Buffer }[], kind: "pdf" | "image" | "office" | "any") {
  for (const { name, buffer } of buffers) {
    const ok = kind === "any" ? true
      : kind === "pdf" ? isPdf(buffer)
      : kind === "image" ? isImage(buffer)
      : isZip(buffer) || isOle(buffer);
    if (!ok) {
      const expected = kind === "pdf" ? "a PDF file"
        : kind === "image" ? "an image file (JPG, PNG, WebP, GIF, BMP, TIFF)"
        : "a .docx/.xlsx/.pptx file";
      throw new ToolError(`"${name}" does not look like ${expected}.`);
    }
  }
}

async function loadPdf(buffer: Buffer): Promise<PDFDocument> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(buffer, { ignoreEncryption: true });
  } catch {
    throw new ToolError("This PDF could not be opened. It may be corrupt or password-protected (unlock it first).");
  }
  if (doc.getPageCount() > MAX_PAGES) {
    throw new ToolError(`This PDF has ${doc.getPageCount()} pages; the limit is ${MAX_PAGES} pages.`, 413);
  }
  if (doc.isEncrypted) {
    throw new ToolError("This PDF is password-protected. Unlock it first, then try again.");
  }
  return doc;
}

// --- Gemini with honest offline fallback ------------------------------------
async function callGemini(tool: string, pdfBuffer: Buffer, prompt: string, userText: string): Promise<string> {
  try {
    const text = await fetchGemini(
      [{ inlineData: { mimeType: "application/pdf", data: pdfBuffer.toString("base64") } }, { text: prompt }],
      { maxOutputTokens: 2048, temperature: 0.4 }
    );
    if (text?.trim()) return text;
  } catch (err: any) {
    console.warn("Gemini unavailable:", err.message);
  }
  // No fake AI: extractive, clearly-labelled fallback.
  const docText = await extractPdfText(pdfBuffer);
  if (!docText) {
    return "AI service is unavailable right now, and this PDF has no extractable text layer (it looks scanned), so no report could be generated. Please try again later.";
  }
  const lines = docText.split("\n").filter((l) => l.trim() && !l.startsWith("--- Page"));
  if (tool === "invoice-extractor") {
    const grab = (re: RegExp) => docText.match(re)?.[1]?.trim() || "not found";
    return [
      "INVOICE FIELDS (extracted without AI — verify before use)",
      "",
      `Invoice number: ${grab(/invoice\s*(?:no\.?|number|#)\s*[:\-]?\s*([A-Za-z0-9\-\/]+)/i)}`,
      `Date: ${grab(/(?:date|dated)\s*[:\-]?\s*([0-9]{1,2}[\/\-.][0-9]{1,2}[\/\-.][0-9]{2,4})/i)}`,
      `GSTIN: ${grab(/GSTIN\s*[:\-]?\s*([0-9A-Z]{15})/i)}`,
      `Total: ${grab(/(?:grand\s*total|total\s*amount|amount\s*due|total)\s*[:\-]?\s*((?:Rs\.?|₹|\$)?\s*[0-9,]+\.[0-9]{2})/i)}`,
      "",
      "--- Extracted text ---",
      docText.slice(0, 4000),
    ].join("\n");
  }
  if (tool === "summarize-pdf" || tool === "ask-pdf") {
    const head = lines.slice(0, 25).join("\n");
    return `AI service is unavailable right now. Here is an extractive summary (opening lines of the document) instead of an AI summary:\n\n${head}`;
  }
  return `AI service is unavailable right now, so this could not be generated. Extracted document text follows:\n\n${docText.slice(0, 4000)}`;
}

// --- stamping engines (Unicode-safe) ----------------------------------------
async function stampAllPages(
  buffer: Buffer,
  draw: (page: any, idx: number, total: number, font: any, fontBold: any) => void,
  sampleText: string
): Promise<Uint8Array> {
  const doc = await loadPdf(buffer);
  const font = await embedTextFont(doc, sampleText, false);
  const fontBold = await embedTextFont(doc, sampleText, true);
  const pages = doc.getPages();
  pages.forEach((page, idx) => draw(page, idx, pages.length, font, fontBold));
  return doc.save();
}

function parsePages(input: string, total: number): number[] {
  if (!input || input.trim() === "1-") return Array.from({ length: total }, (_, i) => i);
  const out: number[] = [];
  for (const part of input.split(",")) {
    const [a, b] = part.trim().split("-").map((n) => Number.parseInt(n, 10));
    if (isNaN(a)) continue;
    const end = !isNaN(b) ? b : a;
    for (let n = a; n <= end; n++) if (n >= 1 && n <= total) out.push(n - 1);
  }
  return out;
}

async function pageOperation(tool: string, buffer: Buffer, pages: string, pagesStateStr?: string): Promise<Uint8Array> {
  const doc = await loadPdf(buffer);
  const total = doc.getPageCount();
  let stateArr: any[] = [];
  try { if (pagesStateStr) stateArr = JSON.parse(pagesStateStr); } catch {}
  const selected = Array.isArray(stateArr)
    ? stateArr.map((p, i) => (p.selected && i < total ? i : -1)).filter((i) => i >= 0) : [];
  const splitPoints = Array.isArray(stateArr)
    ? stateArr.map((p, i) => (p.isSplitPoint && i < total ? i : -1)).filter((i) => i >= 0) : [];
  const build = async (indices: number[]) => {
    const d = await PDFDocument.create();
    (await d.copyPages(doc, indices.length ? indices : [0])).forEach((p) => d.addPage(p));
    return d.save();
  };
  switch (tool) {
    case "delete-pages": {
      const del = selected.length ? selected : parsePages(pages, total);
      const keep = Array.from({ length: total }, (_, i) => i).filter((i) => !del.includes(i));
      if (!keep.length) throw new ToolError("You selected every page — at least one page must remain.");
      return build(keep);
    }
    case "extract-pages":
      return build(selected.length ? selected : parsePages(pages, total));
    case "split-pdf":
      return build(splitPoints.length ? splitPoints : parsePages(pages, total));
    case "duplicate-pages": {
      const dup = selected.length ? selected : parsePages(pages, total);
      return build([...doc.getPageIndices(), ...dup]);
    }
    case "add-blank-page": {
      const size = doc.getPage(0).getSize();
      doc.addPage([size.width, size.height]);
      return doc.save();
    }
    case "reorder-pages": {
      let order: number[] = [];
      if (Array.isArray(stateArr) && stateArr.length === total) {
        order = stateArr.map((p) => (typeof p.pageNumber === "number" ? p.pageNumber - 1 : -1))
          .filter((i) => i >= 0 && i < total);
      }
      if (order.length !== total || new Set(order).size !== total) {
        order = pages && pages !== "1-" ? parsePages(pages, total)
          : Array.from({ length: total }, (_, i) => total - 1 - i);
      }
      return build(order);
    }
    default:
      return doc.save();
  }
}

// Real PDF outline (bookmark) pointing at page 1.
async function addBookmark(buffer: Buffer, title: string): Promise<Uint8Array> {
  const doc = await loadPdf(buffer);
  const pageRef = doc.getPage(0).ref;
  const outlinesRef = doc.context.nextRef();
  const itemRef = doc.context.nextRef();
  const item = PDFDict.withContext(doc.context);
  item.set(PDFName.of("Title"), PDFString.of(sanitizeText(title || "Bookmarked Document")));
  item.set(PDFName.of("Parent"), outlinesRef);
  item.set(PDFName.of("Dest"), doc.context.obj([pageRef, PDFName.of("XYZ"), PDFNumber.of(0), PDFNumber.of(doc.getPage(0).getSize().height), null]));
  doc.context.assign(itemRef, item);
  const outlines = PDFDict.withContext(doc.context);
  outlines.set(PDFName.of("Type"), PDFName.of("Outlines"));
  outlines.set(PDFName.of("First"), itemRef);
  outlines.set(PDFName.of("Last"), itemRef);
  outlines.set(PDFName.of("Count"), PDFNumber.of(1));
  doc.context.assign(outlinesRef, outlines);
  doc.catalog.set(PDFName.of("Outlines"), outlinesRef);
  doc.catalog.set(PDFName.of("PageMode"), PDFName.of("UseOutlines"));
  return doc.save();
}

async function protectPdf(buffer: Buffer, userPass: string): Promise<Uint8Array> {
  if (!userPass) throw new ToolError("Enter a password to protect this PDF.");
  await loadPdf(buffer);
  const muhammara = await import("muhammara");
  const Recipe = (muhammara.default as any)?.Recipe || (muhammara as any).Recipe;
  const id = `pdf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const tmpIn = path.join(os.tmpdir(), `${id}_in.pdf`);
  const tmpOut = path.join(os.tmpdir(), `${id}_out.pdf`);
  try {
    fs.writeFileSync(tmpIn, buffer);
    const recipe = new Recipe(tmpIn, tmpOut);
    recipe.encrypt({ userPassword: userPass, ownerPassword: userPass + "_owner", userProtectionFlag: 4 });
    recipe.endPDF();
    return new Uint8Array(fs.readFileSync(tmpOut));
  } finally {
    for (const f of [tmpIn, tmpOut]) { try { fs.unlinkSync(f); } catch {} }
  }
}

async function unlockPdf(buffer: Buffer, password: string): Promise<Uint8Array> {
  // @cantoo/pdf-lib fork implements real decryption (pdf-lib cannot).
  const { PDFDocument: CantooDoc } = await import("@cantoo/pdf-lib");
  try {
    const doc = await CantooDoc.load(buffer, { password: password || undefined } as any);
    if (doc.getPageCount() > MAX_PAGES) throw new ToolError(`Page limit is ${MAX_PAGES}.`, 413);
    return doc.save();
  } catch (err: any) {
    if (err instanceof ToolError) throw err;
    if (/password/i.test(err.message || "")) {
      throw new ToolError(password
        ? "Incorrect password for this PDF."
        : "This PDF is password-protected — enter its password to unlock it.");
    }
    throw new ToolError("This PDF could not be unlocked. It may be corrupt.");
  }
}

// Generators using only the user's own inputs — no fabricated content.
async function invoicePdf(opts: Record<string, string>): Promise<Uint8Array> {
  const business = opts.fullName || "Your Business Name";
  const amount = parseFloat(opts.amount || "");
  const lines = [
    `From: ${business}`,
    opts.email ? `Email: ${opts.email}` : "",
    opts.gstin ? `GSTIN: ${opts.gstin}` : "GSTIN: ____________________",
    "",
    `Billed to: ${opts.buyerName || "____________________"}`,
    `Invoice date: ${new Date().toISOString().slice(0, 10)}`,
    "",
    `Item: ${opts.itemDescription || opts.title || "____________________"}`,
  ];
  if (!isNaN(amount) && amount > 0) {
    const gst = amount * 0.18;
    lines.push(
      `Amount (before GST): Rs. ${amount.toFixed(2)}`,
      `GST @18% (CGST 9% + SGST 9%): Rs. ${gst.toFixed(2)}`,
      `Total: Rs. ${(amount + gst).toFixed(2)}`
    );
  } else {
    lines.push("Amount: ____________________", "GST: ____________________", "Total: ____________________");
  }
  lines.push("", "Template generated by WeLovePDF — fill in and verify all details before issuing.");
  return makePdfFromText("TAX INVOICE / GST चालान", lines.filter(Boolean).join("\n"));
}

async function resumePdf(opts: Record<string, string>): Promise<Uint8Array> {
  const name = opts.fullName || "Your Name";
  const body = [
    opts.title || "Your Professional Title",
    opts.email || "your@email.com",
    "",
    "PROFESSIONAL SUMMARY",
    opts.text || "[Write 2-3 lines about your experience and strengths here.]",
    "",
    "SKILLS",
    "[List your key skills here.]",
    "",
    "EXPERIENCE",
    "[Your role, company, dates and achievements here.]",
    "",
    "EDUCATION",
    "[Your qualification, institution and year here.]",
  ].join("\n");
  return makePdfFromText(name, body);
}

function textToWordRtf(title: string, text: string): Buffer {
  const esc = (s: string) => s.split("").map((ch) => {
    const code = ch.codePointAt(0)!;
    if (ch === "\\" || ch === "{" || ch === "}") return "\\" + ch;
    return code > 127 ? `\\u${code > 32767 ? code - 65536 : code}?` : ch;
  }).join("");
  let rtf = "{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0 Arial;}}\\pard\\b\\fs32 " + esc(title) + "\\par\\b0\\fs22\\par ";
  for (const p of text.split("\n").map((x) => x.trim()).filter(Boolean)) {
    rtf += "\\pard\\sa200\\f0 " + esc(p) + "\\par ";
  }
  return Buffer.from(rtf + "}", "utf-8");
}

async function pdfToPowerpoint(buffer: Buffer): Promise<Uint8Array> {
  const pptxgenModule = await import("pptxgenjs");
  const pptxgen = (pptxgenModule as any).default || pptxgenModule;
  const pres = new pptxgen();
  pres.layout = "LAYOUT_16x9";
  const pages = await extractPages(buffer).catch(() => []);
  const texts = pages.map((p) => pageLines(p).join("\n")).filter(Boolean);
  if (!texts.length) {
    throw new ToolError("This PDF has no extractable text (scanned PDFs cannot be converted to slides).");
  }
  texts.forEach((txt, idx) => {
    const slide = pres.addSlide();
    slide.background = { color: "FFFFFF" };
    const lines = txt.split("\n");
    slide.addText(lines[0].slice(0, 90) || `Slide ${idx + 1}`, {
      x: 0.8, y: 0.6, w: 11.5, h: 0.8, fontSize: 22, bold: true, color: "1E293B",
    });
    slide.addText(lines.slice(1).join("\n").slice(0, 1500), {
      x: 0.8, y: 1.6, w: 11.5, h: 4.8, fontSize: 14, color: "475569",
    });
  });
  return new Uint8Array(await pres.write({ outputType: "nodebuffer" }));
}

// ============================================================================
// MAIN POST ROUTE HANDLER
// ============================================================================
export async function POST(req: NextRequest, { params }: { params: { tool: string } }) {
  try {
    const tool = params.tool;
    if (!KNOWN_TOOLS.has(tool)) {
      return NextResponse.json({ ok: false, error: "Unknown tool." }, { status: 404 });
    }
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
      || req.headers.get("x-real-ip") || "127.0.0.1";
    if (process.env.NODE_ENV !== "test" && isRateLimited(ip)) {
      return NextResponse.json(
        { ok: false, error: "Too many requests. Please try again in a minute." },
        { status: 429 }
      );
    }

    const formData = await req.formData();
    const files = formData.getAll("files") as File[];
    const get = (k: string) => (formData.get(k) as string) || "";
    const text = get("text");
    const quality = parseFloat(get("quality") || "70");
    const crop = {
      left: parseFloat(get("cropLeft") || "0"), right: parseFloat(get("cropRight") || "0"),
      top: parseFloat(get("cropTop") || "0"), bottom: parseFloat(get("cropBottom") || "0"),
    };
    const pagesRange = get("pages") || "1-";
    const password = get("password");
    const pagesState = get("pagesState");
    const targetKB = parseFloat(get("targetKB") || get("splitSizeKB") || "") || undefined;

    const isGenerator = [
      "text-to-pdf", "markdown-to-pdf", "html-to-pdf", "hindi-invoice-generator",
      "pdf-to-qr", "resume-to-pdf",
    ].includes(tool);
    if (files.length === 0 && !isGenerator) {
      throw new ToolError("No files uploaded.");
    }
    if (files.length > MAX_FILES) {
      throw new ToolError(`Too many files: ${files.length}. The limit is ${MAX_FILES} files.`, 413);
    }
    let totalBytes = 0;
    for (const f of files) {
      totalBytes += f.size;
      if (f.size > MAX_FILE_BYTES) {
        throw new ToolError(`File "${f.name}" exceeds the 50 MB limit.`, 413);
      }
    }
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new ToolError("Total upload size exceeds the 50 MB limit.", 413);
    }
    const buffers = await Promise.all(files.map(async (f) => ({
      name: f.name, buffer: Buffer.from(await f.arrayBuffer()),
    })));
    const first = buffers[0]?.buffer;

    const imageTools = ["jpg-to-pdf", "png-to-pdf", "image-to-pdf"];
    const officeTools: Record<string, "docx" | "xlsx" | "pptx"> = {
      "word-to-pdf": "docx", "excel-to-pdf": "xlsx", "powerpoint-to-pdf": "pptx",
    };
    if (imageTools.includes(tool)) validate(buffers, "image");
    else if (tool in officeTools) validate(buffers, "office");
    else if (!isGenerator && buffers.length) validate(buffers, "pdf");

    const pdfOut = (output: Uint8Array, filename = `${tool}.pdf`, type = "application/pdf") =>
      new NextResponse(output as any, {
        status: 200,
        headers: { "Content-Type": type, "Content-Disposition": `attachment; filename="${filename}"` },
      });
    const textOut = (body: string, filename: string, type = "text/plain; charset=utf-8") =>
      new NextResponse(body, {
        status: 200,
        headers: { "Content-Type": type, "Content-Disposition": `attachment; filename="${filename}"` },
      });

    // --- text extraction ----------------------------------------------------
    if (["pdf-to-text", "pdf-to-markdown", "pdf-to-html", "pdf-to-csv", "pdf-to-excel", "pdf-to-word"].includes(tool)) {
      await loadPdf(first);
      const raw = await extractPdfText(first);
      if (!raw) {
        throw new ToolError("No extractable text found — this looks like a scanned PDF. OCR is required for scanned documents.");
      }
      if (tool === "pdf-to-text") return textOut(raw, "extracted-text.txt");
      if (tool === "pdf-to-markdown") {
        const md = `# Document Export\n\n` + raw.split("\n")
          .map((l) => l.startsWith("--- Page") ? `\n## ${l.replace(/---/g, "").trim()}\n` : l).join("\n");
        return textOut(md, "extracted-document.md", "text/markdown; charset=utf-8");
      }
      if (tool === "pdf-to-html") {
        const body = raw.split("\n").map((l) =>
          l.startsWith("--- Page")
            ? `<h2>${escapeHtml(l.replace(/---/g, "").trim())}</h2>`
            : l.trim() ? `<p>${escapeHtml(l)}</p>` : "").join("\n");
        return textOut(
          `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Exported Document</title></head><body style="font-family:system-ui;max-width:800px;margin:2rem auto;line-height:1.6"><h1>Extracted Document</h1>${body}</body></html>`,
          "extracted-page.html", "text/html; charset=utf-8");
      }
      if (tool === "pdf-to-word") {
        return pdfOut(textToWordRtf("Converted Document", raw), "converted-document.doc", "application/msword");
      }
      const csv = raw.split("\n").filter((l) => !l.startsWith("--- Page"))
        .map((line) => line.split(/\s{2,}|\t/).map((c) => `"${c.replace(/"/g, '""')}"`).join(","))
        .join("\n");
      return textOut(csv, tool === "pdf-to-excel" ? "converted-sheet.csv" : "converted-data.csv",
        "text/csv; charset=utf-8");
    }
    if (tool === "pdf-to-powerpoint") { await loadPdf(first); return pdfOut(await pdfToPowerpoint(first), "converted-presentation.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"); }
    if (tool === "extract-pdf-images") {
      await loadPdf(first);
      return pdfOut(await extractImagesZip(first), "extracted-images.zip", "application/zip");
    }

    // --- AI tools -------------------------------------------------------------
    if (["ask-pdf", "summarize-pdf", "translate-pdf", "quiz-from-pdf", "invoice-extractor"].includes(tool)) {
      await loadPdf(first);
      const prompts: Record<string, string> = {
        "ask-pdf": `Answer the following question about this PDF document: ${text || "Summarize main points"}`,
        "summarize-pdf": "Summarize this PDF in a detailed report including key highlights, bullet points, and an executive summary.",
        "translate-pdf": `Translate this PDF text into ${text || "Hindi"} completely while preserving structure.`,
        "quiz-from-pdf": "Generate a multiple-choice quiz from this PDF document with 5 questions, options, and answer key.",
        "invoice-extractor": "Extract all structured information from this invoice PDF (Invoice Number, Date, Vendor, Line Items, Taxes, Totals).",
      };
      const aiResponse = await callGemini(tool, first, prompts[tool], text);
      if (tool === "ask-pdf") return textOut(aiResponse, "answer.txt");
      return pdfOut(await makePdfFromText(`${tool.replace(/-/g, " ").toUpperCase()} REPORT`, aiResponse));
    }

    // --- generators -----------------------------------------------------------
    if (tool === "hindi-invoice-generator") {
      return pdfOut(await invoicePdf({
        fullName: get("fullName"), email: get("email"), title: get("title"),
        amount: get("amount"), gstin: get("gstin"), buyerName: get("buyerName"),
        itemDescription: get("itemDescription"),
      }));
    }
    if (tool === "resume-to-pdf") {
      return pdfOut(await resumePdf({
        fullName: get("fullName"), email: get("email"), title: get("title"), text,
      }));
    }
    if (tool === "pdf-to-qr") {
      const target = get("qrUrl") || text;
      if (!target) throw new ToolError("Enter a URL or text to encode in the QR code.");
      return pdfOut(await qrPdf(target));
    }
    if (["text-to-pdf", "markdown-to-pdf", "html-to-pdf"].includes(tool)) {
      if (!text.trim()) throw new ToolError("Enter some text first.");
      let body = text;
      if (tool === "html-to-pdf") body = text.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n\n").replace(/<[^>]*>/g, "");
      if (tool === "markdown-to-pdf") {
        body = text.replace(/^#{1,6}\s+/gm, "").replace(/\*\*([^*]+)\*\*/g, "$1")
          .replace(/\*([^*]+)\*/g, "$1").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
      }
      return pdfOut(await makePdfFromText(tool.replace(/-/g, " ").toUpperCase(), body));
    }
    if (tool === "url-to-pdf") {
      throw new ToolError("URL to PDF is not available yet — it cannot fetch web pages. Use Text/HTML to PDF instead.", 501);
    }

    // --- office / image conversion ---------------------------------------------
    if (tool in officeTools) {
      const kind = officeTools[tool];
      let body: string;
      if (tool === "excel-to-pdf" && !isZip(first) && !isOle(first)) {
        body = first.toString("utf-8"); // CSV upload
      } else {
        body = await officeToText(first, kind);
      }
      if (!body.trim()) throw new ToolError("No readable text content found in this document.");
      const title = buffers[0].name.replace(/\.[^.]+$/, "") || "Document";
      return pdfOut(await makePdfFromText(title, body));
    }
    if (imageTools.includes(tool)) return pdfOut(await imageToPdfReal(buffers));

    // --- honest not-yet-available (previously fake/blank/identical output) -----
    if (["pdf-to-jpg", "pdf-to-png", "pdf-to-long-image"].includes(tool)) {
      // Scanned PDFs: the page image can be extracted for real.
      await loadPdf(first);
      try {
        const zipBytes = await extractImagesZip(first);
        const JSZip = (await import("jszip")).default;
        const zip = await JSZip.loadAsync(zipBytes);
        const names = Object.keys(zip.files).sort();
        const sharp = (await import("sharp")).default;
        if (tool === "pdf-to-long-image" && names.length > 1) {
          const imgs = await Promise.all(names.map(async (n) => {
            const b = await zip.file(n)!.async("nodebuffer");
            const meta = await sharp(b).metadata();
            return { b, w: meta.width || 800, h: meta.height || 1000 };
          }));
          const width = Math.min(1200, Math.max(...imgs.map((i) => i.w)));
          const scaled = await Promise.all(imgs.map(async (i) => {
            const data = await sharp(i.b).resize({ width }).png().toBuffer();
            const meta = await sharp(data).metadata();
            return { data, h: meta.height || 0 };
          }));
          const totalH = scaled.reduce((a, i) => a + i.h, 0);
          let top = 0;
          const composite = scaled.map((i) => ({ input: i.data, top: (top += i.h) - i.h, left: 0 }));
          const out = await sharp({ create: { width, height: totalH, channels: 3, background: "#ffffff" } })
            .composite(composite).png().toBuffer();
          return pdfOut(new Uint8Array(out), "combined-pages.png", "image/png");
        }
        const firstImg = await zip.file(names[0])!.async("nodebuffer");
        const format = tool === "pdf-to-jpg" ? "jpeg" : "png";
        const out = await sharp(firstImg)[format]().toBuffer();
        return pdfOut(new Uint8Array(out), `converted-page.${format === "jpeg" ? "jpg" : "png"}`, `image/${format}`);
      } catch (err: any) {
        if (err instanceof ToolError) throw err;
        throw new ToolError("This PDF has no embedded page image to extract (text/vector PDFs need a page renderer, which is not available yet). Try Extract PDF Images for embedded photos.", 501);
      }
    }
    if (["deskew-scan", "auto-enhance-scan", "remove-background", "invert-colors", "pdf-reader", "search-in-pdf", "pdf-to-pdfa"].includes(tool)) {
      throw new ToolError(`"${tool}" is not available yet — we would rather say so than return an unchanged or fake file.`, 501);
    }
    if (tool === "ocr-pdf") {
      await loadPdf(first);
      const existing = await extractPdfText(first);
      if (existing) {
        return pdfOut(await makePdfFromText("EXTRACTED TEXT (PDF already has a text layer)", existing));
      }
      throw new ToolError("OCR for scanned PDFs is not available yet on the server. This PDF has no text layer to extract.", 501);
    }

    // --- document operations -----------------------------------------------------
    let output: Uint8Array;
    if (tool === "merge-pdf") {
      if (buffers.length < 2) throw new ToolError("Upload at least two PDFs to merge.");
      const merged = await PDFDocument.create();
      for (const b of buffers) {
        const doc = await loadPdf(b.buffer);
        (await merged.copyPages(doc, doc.getPageIndices())).forEach((p) => merged.addPage(p));
      }
      output = await merged.save();
    } else if (tool === "compare-pdf") {
      if (buffers.length < 2) throw new ToolError("Upload two PDFs to compare.");
      await loadPdf(buffers[0].buffer); await loadPdf(buffers[1].buffer);
      output = await comparePdfs(buffers[0].buffer, buffers[1].buffer);
    } else if (["split-pdf", "extract-pages", "delete-pages", "duplicate-pages", "add-blank-page", "reorder-pages"].includes(tool)) {
      output = await pageOperation(tool, first, pagesRange, pagesState);
    } else if (tool === "rotate-pdf") {
      const doc = await loadPdf(first);
      let stateArr: any[] = [];
      try { if (pagesState) stateArr = JSON.parse(pagesState); } catch {}
      const anyRotation = stateArr.some((p) => p?.rotation);
      doc.getPages().forEach((page, idx) => {
        const rot = anyRotation && typeof stateArr[idx]?.rotation === "number"
          ? stateArr[idx].rotation : 90;
        page.setRotation(degrees((page.getRotation().angle + rot) % 360));
      });
      output = await doc.save();
    } else if (tool === "crop-pdf") {
      const doc = await loadPdf(first);
      for (const page of doc.getPages()) {
        const { width, height } = page.getSize();
        page.setCropBox(
          (crop.left / 100) * width, (crop.bottom / 100) * height,
          Math.max(10, width - ((crop.left + crop.right) / 100) * width),
          Math.max(10, height - ((crop.top + crop.bottom) / 100) * height));
      }
      output = await doc.save();
    } else if (tool === "page-numbers") {
      const position = get("position") || get("watermarkPos") || "bottom-center";
      output = await stampAllPages(first, (page, idx, total, font) => {
        const { width, height } = page.getSize();
        const label = `Page ${idx + 1} of ${total}`;
        const tw = font.widthOfTextAtSize(label, 10);
        const x = position.includes("left") ? 40
          : position.includes("right") ? width - tw - 40 : (width - tw) / 2;
        const y = position.startsWith("top") ? height - 25 : 20;
        page.drawText(label, { x, y, size: 10, font, color: rgb(0.3, 0.3, 0.3) });
      }, "Page");
    } else if (tool === "watermark-pdf") {
      const wm = sanitizeText(get("watermarkText") || text || "CONFIDENTIAL");
      const opacity = Math.max(0.05, Math.min(1, (parseFloat(get("watermarkOpacity") || "40")) / 100));
      output = await stampAllPages(first, (page, _i, _t, _f, fontBold) => {
        const { width, height } = page.getSize();
        let size = Math.min(width, height) * 0.06;
        let tw = fontBold.widthOfTextAtSize(wm, size);
        const maxW = Math.min(width, height) * 0.7;
        if (tw > maxW) { size *= maxW / tw; tw = fontBold.widthOfTextAtSize(wm, size); }
        const c = Math.cos(Math.PI / 4), s = Math.sin(Math.PI / 4);
        page.drawText(wm, {
          x: Math.max(20, width / 2 - (tw * c) / 2),
          y: Math.max(20, height / 2 - (tw * s) / 2),
          size, font: fontBold, color: rgb(0.8, 0.2, 0.2),
          rotate: degrees(45), opacity,
        });
      }, wm);
    } else if (tool === "header-footer") {
      const header = sanitizeText(get("headerText") || text);
      const footer = sanitizeText(get("footerText"));
      output = await stampAllPages(first, (page, idx, total, font) => {
        const { height } = page.getSize();
        if (header) page.drawText(header, { x: 40, y: height - 28, size: 9, font, color: rgb(0.35, 0.35, 0.35) });
        const foot = footer
          ? footer.replace("{page}", String(idx + 1)).replace("{total}", String(total))
          : `Page ${idx + 1} of ${total}`;
        page.drawText(foot, { x: 40, y: 20, size: 9, font, color: rgb(0.35, 0.35, 0.35) });
      }, header + footer);
    } else if (tool === "metadata-editor") {
      const doc = await loadPdf(first);
      const metaTitle = get("metaTitle") || get("title");
      const metaAuthor = get("metaAuthor") || get("fullName");
      if (metaTitle) doc.setTitle(metaTitle);
      if (metaAuthor) doc.setAuthor(metaAuthor);
      if (get("metaSubject")) doc.setSubject(get("metaSubject"));
      if (get("metaKeywords")) doc.setKeywords(get("metaKeywords").split(",").map((s) => s.trim()));
      doc.setModificationDate(new Date());
      output = await doc.save();
    } else if (tool === "flatten-pdf" || tool === "flatten-pdf-form") {
      const doc = await loadPdf(first);
      try { doc.getForm().flatten(); } catch {}
      output = await doc.save();
    } else if (tool === "annotate-pdf") {
      const note = sanitizeText(get("annotationText") || text || "Note");
      let done = false;
      output = await stampAllPages(first, (page, idx, _t, _f, fontBold) => {
        if (idx !== 0 || done) return; done = true;
        const { width, height } = page.getSize();
        const lines = wrapText(note, fontBold, 11, Math.min(width - 100, 300));
        const boxH = 24 + lines.length * 15;
        page.drawRectangle({
          x: 40, y: height - 40 - boxH, width: Math.min(width - 80, 320), height: boxH,
          color: rgb(1, 0.95, 0.7), borderColor: rgb(0.9, 0.6, 0.1), borderWidth: 1, opacity: 0.95,
        });
        lines.forEach((line, i) => page.drawText(line, {
          x: 50, y: height - 62 - i * 15, size: 11, font: fontBold, color: rgb(0.2, 0.2, 0.2),
        }));
      }, note);
    } else if (tool === "bates-numbering") {
      const prefix = sanitizeText(get("batesPrefix") || "BATES-");
      const start = parseInt(get("startNumber") || "1", 10) || 1;
      output = await stampAllPages(first, (page, idx, _t, font) => {
        const { width } = page.getSize();
        const label = `${prefix}${String(start + idx).padStart(6, "0")}`;
        page.drawText(label, {
          x: width - font.widthOfTextAtSize(label, 10) - 40, y: 22,
          size: 10, font, color: rgb(0.1, 0.1, 0.1),
        });
      }, prefix);
    } else if (tool === "remove-hidden-data") {
      const doc = await loadPdf(first);
      doc.setTitle(""); doc.setAuthor(""); doc.setSubject(""); doc.setKeywords([]);
      doc.setProducer("WeLovePDF Sanitizer"); doc.setCreator("");
      for (const key of ["Metadata", "PieceInfo", "OCProperties", "Names", "OpenAction", "AA"]) {
        if (doc.catalog.has(PDFName.of(key))) doc.catalog.delete(PDFName.of(key));
      }
      output = await doc.save({ useObjectStreams: true });
    } else if (tool === "sign-pdf") {
      const signer = sanitizeText(get("signatureText") || text || get("fullName") || "Signer");
      const signerTitle = sanitizeText(get("signerTitle") || "Signer");
      const doc = await loadPdf(first);
      const font = await embedTextFont(doc, signer + signerTitle, false);
      const fontBold = await embedTextFont(doc, signer, true);
      const last = doc.getPage(doc.getPageCount() - 1);
      const { width } = last.getSize();
      const boxW = 230, boxH = 65, x = width - boxW - 35, y = 35;
      last.drawRectangle({ x, y, width: boxW, height: boxH, color: rgb(0.98, 0.98, 0.99), borderColor: rgb(0.91, 0.47, 0.16), borderWidth: 1.5 });
      last.drawText("SIGNED (visual stamp only)", { x: x + 12, y: y + 46, size: 8.5, font: fontBold, color: rgb(0.91, 0.47, 0.16) });
      last.drawText(signer, { x: x + 12, y: y + 30, size: 12, font: fontBold, color: rgb(0.12, 0.15, 0.2) });
      const now = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";
      last.drawText(`${signerTitle} · ${now}`, { x: x + 12, y: y + 14, size: 7.5, font, color: rgb(0.4, 0.45, 0.5) });
      output = await doc.save();
    } else if (tool === "redact-pdf" || tool === "redact-pdf-blackout") {
      await loadPdf(first);
      output = await redactPdfReal(first, get("redactQuery") || text, crop);
    } else if (tool === "add-page-margins") {
      const doc = await loadPdf(first);
      for (const p of doc.getPages()) {
        const { width, height } = p.getSize();
        p.setSize(width + 72, height + 72);
        p.translateContent(36, 36);
      }
      output = await doc.save();
    } else if (tool === "booklet-pdf") {
      await loadPdf(first);
      output = await bookletPdf(first);
    } else if (tool === "split-pdf-by-size") {
      await loadPdf(first);
      const zip = await splitBySizeZip(first, targetKB || 1024);
      return pdfOut(zip, "split-parts.zip", "application/zip");
    } else if (tool === "protect-pdf") {
      output = await protectPdf(first, password);
    } else if (tool === "unlock-pdf") {
      output = await unlockPdf(first, password);
    } else if (tool.startsWith("compress-pdf")) {
      await loadPdf(first);
      const slugTarget = tool.match(/to-(\d+)kb/)?.[1];
      const target = targetKB || (slugTarget ? parseInt(slugTarget, 10)
        : tool === "compress-pdf-for-ssc-upsc" ? 100 : undefined);
      output = await compressPdfReal(first, quality, target);
    } else if (tool === "grayscale-pdf") {
      await loadPdf(first);
      output = await grayscalePdfReal(first);
    } else if (tool === "repair-pdf") {
      // Rebuild by copying pages into a fresh document (drops broken xref/objects).
      let doc: PDFDocument;
      try { doc = await PDFDocument.load(first, { ignoreEncryption: true }); }
      catch { throw new ToolError("This PDF is too damaged to repair automatically."); }
      if (doc.isEncrypted) throw new ToolError("This PDF is password-protected. Unlock it first.");
      const rebuilt = await PDFDocument.create();
      (await rebuilt.copyPages(doc, doc.getPageIndices())).forEach((p) => rebuilt.addPage(p));
      output = await rebuilt.save();
    } else if (tool === "bookmark-editor") {
      output = await addBookmark(first, get("bookmarkTitle") || text);
    } else if (tool === "verify-signature") {
      output = await verifySignatureReport(first);
    } else if (tool === "accessibility-checker") {
      output = await accessibilityReport(first);
    } else {
      throw new ToolError(`"${tool}" is not available yet.`, 501);
    }
    return pdfOut(output);
  } catch (err: any) {
    if (err instanceof ToolError) {
      return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    }
    if (/^(Text .* was not found|No embedded images|Legacy \.|This file is not a valid|This \.\w+ has no|Neither PDF|Select an area|No readable|Split by size supports)/.test(err.message || "")) {
      return NextResponse.json({ ok: false, error: err.message }, { status: 400 });
    }
    console.error("API error:", err);
    // Never leak raw exception messages (paths, library internals) to users.
    return NextResponse.json(
      { ok: false, error: "Processing failed. The file may be corrupt, encrypted, or in an unsupported format." },
      { status: 400 }
    );
  }
}
