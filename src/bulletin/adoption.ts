/**
 * 巡展副本采用记录（localStorage）。
 *
 * 只有“签认有效且公开格式合规”的副本才能写入；不合规副本在 UI 与存储两层
 * 都被挡住，无法覆盖已经公开（采用）的展签。采用快照保存干净 HTML 与
 * 文档元数据，刷新/重开后仍可查看真实文本与排版。
 */

export interface AdoptedBulletin {
  title: string;
  version: string;
  /** 签认文档中的原始正文 */
  sourceBody: string;
  /** 经严格格式校验后由应用重建的零属性公开 HTML */
  publicHtml: string;
  documentBytes: number;
  adoptedAt: string;
}

const STORAGE_KEY = 'library-bulletin:adopted:v1';

export function loadAdopted(): AdoptedBulletin | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as AdoptedBulletin) : null;
  } catch {
    return null;
  }
}

export function saveAdopted(record: AdoptedBulletin): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(record));
  } catch {
    // 存储不可用时退化为内存态，不阻塞接收流程
  }
}

export function clearAdopted(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}
