/**
 * 观测日志（三份 JSONL：ops / console / network）。
 *
 * 设计约束（docs/internal-api.md 第 5 节）：
 *  - **写入永不抛错**：观测不能把浏览器调用搞挂；任何 IO 失败吞掉并返回 false。
 *  - **体积有界**：ops/console 各 1MB、network 2MB，超限保留尾部一半（JSONL 半行只可能出现在
 *    崩溃时，读的时候跳过）。
 *  - **权限 0600**：console/network 里可能有 cookie、Authorization 头等敏感内容。
 *  - **读取只看尾部**：调用方是秒级轮询，三份文件合计最多 4MB，全量读+切分会让主线程每次卡十几毫秒。
 *  - **total 用增量计数**：{dev,ino,size,lines}，只读「上次大小 → 当前大小」这一段数换行。
 *  - **写入路径不每条 mkdir/stat**：目录与文件大小走模块级缓存，过期才回问真实值。
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { clipSafely } from '../../shared/text-truncate.mjs';

/** 三条流各自的文件名与体积上限。 */
export const LOG_KINDS = Object.freeze({
  ops: { file: 'ops.jsonl', maxBytes: 1 << 20 },
  console: { file: 'console.jsonl', maxBytes: 1 << 20 },
  network: { file: 'network.jsonl', maxBytes: 2 << 20 },
});

/** 首次读尾部取多少字节：单行几百字节量级，64KB 通常够几十条。 */
const TAIL_WINDOW_BYTES = 64 * 1024;
/** 尾部窗口回溯上限：条数特别多时最多回溯到这里，仍然不整文件读。 */
const TAIL_WINDOW_MAX_BYTES = 4 * 1024 * 1024;
/** 行数增量计数的读块大小。 */
const COUNT_CHUNK_BYTES = 256 * 1024;
/** 文件大小时效：缓存省掉每条日志一次 stat，但不能永久相信它（外部可能截断/追加）。 */
const SIZE_RECHECK_MS = 30_000;
/**
 * 单次读取的条数上限。
 * 调用方（工具/HTTP）可能传任意大的 lines；不设上限就等于允许「一次把整份日志拉进内存」，
 * 与「只读尾部窗口」的设计相悖。超出按上限夹取，不报错（读日志不该因为多要几条而失败）。
 */
export const MAX_READ_LINES = 200;

/** 每个文件上次已知大小：file → { size, at } */
const sizeCache = new Map();
/** 每个文件的行数计数：file → { dev, ino, size, lines } */
const countCache = new Map();
/** 已确保存在的日志目录（每条日志都 mkdir 是纯浪费）。 */
const ensuredDirs = new Set();

/** 取某个 kind 的日志文件路径；未知 kind 直接抛（配置错误要早暴露）。 */
export function logFileFor(root, kind) {
  const spec = LOG_KINDS[kind];
  if (!spec) throw new Error(`未知的观测日志类型：${kind}`);
  return join(root, spec.file);
}

const statOf = (file) => {
  try {
    return statSync(file);
  } catch {
    return null;
  }
};

function ensureDirOnce(dir) {
  if (ensuredDirs.has(dir)) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  ensuredDirs.add(dir);
}

function knownSize(file) {
  const cached = sizeCache.get(file);
  if (cached && Date.now() - cached.at < SIZE_RECHECK_MS) return cached.size;
  const stat = statOf(file);
  const size = stat ? stat.size : 0;
  sizeCache.set(file, { size, at: Date.now() });
  return size;
}

const setKnownSize = (file, size) => sizeCache.set(file, { size, at: Date.now() });

/** 数换行符（行数 = 换行符数；崩溃留下的半行不算一条）。 */
function countNewlines(buffer) {
  let lines = 0;
  for (let index = 0; index < buffer.length; index += 1) if (buffer[index] === 0x0a) lines += 1;
  return lines;
}

/** 读 [start, end) 区间。 */
function readRange(file, start, end) {
  const length = Math.max(0, end - start);
  if (length === 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  const fd = openSync(file, 'r');
  let filled = 0;
  try {
    while (filled < length) {
      const read = readSync(fd, buffer, filled, length - filled, start + filled);
      if (read <= 0) break;
      filled += read;
    }
  } finally {
    closeSync(fd);
  }
  return buffer.subarray(0, filled);
}

/** 全量数一遍行数：只在首次读或文件被整体重写（大小变小 / inode 变了）时走。 */
function recountLines(file, stat) {
  const chunk = Buffer.allocUnsafe(COUNT_CHUNK_BYTES);
  const fd = openSync(file, 'r');
  let lines = 0;
  let position = 0;
  try {
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, position);
      if (read <= 0) break;
      lines += countNewlines(chunk.subarray(0, read));
      position += read;
    }
  } finally {
    closeSync(fd);
  }
  countCache.set(file, { dev: stat.dev, ino: stat.ino, size: stat.size, lines });
  return lines;
}

/** 文件总行数：文件只追加，读增量段数换行即可。 */
function totalLines(file, stat) {
  const cached = countCache.get(file);
  const rewritten = !cached || cached.dev !== stat.dev || cached.ino !== stat.ino || stat.size < cached.size;
  if (rewritten) return recountLines(file, stat);
  if (stat.size === cached.size) return cached.lines;
  const lines = cached.lines + countNewlines(readRange(file, cached.size, stat.size));
  countCache.set(file, { dev: stat.dev, ino: stat.ino, size: stat.size, lines });
  return lines;
}

/** 超过上限保留尾部一半行（一次性重写，代价可接受：文件本就 ≤ 上限的两倍）。 */
function trim(file, maxBytes) {
  const size = knownSize(file);
  if (size <= maxBytes) return size;
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const keep = lines.slice(-Math.max(1, Math.floor(lines.length / 2)));
  const body = keep.length ? `${keep.join('\n')}\n` : '';
  writeFileSync(file, body, { mode: 0o600 });
  const next = Buffer.byteLength(body);
  setKnownSize(file, next);
  countCache.delete(file);
  return next;
}

/** 追加一条记录；返回是否写入成功（失败一律静默，观测不能影响主流程）。 */
export function appendEntry(kind, entry, { root, maxBytes } = {}) {
  try {
    if (!root) throw new Error('appendEntry 需要 root');
    const limit = maxBytes ?? LOG_KINDS[kind]?.maxBytes ?? 1 << 20;
    ensureDirOnce(root);
    const file = logFileFor(root, kind);
    const before = trim(file, limit);
    const line = `${JSON.stringify(entry)}\n`;
    appendFileSync(file, line, { mode: 0o600 });
    setKnownSize(file, before + Buffer.byteLength(line));
    return true;
  } catch {
    return false;
  }
}

/**
 * 读回最近 lines 条（按写入顺序，旧的在前面）+ 全量条数 total。
 * 从尾部按窗口取；窗口不够就翻倍回溯，最多到上限。非从头开始的窗口第一段可能是半行，直接丢掉。
 */
export function readEntries(kind, { root, lines = 50 } = {}) {
  const file = logFileFor(root, kind);
  const stat = statOf(file);
  if (!stat || stat.size === 0) {
    sizeCache.set(file, { size: 0, at: Date.now() });
    countCache.delete(file);
    return { file, total: 0, entries: [] };
  }
  const total = totalLines(file, stat);
  const wanted = Math.min(MAX_READ_LINES, Math.max(1, Math.floor(lines)));
  let window = TAIL_WINDOW_BYTES;
  for (;;) {
    const start = Math.max(0, stat.size - window);
    const buffer = readRange(file, start, stat.size);
    // 从中间开始读时定位到第一个换行之后，保证第一行是完整行。
    const body = start > 0 ? buffer.subarray(buffer.indexOf(0x0a) + 1) : buffer;
    const rows = body.toString('utf8').split('\n').filter(Boolean);
    const enough = rows.length >= wanted || start === 0 || window >= TAIL_WINDOW_MAX_BYTES;
    if (!enough) {
      window *= 2;
      continue;
    }
    const entries = [];
    for (const line of rows.slice(-wanted)) {
      try {
        entries.push(JSON.parse(line));
      } catch {
        /* 崩溃截断的半行：跳过 */
      }
    }
    setKnownSize(file, stat.size);
    return { file, total, entries };
  }
}

/**
 * 清理日志：保留尾部 keep 条（0 = 清空）。与写入路径相反，这里 IO 失败要如实抛出，
 * 因为它是用户/工具主动触发的操作，假装成功会让人以为清理生效。
 */
export function clearEntries(kind, { root, keep = 0 } = {}) {
  const file = logFileFor(root, kind);
  if (!existsSync(file)) return 0;
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const keepCount = Math.max(0, Math.floor(Number(keep)) || 0);
  const tail = keepCount > 0 ? lines.slice(-keepCount) : [];
  const body = tail.length ? `${tail.join('\n')}\n` : '';
  writeFileSync(file, body, { mode: 0o600 });
  setKnownSize(file, Buffer.byteLength(body));
  countCache.delete(file);
  return tail.length;
}

/**
 * 截断长文本用于落盘（console 文本、URL、错误原因等）。
 * 按**码点**截，避免把 emoji 的代理对切开（历史缺陷 F13：切开后落盘会变成半个字符）。
 */
export function clip(value, max = 300) {
  if (typeof value !== 'string') return value;
  return clipSafely(value, max);
}

/** 参数/结果这类可能含大对象的字段：序列化成一段被截断的文本。 */
export function clipJson(value, max = 300) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    text = '"<不可序列化>"';
  }
  if (text === undefined) text = 'null';
  // 序列化后的文本同样按码点截（emoji 在 JSON 里仍是代理对）
  return clipSafely(text, max);
}

/**
 * 面向 service 的门面：把 root 绑定进去，调用方不用每处都传。
 * @param {{root: string}} options
 */
export function createObserver({ root }) {
  return {
    kinds: Object.keys(LOG_KINDS),
    append: (kind, entry) => appendEntry(kind, entry, { root }),
    read: (kind, { lines = LOG_KINDS[kind] ? 40 : 40 } = {}) => readEntries(kind, { root, lines }),
    clear: (kind, { keep = 0 } = {}) => clearEntries(kind, { root, keep }),
    file: (kind) => logFileFor(root, kind),
  };
}
