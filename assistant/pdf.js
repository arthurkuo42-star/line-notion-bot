// 把同一份函文的多個檔案（PDF＋照片）合併成一份 PDF，方便歸檔
const { PDFDocument } = require("pdf-lib");

const A4 = { w: 595.28, h: 841.89 };

// files：[{ buffer, mediaType }]
async function mergeToPdf(files) {
  if (files.length === 1 && files[0].mediaType === "application/pdf") return files[0].buffer;
  const out = await PDFDocument.create();
  for (const f of files) {
    if (f.mediaType === "application/pdf") {
      const src = await PDFDocument.load(f.buffer, { ignoreEncryption: true });
      const pages = await out.copyPages(src, src.getPageIndices());
      pages.forEach((p) => out.addPage(p));
      continue;
    }
    const img = f.mediaType === "image/png" ? await out.embedPng(f.buffer) : await out.embedJpg(f.buffer);
    // 照片縮放到 A4 內、置中
    const scale = Math.min(A4.w / img.width, A4.h / img.height, 1);
    const w = img.width * scale;
    const h = img.height * scale;
    const page = out.addPage([A4.w, A4.h]);
    page.drawImage(img, { x: (A4.w - w) / 2, y: (A4.h - h) / 2, width: w, height: h });
  }
  return Buffer.from(await out.save());
}

// 從檔頭判斷格式（LINE 照片一律是 JPEG，但檔案訊息可能是任何東西）
function sniffMediaType(buffer) {
  if (!buffer || buffer.length < 8) return null;
  if (buffer.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  return null;
}

module.exports = { mergeToPdf, sniffMediaType };
