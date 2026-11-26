const { parentPort } = require('worker_threads');
let sharp = null;
try { sharp = require('sharp'); } catch(e) {}

parentPort.on('message', async ({ id, jpegBuffer, maxEdge }) => {
  try {
    if (!sharp || !jpegBuffer) {
      parentPort.postMessage({ id, buffer: null });
      return;
    }
    const buf = Buffer.from(jpegBuffer);
    const meta = await sharp(buf).metadata();
    const longest = Math.max(meta.width || 0, meta.height || 0);
    if (longest <= maxEdge) {
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      parentPort.postMessage({ id, buffer: ab }, [ab]);
      return;
    }
    const resized = await sharp(buf)
      .resize({
        width:  meta.width >= meta.height ? maxEdge : undefined,
        height: meta.height > meta.width  ? maxEdge : undefined,
        fit: 'inside', withoutEnlargement: true, fastShrinkOn: true,
      })
      .jpeg({ quality: 75, progressive: false, mozjpeg: false })
      .toBuffer();
    const ab = resized.buffer.slice(resized.byteOffset, resized.byteOffset + resized.byteLength);
    parentPort.postMessage({ id, buffer: ab }, [ab]);
  } catch(e) {
    parentPort.postMessage({ id, buffer: null });
  }
});
