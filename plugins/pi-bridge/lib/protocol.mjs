/**
 * pi RPC 协议的分帧层。
 *
 * 规则（见 pi docs/rpc.md「Framing」）：
 * - 记录只按 LF（"\n"）切分；行尾容忍一个 "\r"（CRLF）。
 * - U+2028 / U+2029 是合法 JSON 字符串内容，**不能**当边界。
 *   因此不能用 Node 的 readline（它会在这两个字符上切分）。
 * - UTF-8 多字节字符可能跨 chunk，必须用 StringDecoder 拼接，不能逐 chunk 解码。
 */

import { StringDecoder } from 'node:string_decoder';

/** 单条记录超过该字节数视为协议异常，避免畸形/恶意流把内存吃满。 */
export const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;

export class FramingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FramingError';
    this.code = 'ERR_FRAMING';
  }
}

export class LineSplitter {
  /**
   * @param {{maxLineBytes?: number}} [opts]
   */
  constructor({ maxLineBytes = DEFAULT_MAX_LINE_BYTES } = {}) {
    this.maxLineBytes = maxLineBytes;
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    this.discarded = 0;
  }

  /**
   * 喂入一个 chunk，返回本次凑齐的完整行（不含换行符）。
   * @param {Buffer|string} chunk
   * @returns {string[]}
   */
  push(chunk) {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);

    const lines = [];
    let start = 0;
    for (;;) {
      const nl = this.buffer.indexOf('\n', start);
      if (nl === -1) break;
      let line = this.buffer.slice(start, nl);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      lines.push(line);
      start = nl + 1;
    }
    if (start > 0) this.buffer = this.buffer.slice(start);

    if (this.buffer.length > this.maxLineBytes) {
      const dropped = this.buffer.length;
      this.buffer = '';
      this.discarded += 1;
      throw new FramingError(`单条记录超过 ${this.maxLineBytes} 字节上限（丢弃 ${dropped} 字符）`);
    }
    return lines;
  }

  /** 流结束时取出残留的半行（正常协议不应出现，调用方决定是否忽略）。 */
  flush() {
    this.buffer += this.decoder.end();
    if (!this.buffer) return [];
    const rest = this.buffer.endsWith('\r') ? this.buffer.slice(0, -1) : this.buffer;
    this.buffer = '';
    return [rest];
  }
}

/** 把命令对象编码成一行 JSONL（LF 结尾）。 */
export function encodeRecord(record) {
  return `${JSON.stringify(record)}\n`;
}

/** 逐行解析 JSON，坏行交给 onError，不中断整个流。 */
export function parseRecord(line, onError) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch (e) {
    if (onError) onError(e, line);
    return null;
  }
}

/**
 * 读取一个可读流并按 LF 分帧，逐条回调解析后的记录。
 * 返回一个取消函数。
 *
 * @param {import('node:stream').Readable} stream
 * @param {{onRecord: (record: any) => void, onError?: (e: Error, line: string) => void, maxLineBytes?: number}} opts
 */
export function readJsonlStream(stream, { onRecord, onError, maxLineBytes } = {}) {
  const splitter = new LineSplitter({ maxLineBytes });
  const emitLine = (line) => {
    const rec = parseRecord(line, onError);
    if (rec !== null) onRecord(rec);
  };

  const onData = (chunk) => {
    let lines;
    try {
      lines = splitter.push(chunk);
    } catch (e) {
      onError?.(e, '');
      return;
    }
    for (const line of lines) emitLine(line);
  };
  const onEnd = () => {
    for (const line of splitter.flush()) emitLine(line);
  };

  stream.on('data', onData);
  stream.on('end', onEnd);
  return () => {
    stream.off('data', onData);
    stream.off('end', onEnd);
  };
}
