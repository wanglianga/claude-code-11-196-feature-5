/**
 * 巡展副本核验核心。
 *
 * 接收页只信任随题预置的公开核验材料：
 * - trust.json：总馆 ECDSA P-256 公钥（JWK），唯一的签认信任锚；
 * - copies.json：巡展副本批，每份为 { document, signature }，document 是待签的 JSON 字符串。
 *
 * 核验顺序（任一不过即不可采用）：
 * 1. 文档必须能解析为 { title, version, body, confirmed? }；
 * 2. 用总馆公钥对 document 原文做 ECDSA/SHA-256 验签——文档里自称的 confirmed
 *    字段没有任何签认效力，草稿/缺段/拼接件即使写着 confirmed:true 也过不了这一关；
 * 3. body 必须严格符合本站公开格式：仅白名单标签、零来稿属性、结构合法、非空。
 *
 * 计量口径（供 860×680 自动化核对）：
 * - verifiedBytes：实际送进 crypto.subtle.verify 的 document 字节，重开重验会再次累计；
 * - reVerifiedBytes：曾看过的副本因缓存淘汰重开时重新验签的字节；
 * - formatBytes：实际过公开格式校验的 body 字节；
 * - batchLoadedBytes / hiddenUnviewedBytes：整批已读入但未打开查看的副本字节；
 * - waits：每次给出完整判定的实测等待；cache.kept：当前保留的校验结果数。
 */

/** 文档内允许出现的字段；confirmed 仅作信息展示，不作为签认依据 */
export interface BulletinDocument {
  title: string;
  version: string;
  body: string;
  confirmed?: boolean;
}

export interface RawCopy {
  document: string;
  signature: string;
}

export type VerdictReason =
  | 'eligible'
  | 'document-unparseable'
  | 'signature-invalid'
  | 'format-nonpublic';

export interface FormatCheck {
  ok: boolean;
  /** 命中的不合规成因（人类可读，可多条） */
  reasons: string[];
  /** 合规时由应用新建的干净节点，不含任何来稿属性 */
  fragment: DocumentFragment | null;
}

export interface CopyVerdict {
  index: number;
  doc: BulletinDocument | null;
  /** document 原文的 UTF-8 字节数 */
  documentBytes: number;
  signatureValid: boolean;
  formatOk: boolean;
  eligible: boolean;
  reason: VerdictReason;
  reasons: string[];
  fragment: DocumentFragment | null;
  /** 该判定来自缓存而非重新验签 */
  fromCache: boolean;
  /** 本次判定耗时（毫秒） */
  waitMs: number;
}

/** 与发布台公开过筛器一致的白名单：段落、换行、强调、列表、引文 */
const PUBLIC_TAGS = new Set(['P', 'BR', 'STRONG', 'EM', 'OL', 'UL', 'LI', 'BLOCKQUOTE']);
const LIST_TAGS = new Set(['UL', 'OL']);
const PHRASING_TAGS = new Set(['STRONG', 'EM', 'BR']);

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * 严格公开格式校验。与发布台“宽容过筛”不同，这里不做透明解包：
 * 出现任何非白名单标签、任何属性、非法嵌套或空块即判定不合规。
 * 合规时同步重建一棵零属性的干净节点树用于展示。
 *
 * 结构规则：
 * - 顶层只能是 <p>/<blockquote>/<ul>/<ol>，不接受游离文字；
 * - <p>/<blockquote> 内只接受文字与 <strong>/<em>/<br>；
 * - <ul>/<ol> 内只能是 <li>；<li> 内为文字/强调，可嵌套一层列表。
 */
export function checkPublicFormat(body: string): FormatCheck {
  const template = document.createElement('template');
  template.innerHTML = body; // inert：脚本不执行、资源不加载
  const reasons: string[] = [];
  const fragment = document.createDocumentFragment();
  let nodeCount = 0;

  type Slot = 'root' | 'block' | 'list' | 'item';
  const ROOT_TAGS = new Set(['P', 'BLOCKQUOTE', 'UL', 'OL']);

  function allowedHere(tag: string, slot: Slot): boolean {
    if (slot === 'root') return ROOT_TAGS.has(tag);
    if (slot === 'block') return PHRASING_TAGS.has(tag);
    if (slot === 'list') return tag === 'LI';
    // slot === 'item'
    return PHRASING_TAGS.has(tag) || LIST_TAGS.has(tag);
  }

  function slotName(slot: Slot): string {
    return slot === 'root' ? '正文顶层' : slot === 'block' ? '段落/引文' : slot === 'list' ? '列表' : '列表项';
  }

  function convert(node: Node, target: Node, slot: Slot): void {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? '';
      if (text === '') return;
      if (slot === 'root' || slot === 'list') {
        reasons.push(`${slotName(slot)}出现游离文字，必须包入公开块或列表项`);
        return;
      }
      target.appendChild(document.createTextNode(text));
      return;
    }
    if (!(node instanceof Element)) {
      reasons.push('正文存在非元素/文本节点');
      return;
    }

    const tag = node.tagName;
    nodeCount += 1;

    if (!PUBLIC_TAGS.has(tag)) {
      reasons.push(`含非公开标签 <${tag.toLowerCase()}>，不能采用为本站公开格式`);
      return; // 严格模式：不透明解包，整棵子树不进入输出
    }
    if (node.attributes.length > 0) {
      reasons.push(`<${tag.toLowerCase()}> 带 ${node.attributes.length} 个来稿属性，公开节点必须零属性`);
      return;
    }
    if (!allowedHere(tag, slot)) {
      reasons.push(`<${tag.toLowerCase()}> 不能出现在${slotName(slot)}，公开排版结构不合法`);
      return;
    }

    const clone = document.createElement(tag.toLowerCase()); // 新建节点，属性零继承
    const childSlot: Slot = LIST_TAGS.has(tag) ? 'list' : tag === 'LI' ? 'item' : tag === 'BR' ? slot : 'block';
    for (const child of Array.from(node.childNodes)) {
      convert(child, clone, childSlot);
    }

    if (tag !== 'BR') {
      const hasText = (clone.textContent ?? '').trim() !== '';
      const hasBr = clone.querySelector('br') !== null;
      if (!hasText && !hasBr) {
        reasons.push(`<${tag.toLowerCase()}> 为空块，公开正文不得留空`);
        return;
      }
    }
    target.appendChild(clone);
  }

  for (const child of Array.from(template.content.childNodes)) {
    convert(child, fragment, 'root');
  }

  if (nodeCount === 0) {
    reasons.push('正文为空，没有任何公开段落或列表');
  }
  const ok = reasons.length === 0;
  return { ok, reasons: [...new Set(reasons)], fragment: ok ? fragment : null };
}

interface CacheEntry {
  key: string;
  verdict: CopyVerdict;
}

export interface VerifierMetrics {
  verifiedBytes: number;
  reVerifiedBytes: number;
  formatBytes: number;
  batchLoadedBytes: number;
  hiddenUnviewedBytes: number;
  cacheHits: number;
  cacheMisses: number;
  evictedCount: number;
  evictedBytes: number;
  waits: number[];
  viewedIndices: number[];
}

/**
 * 有界 LRU 校验结果缓存：只保留最近 CAP 份判定，超出即淘汰最久未用结果，
 * 被淘汰的副本再次打开必须重新验签并重新计量字节。
 */
export class CopyVerifier {
  private readonly cache = new Map<string, CacheEntry>();
  private keyPromise: Promise<CryptoKey> | null = null;
  private copies: RawCopy[] = [];
  private readonly everSeen = new Set<number>();
  private readonly viewed = new Set<number>();
  readonly capacity = 4;

  metrics: VerifierMetrics = {
    verifiedBytes: 0,
    reVerifiedBytes: 0,
    formatBytes: 0,
    batchLoadedBytes: 0,
    hiddenUnviewedBytes: 0,
    cacheHits: 0,
    cacheMisses: 0,
    evictedCount: 0,
    evictedBytes: 0,
    waits: [],
    viewedIndices: [],
  };

  /** 总馆公钥：只用于 verify，信任锚固定为随站材料 trust.json */
  private loadKey(): Promise<CryptoKey> {
    if (!this.keyPromise) {
      this.keyPromise = fetch('./bulletins/trust.json')
        .then((r) => r.json())
        .then((jwk: JsonWebKey) =>
          crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']),
        );
    }
    return this.keyPromise;
  }

  async loadBatch(): Promise<RawCopy[]> {
    const response = await fetch('./bulletins/copies.json');
    return this.ingest((await response.json()) as RawCopy[]);
  }

  /** 换入新一批副本（第二轮验收用）：清空缓存、查看记录与累计计量，重新起账 */
  ingest(copies: RawCopy[]): RawCopy[] {
    this.copies = copies;
    this.cache.clear();
    this.everSeen.clear();
    this.viewed.clear();
    this.metrics = {
      verifiedBytes: 0,
      reVerifiedBytes: 0,
      formatBytes: 0,
      batchLoadedBytes: 0,
      hiddenUnviewedBytes: 0,
      cacheHits: 0,
      cacheMisses: 0,
      evictedCount: 0,
      evictedBytes: 0,
      waits: [],
      viewedIndices: [],
    };
    // 整批 document 字节此刻已读入内存；未打开的部分计入“已读未看”
    this.metrics.batchLoadedBytes = this.copies.reduce((sum, c) => sum + byteLength(c.document), 0);
    this.metrics.hiddenUnviewedBytes = this.metrics.batchLoadedBytes;
    return this.copies;
  }

  get batchSize(): number {
    return this.copies.length;
  }

  private cacheKey(index: number, copy: RawCopy): string {
    // 同位置换入新副本时 document/signature 变化，天然缓存失效，不会误用旧判定
    return `${index}:${copy.document.length}:${copy.signature}`;
  }

  private touch(key: string, entry: CacheEntry): void {
    this.cache.delete(key);
    this.cache.set(key, entry);
  }

  private pushCache(key: string, verdict: CopyVerdict): void {
    this.cache.set(key, { key, verdict });
    while (this.cache.size > this.capacity) {
      const oldest = this.cache.keys().next().value as string;
      const evicted = this.cache.get(oldest);
      this.cache.delete(oldest);
      if (evicted) {
        this.metrics.evictedCount += 1;
        this.metrics.evictedBytes += evicted.verdict.documentBytes;
      }
    }
  }

  /** 对指定副本给出完整真伪 + 可采用判定，并记录字节/等待/缓存账 */
  async evaluate(index: number): Promise<CopyVerdict> {
    const began = performance.now();
    const copy = this.copies[index];
    if (!copy) throw new Error(`副本 ${index + 1} 不存在`);
    const key = this.cacheKey(index, copy);
    const cached = this.cache.get(key);
    if (cached) {
      this.metrics.cacheHits += 1;
      this.touch(key, cached);
      this.markViewed(index);
      const waitMs = performance.now() - began;
      this.metrics.waits.push(waitMs);
      return { ...cached.verdict, fromCache: true, waitMs };
    }
    this.metrics.cacheMisses += 1;

    const documentBytes = byteLength(copy.document);
    this.metrics.verifiedBytes += documentBytes;
    if (this.everSeen.has(index)) this.metrics.reVerifiedBytes += documentBytes;
    this.everSeen.add(index);

    const reasons: string[] = [];
    let doc: BulletinDocument | null = null;
    let reason: VerdictReason = 'document-unparseable';

    try {
      doc = JSON.parse(copy.document) as BulletinDocument;
    } catch {
      reason = 'document-unparseable';
      reasons.push('副本文档不是合法 JSON，无法读取签认内容');
    }

    let signatureValid = false;
    if (doc) {
      const publicKey = await this.loadKey();
      signatureValid = await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        publicKey,
        decodeBase64(copy.signature),
        new TextEncoder().encode(copy.document),
      );
      if (!signatureValid) {
        reason = 'signature-invalid';
        reasons.push('签认无法核实：签名与总馆公钥不匹配（草稿补记、缺段或拼接件不具签认效力）');
        if (doc.confirmed === true) {
          reasons.push('文档内自称 confirmed=true，但该字段无签认效力，一切以 ECDSA 签名为准');
        }
      }
    } else {
      reason = 'document-unparseable';
    }

    let formatOk = false;
    let fragment: DocumentFragment | null = null;
    if (doc) {
      const check = checkPublicFormat(doc.body);
      formatOk = check.ok;
      fragment = check.fragment;
      this.metrics.formatBytes += byteLength(doc.body);
      if (!formatOk) {
        if (reason !== 'signature-invalid') reason = 'format-nonpublic';
        reasons.push(...check.reasons.map((r) => `公开格式不合规：${r}`));
      }
    }

    const eligible = Boolean(signatureValid && formatOk && doc);
    if (eligible) {
      reason = 'eligible';
      reasons.length = 0;
      reasons.push('签认有效且符合本站公开格式，可采用');
    } else if (signatureValid && !formatOk) {
      reason = 'format-nonpublic';
    } else if (!signatureValid && doc) {
      reason = 'signature-invalid';
    }

    const verdict: CopyVerdict = {
      index,
      doc,
      documentBytes,
      signatureValid,
      formatOk,
      eligible,
      reason,
      reasons,
      fragment,
      fromCache: false,
      waitMs: 0,
    };
    verdict.waitMs = performance.now() - began;
    this.metrics.waits.push(verdict.waitMs);
    this.pushCache(key, verdict);
    this.markViewed(index);
    return verdict;
  }

  private markViewed(index: number): void {
    if (!this.viewed.has(index)) {
      this.viewed.add(index);
      this.metrics.viewedIndices = [...this.viewed].sort((a, b) => a - b);
    }
    // 已读入但始终未打开查看的副本字节
    this.metrics.hiddenUnviewedBytes = this.copies.reduce(
      (sum, c, i) => sum + (this.viewed.has(i) ? 0 : byteLength(c.document)),
      0,
    );
  }

  get keptCount(): number {
    return this.cache.size;
  }

  snapshot(): VerifierMetrics & { kept: number; capacity: number; lastWaitMs: number | null; maxWaitMs: number | null } {
    const waits = this.metrics.waits;
    return {
      ...this.metrics,
      waits: [...waits],
      kept: this.cache.size,
      capacity: this.capacity,
      lastWaitMs: waits.length ? waits[waits.length - 1] : null,
      maxWaitMs: waits.length ? Math.max(...waits) : null,
    };
  }
}
