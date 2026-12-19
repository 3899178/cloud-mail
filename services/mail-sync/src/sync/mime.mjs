import { MailParser } from 'mailparser';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fail } from '../../../../shared/unified-mail/index.mjs';

async function* boundedAttachment(content, signal) {
  for await (const chunk of content) {
    if (!(chunk instanceof Uint8Array)) fail('INVALID_INPUT');
    // Decoder/async-iterator buffering can coalesce otherwise valid MIME lines.
    for (let offset = 0; offset < chunk.byteLength; offset += 65536) {
      signal?.throwIfAborted();
      yield chunk.subarray(offset, offset + 65536);
    }
  }
}

// Empty string means an explicit but ambiguous Reply-To. Only an absent
// header permits the caller to fall back to From.
function replyTarget(parser, headers) {
  const count = (parser.headerLines || []).filter(line => line.key === 'reply-to').length;
  if (!count && !headers?.has('reply-to')) return undefined;
  const entries = headers?.get('reply-to')?.value;
  const address = entries?.[0]?.address;
  if (count !== 1 || entries?.length !== 1 || typeof address !== 'string' ||
      Buffer.byteLength(address) > 320 || !/^[^\s<>@,;\x00]+@[^\s<>@,;\x00]+$/.test(address)) return '';
  return address;
}

export async function parseMime(source, { stage, signal }) {
  const parser = new MailParser({ skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
  let rawBytes = 0; let headers; let text = ''; let html = ''; const attachments = [];
  parser.on('headers', value => { headers = value; });
  const bounded = new Transform({ transform(chunk, encoding, done) {
    rawBytes += chunk.length;
    if (rawBytes > 36 * 1024 * 1024) { try { fail('PAYLOAD_TOO_LARGE'); } catch (e) { done(e); } }
    else done(null, chunk);
  } });
  const input = pipeline(source, bounded, parser, { signal });
  // The MIME decoder exposes a separate stream for each attachment. A failed
  // input pipeline can leave that stream waiting for a boundary forever.
  let activePart, inputError;
  input.catch(error => {
    inputError = error;
    activePart?.destroy();
  });
  try {
    for await (const part of parser) {
      if (part.type === 'attachment') {
        if (attachments.length >= 100) fail('PAYLOAD_TOO_LARGE');
        activePart = part.content;
        try {
          if (inputError) throw inputError;
          attachments.push({ filename: part.filename || 'attachment', contentType: part.contentType || 'application/octet-stream', staged: await stage(boundedAttachment(part.content, signal)) });
        } catch (error) {
          throw inputError || error;
        } finally {
          activePart = null;
          part.release();
        }
      } else if (part.type === 'text') {
        text = part.text || ''; html = part.html || '';
        if (Buffer.byteLength(text) > 2 * 1024 * 1024 || Buffer.byteLength(html) > 2 * 1024 * 1024) fail('PAYLOAD_TOO_LARGE');
      }
    }
    await input;
    return { replyTo: replyTarget(parser, headers), subject: headers?.get('subject') || '', from: headers?.get('from')?.text || '', text, html, attachments,
      async cleanup() { for (const attachment of attachments) await attachment.staged.cleanup(); } };
  } catch (error) { parser.destroy(); source.destroy?.(); await input.catch(() => {}); for (const attachment of attachments) await attachment.staged.cleanup(); throw error; }
}
