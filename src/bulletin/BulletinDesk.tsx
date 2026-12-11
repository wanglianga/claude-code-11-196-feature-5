import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CopyVerifier, type CopyVerdict, type RawCopy } from './verify';
import { clearAdopted, loadAdopted, saveAdopted, type AdoptedBulletin } from './adoption';

type StatusKind = 'eligible' | 'signature' | 'format' | 'broken';

const STATUS_TEXT: Record<StatusKind, string> = {
  eligible: '可采用',
  signature: '签认无法核实',
  format: '需改为公开格式',
  broken: '文档无法读取',
};

function statusOf(v: CopyVerdict): StatusKind {
  if (v.eligible) return 'eligible';
  if (v.reason === 'signature-invalid') return 'signature';
  if (v.reason === 'format-nonpublic') return 'format';
  return 'broken';
}

function fmtMs(v: number | null | undefined): string {
  return v === null || v === undefined ? '—' : `${v.toFixed(2)} ms`;
}

export default function BulletinDesk() {
  const verifierRef = useRef<CopyVerifier | null>(null);
  if (verifierRef.current === null) verifierRef.current = new CopyVerifier();
  const verifier = verifierRef.current;

  const [copies, setCopies] = useState<RawCopy[]>([]);
  const [shown, setShown] = useState(0); // 下拉选择的 6 份之一（0–5）
  const [older, setOlder] = useState(false); // 是否查看同名旧版（批内第 7 份）
  const [verdict, setVerdict] = useState<CopyVerdict | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [adopted, setAdopted] = useState<AdoptedBulletin | null>(() => loadAdopted());
  const [showAdopted, setShowAdopted] = useState(false);
  const [batchId, setBatchId] = useState('原始批（copies.json）');
  const [, forceTick] = useState(0);
  const generationRef = useRef(0);
  const evalSeqRef = useRef(0);
  const resultRef = useRef<HTMLDivElement>(null);
  const adoptedRef = useRef<HTMLDivElement>(null);

  const activeIndex = older ? 6 : shown;

  const runEvaluate = useCallback(
    async (index: number) => {
      const request = ++generationRef.current;
      try {
        const v = await verifier.evaluate(index);
        if (request !== generationRef.current) return; // 快速换份时丢弃过期判定
        evalSeqRef.current += 1;
        setVerdict(v);
        forceTick((t) => t + 1);
      } catch (err) {
        if (request !== generationRef.current) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    },
    [verifier],
  );

  useEffect(() => {
    let cancelled = false;
    verifier
      .loadBatch()
      .then((list) => {
        if (cancelled) return;
        setCopies(list);
        return runEvaluate(0);
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 判定变化后把合规正文渲染为零属性公开节点；不合规则只显示文字结论
  useEffect(() => {
    const root = resultRef.current;
    if (!root || !verdict) return;
    root.replaceChildren();
    if (verdict.eligible && verdict.fragment) {
      root.appendChild(verdict.fragment.cloneNode(true));
    } else {
      root.appendChild(document.createTextNode('不可采用'));
    }
  }, [verdict]);

  // 已采用版本的真实文本与排版（快照同样是零属性公开节点）
  useEffect(() => {
    const root = adoptedRef.current;
    if (!root) return;
    root.replaceChildren();
    if (adopted) {
      const template = document.createElement('template');
      template.innerHTML = adopted.publicHtml;
      root.appendChild(template.content.cloneNode(true));
    }
  }, [adopted, showAdopted]);

  function selectCopy(next: number) {
    setShown(next);
    setOlder(false);
    setShowAdopted(false);
    void runEvaluate(next);
  }

  function toggleOlder() {
    const next = !older;
    setOlder(next);
    setShowAdopted(false);
    void runEvaluate(next ? 6 : shown);
  }

  function adoptCurrent() {
    if (!verdict?.eligible || !verdict.fragment || adopted) return;
    const holder = document.createElement('div');
    holder.appendChild(verdict.fragment.cloneNode(true));
    const record: AdoptedBulletin = {
      title: verdict.doc!.title,
      version: verdict.doc!.version,
      sourceBody: verdict.doc!.body,
      publicHtml: holder.innerHTML,
      documentBytes: verdict.documentBytes,
      adoptedAt: new Date().toISOString(),
    };
    saveAdopted(record);
    setAdopted(record);
  }

  function resetAdopted() {
    clearAdopted();
    setAdopted(null);
  }

  /** 验收第二轮：换入字面合规但签认不符 / 真实签认但格式不合规的副本 */
  const loadBatchForAcceptance = useCallback(
    async (nextCopies: RawCopy[], label: string) => {
      generationRef.current += 1;
      verifier.ingest(nextCopies);
      setCopies(nextCopies);
      setShown(0);
      setOlder(false);
      setShowAdopted(false);
      setBatchId(label);
      await runEvaluate(0);
    },
    [verifier, runEvaluate],
  );

  // 只读自动化出口：860×680 Chromium 验收脚本据此核对状态、字节与等待
  useEffect(() => {
    const w = window as unknown as Record<string, unknown>;
    w.__bulletinState = () => ({
      seq: evalSeqRef.current,
      batchId,
      shown,
      older,
      activeIndex,
      batchSize: verifier.batchSize,
      verdict: verdict
        ? {
            index: verdict.index,
            title: verdict.doc?.title ?? null,
            version: verdict.doc?.version ?? null,
            selfConfirmed: verdict.doc?.confirmed === true,
            signatureValid: verdict.signatureValid,
            formatOk: verdict.formatOk,
            eligible: verdict.eligible,
            reason: verdict.reason,
            reasons: verdict.reasons,
            documentBytes: verdict.documentBytes,
            fromCache: verdict.fromCache,
            waitMs: verdict.waitMs,
          }
        : null,
      adopted: adopted
        ? { title: adopted.title, version: adopted.version, publicHtml: adopted.publicHtml }
        : null,
      metrics: verifier.snapshot(),
    });
    w.__bulletinLoadBatch = loadBatchForAcceptance;
  });

  const metrics = useMemo(() => verifier.snapshot(), [verifier, verdict, copies]);
  const kind = verdict ? statusOf(verdict) : null;
  const adoptBlocked = Boolean(adopted);

  return (
    <main className="bulletin-desk">
      <header>
        <h1>巡展副本接收</h1>
        <p className="sub">
          信任锚仅为随站公开材料 <code>bulletins/trust.json</code>（总馆 ECDSA P-256 公钥）；
          副本内自称的 confirmed 不具签认效力，一切以签名复核 + 本站公开格式复核为准。
        </p>
        <div className="toolbar">
          <label>
            查看
            <select
              id="bulletin-which"
              aria-label="材料号"
              value={shown}
              onChange={(e) => selectCopy(Number(e.target.value))}
              disabled={copies.length === 0}
            >
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <option key={i} value={i}>
                  副本 {i + 1}
                </option>
              ))}
            </select>
          </label>
          <button id="bulletin-change" type="button" onClick={toggleOlder} disabled={copies.length < 7}>
            {older ? '返回当前版' : '查看同名旧版'}
          </button>
          <button
            id="bulletin-save"
            type="button"
            onClick={adoptCurrent}
            disabled={!verdict?.eligible || adoptBlocked}
          >
            采用当前签认副本
          </button>
          <button id="bulletin-view-adopted" type="button" onClick={() => setShowAdopted((v) => !v)} disabled={!adopted}>
            {showAdopted ? '返回接收检查' : '查看已采用版本'}
          </button>
          <button id="bulletin-reset-adopted" type="button" onClick={resetAdopted} disabled={!adopted}>
            清除采用记录（本机演示）
          </button>
          <span className="batch-tag">{batchId}</span>
        </div>
      </header>

      {loadError && <p className="error-line">核验材料读取失败：{loadError}</p>}

      <section className="bulletin-grid">
        <article className="panel">
          <h2>核验结论</h2>
          {!verdict ? (
            <p>正在读取核验材料…</p>
          ) : showAdopted && adopted ? (
            <>
              <p className="status-line">
                已采用版本：<b>{adopted.title}</b> · <code>{adopted.version}</code>
              </p>
              <div id="bulletin-adopted-view" ref={adoptedRef} className="public-view" />
            </>
          ) : (
            <>
              <p className="status-line">
                材料：副本 {activeIndex + 1}
                {verdict.doc && (
                  <>
                    ｜<b>{verdict.doc.title}</b> · <code>{verdict.doc.version}</code>
                  </>
                )}
                {older && <span className="scope">同名旧版</span>}
              </p>
              <p id="bulletin-status" className={`verdict verdict-${kind}`}>
                {STATUS_TEXT[kind!]}
                <span className="wait">本次判定等待 {verdict.waitMs.toFixed(2)} ms（限 700 ms）</span>
                {verdict.fromCache && <span className="cache-flag">命中保留的校验结果</span>}
              </p>
              <ul className="reason-list">
                {verdict.reasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
              {!verdict.signatureValid && verdict.doc?.confirmed === true && (
                <p className="warn-line">
                  该副本文档自称 confirmed=true，但签认无法核实——自称没有签认效力，不得标为已确认。
                </p>
              )}
              <h2 className="second">公开正文预览</h2>
              <div id="bulletin-result" ref={resultRef} className="public-view" />
              <details>
                <summary>查看副本原始正文（转义显示，不渲染）</summary>
                <pre id="bulletin-raw">{verdict.doc?.body ?? '（文档无法解析）'}</pre>
              </details>
            </>
          )}
        </article>

        <article className="panel metrics" id="bulletin-metrics">
          <h2>校验计量</h2>
          <ul>
            <li>实际验签字节：<b data-metric="verified-bytes">{metrics.verifiedBytes}</b></li>
            <li>重开重验字节（缓存淘汰后）：<b data-metric="reverified-bytes">{metrics.reVerifiedBytes}</b></li>
            <li>格式校验字节：<b>{metrics.formatBytes}</b></li>
            <li>整批已读入字节：<b>{metrics.batchLoadedBytes}</b></li>
            <li>已读未看副本字节：<b data-metric="hidden-bytes">{metrics.hiddenUnviewedBytes}</b></li>
            <li>保留的校验结果：<b data-metric="kept">{metrics.kept}</b> / {metrics.capacity} 份</li>
            <li>缓存命中 / 未命中：<b>{metrics.cacheHits}</b> / <b>{metrics.cacheMisses}</b></li>
            <li>淘汰结果数 / 字节：<b>{metrics.evictedCount}</b> / <b>{metrics.evictedBytes}</b></li>
            <li>最近判定等待：<b data-metric="last-wait">{fmtMs(metrics.lastWaitMs)}</b></li>
            <li>最大判定等待：<b data-metric="max-wait">{fmtMs(metrics.maxWaitMs)}</b>（限 700 ms）</li>
            <li>已查看材料号：<b>{metrics.viewedIndices.map((i) => i + 1).join('、') || '—'}</b></li>
          </ul>
          <p className="status-line">
            采用保护：{adopted
              ? `已采用 ${adopted.title} · ${adopted.version}，未采用副本无法覆盖`
              : '尚无采用记录'}
          </p>
        </article>
      </section>
    </main>
  );
}
