// 命令面板文档检索的两段式纯逻辑（优化项7）：
// - QueryGuard：查询序号守卫，旧查询的异步结果不得覆盖新查询；
// - mergePaletteDocHits：BM25 即时结果与异步混合（BM25+向量）结果的合并。
// 面板组件（CommandPalette.tsx）负责防抖与状态，本文件只做纯计算，
// 供 scripts/models-check.mjs 打包自查。

import type { SearchHit } from "./types";

/** 查询序号守卫：新查询开始/面板关闭时递增，异步回调先校验再落状态。 */
export class QueryGuard {
  private seq = 0;
  /** 开始一次新查询，返回其序号。 */
  next(): number {
    return ++this.seq;
  }
  /** 该序号是否仍是最新（未被更新的查询或关闭动作作废）。 */
  isCurrent(n: number): boolean {
    return n === this.seq;
  }
  /** 作废全部在途查询（如面板关闭）。 */
  invalidate(): void {
    this.seq++;
  }
}

export interface PaletteDocHit {
  hit: SearchHit;
  /** 是否带向量分（经语义通道召回或加权），UI 显示「语义」徽标。 */
  semantic: boolean;
}

const chunkKey = (h: SearchHit) => `${h.docId}#${h.chunkIndex}`;

/**
 * 合并文档结果：
 * - hybrid 为 null（异步未回来 / 语义不可用）：原样用 BM25 结果，无语义标；
 * - hybrid 非空：以混合结果顺序为准（已按混合分排序），带 vecScore 的标
 *   semantic；混合未覆盖的 BM25 命中按原序补在后面（理论上混合已包含全部
 *   BM25 命中，此为兜底）；最后截断 limit。
 */
export function mergePaletteDocHits(
  bm25Hits: SearchHit[],
  hybridHits: SearchHit[] | null,
  limit = 5,
): PaletteDocHit[] {
  if (!hybridHits) {
    return bm25Hits.slice(0, limit).map((hit) => ({ hit, semantic: false }));
  }
  const seen = new Set<string>();
  const out: PaletteDocHit[] = [];
  for (const h of hybridHits) {
    const k = chunkKey(h);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ hit: h, semantic: h.vecScore !== undefined });
  }
  for (const h of bm25Hits) {
    const k = chunkKey(h);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ hit: h, semantic: false });
  }
  return out.slice(0, limit);
}
