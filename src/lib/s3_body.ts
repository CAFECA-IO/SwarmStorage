import { createHash } from 'crypto';
import { chunkSignature, type ISigningContext } from '@/lib/s3_sigv4';

/**
 * Info: (20261203 - Luphia)
 * S3 請求內容：
 * - 一般內容：x-amz-content-sha256 為 64 字元雜湊時，收完後比對 SHA-256
 * - aws-chunked (STREAMING-*)：解碼每個區塊；有簽章的區塊逐一驗證簽章鏈；結尾的 trailer (checksum) 略過
 */

export class S3BodyError extends Error {
  constructor(
    readonly code: 'SignatureDoesNotMatch' | 'IncompleteBody' | 'InvalidRequest',
    message: string
  ) {
    super(message);
  }
}

class StreamReader {
  private buffer = new Uint8Array(0);
  private done = false;

  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  private async fill(): Promise<boolean> {
    if (this.done) return false;
    const { done, value } = await this.reader.read();
    if (done) {
      this.done = true;
      return false;
    }
    const next = new Uint8Array(this.buffer.length + value.length);
    next.set(this.buffer);
    next.set(value, this.buffer.length);
    this.buffer = next;
    return true;
  }

  async readLine(maxLength = 4096): Promise<string | null> {
    for (;;) {
      const index = this.buffer.findIndex((b, i) => b === 13 && this.buffer[i + 1] === 10);
      if (index >= 0) {
        const line = Buffer.from(this.buffer.subarray(0, index)).toString('latin1');
        this.buffer = this.buffer.subarray(index + 2);
        return line;
      }
      if (this.buffer.length > maxLength) throw new S3BodyError('InvalidRequest', 'Malformed aws-chunked body');
      if (!(await this.fill())) return this.buffer.length ? Buffer.from(this.buffer).toString('latin1') : null;
    }
  }

  // Info: (20261203 - Luphia) 逐段讀出 n 個位元組 (不一次配置整個區塊以外的記憶體)
  async *readExact(n: number): AsyncGenerator<Uint8Array> {
    let remaining = n;
    while (remaining > 0) {
      if (this.buffer.length === 0 && !(await this.fill())) throw new S3BodyError('IncompleteBody', 'The request body ended early');
      const take = Math.min(remaining, this.buffer.length);
      yield this.buffer.slice(0, take);
      this.buffer = this.buffer.subarray(take);
      remaining -= take;
    }
  }
}

export interface IBodyOptions {
  // Info: (20261203 - Luphia) x-amz-content-sha256 的值
  payloadHash: string;
  // Info: (20261203 - Luphia) 有簽章的分段上傳需要簽章內容 (驗證區塊簽章)
  signing: ISigningContext | null;
}

export const isChunkedPayload = (payloadHash: string, contentEncoding: string | null) =>
  payloadHash.startsWith('STREAMING-') || (contentEncoding ?? '').split(',').some(e => e.trim() === 'aws-chunked');

/**
 * Info: (20261203 - Luphia)
 * 解碼後的內容 (依序產出位元組)；結束時檢查 SHA-256 (若有)。錯誤以 S3BodyError 拋出
 */
export async function* s3BodyIterable(body: ReadableStream<Uint8Array> | null, chunked: boolean, options: IBodyOptions): AsyncGenerator<Uint8Array> {
  if (!body) return;
  const reader = body.getReader();
  const expectSha = /^[0-9a-f]{64}$/i.test(options.payloadHash) ? options.payloadHash.toLowerCase() : null;
  const sha = expectSha ? createHash('sha256') : null;
  try {
    if (!chunked) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        sha?.update(value);
        yield value;
      }
      if (sha && expectSha && sha.digest('hex') !== expectSha) {
        throw new S3BodyError('SignatureDoesNotMatch', 'The provided x-amz-content-sha256 header does not match what was computed');
      }
      return;
    }

    const signed = options.payloadHash.startsWith('STREAMING-AWS4-HMAC-SHA256-PAYLOAD');
    if (signed && !options.signing) throw new S3BodyError('SignatureDoesNotMatch', 'Signed chunks need a signed request');
    const stream = new StreamReader(reader);
    let previous = options.signing?.seedSignature ?? '';
    for (;;) {
      const header = await stream.readLine();
      if (header === null) throw new S3BodyError('IncompleteBody', 'The request body ended early');
      const [sizeHex, ...extensions] = header.split(';');
      const size = parseInt(sizeHex.trim(), 16);
      if (!Number.isInteger(size) || size < 0) throw new S3BodyError('InvalidRequest', 'Malformed aws-chunked body');
      const sigExt = extensions.find(e => e.trim().startsWith('chunk-signature='));
      const given = sigExt ? sigExt.trim().slice('chunk-signature='.length) : null;

      const parts: Uint8Array[] = [];
      const chunkHash = signed ? createHash('sha256') : null;
      for await (const part of stream.readExact(size)) {
        chunkHash?.update(part);
        // Info: (20261203 - Luphia) 有簽章時先驗證整個區塊再交出內容；無簽章時直接交出
        if (signed) parts.push(part);
        else yield part;
      }
      if (signed && options.signing) {
        const data = parts.length === 1 ? parts[0] : Buffer.concat(parts);
        const expected = chunkSignature(options.signing, previous, data);
        if (!given || given.toLowerCase() !== expected) throw new S3BodyError('SignatureDoesNotMatch', 'A chunk signature does not match');
        previous = expected;
        for (const part of parts) yield part;
      }
      if (size === 0) break;
      const crlf = await stream.readLine();
      if (crlf !== '') throw new S3BodyError('InvalidRequest', 'Malformed aws-chunked body');
    }
    // Info: (20261203 - Luphia) trailer (例如 x-amz-checksum-crc32) 直到空行；只讀取不驗證
    for (let i = 0; i < 32; i++) {
      const line = await stream.readLine();
      if (line === null || line === '') break;
    }
  } finally {
    reader.releaseLock();
  }
}
