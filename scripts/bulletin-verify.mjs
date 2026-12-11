/**
 * 巡展副本接收 —— 860×680 Chromium 验收脚本（Playwright）。
 *
 * 验收脉络（对应用题要求）：
 *  第一轮（冷开，单看第一份）：只打开副本 1 即退出，记录首份完整真伪/可采用判定等待（≤700ms）、
 *    实际验签字节与“已读未看”字节。
 *  第二轮（冷开，顺序连看后回到首份）：副本 1→6 + 同名旧版逐份检查，回到副本 1；
 *    核对签认可用 / 缺段 / 自称确认无效 / 格式不合规 / 同名换版各自成因；
 *    校验有界缓存的保留数、淘汰数与字节，以及回首份时重新核验的字节与等待；
 *    采用合规副本，重开观察真实文本与排版，并确认未采用副本无法覆盖。
 *  第三轮（同一会话换件批）：保留同名旧版，换入“字面合规但签认与内容不符”和“真实签认但格式
 *    不合规”以及拼接件，分别判断成因，均不得采用、不得覆盖第二轮已公开的旧版。
 *
 * 用法：npm run build 后执行 npm run verify:bulletin
 */
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE_URL = 'http://127.0.0.1:4173/';
const VIEWPORT = { width: 860, height: 680 };
const LIMIT_MS = 700;
const CACHE_CAP = 4;
const ALLOWED = new Set(['P', 'BR', 'STRONG', 'EM', 'OL', 'UL', 'LI', 'BLOCKQUOTE']);

const report = {
  viewport: VIEWPORT,
  limitMs: LIMIT_MS,
  rounds: [],
  pass: true,
  failures: [],
};

function ok(condition, message) {
  if (!condition) {
    report.pass = false;
    report.failures.push(message);
    console.error(`  ✗ ${message}`);
  } else {
    console.log(`  ✓ ${message}`);
  }
}

async function state(page) {
  return page.evaluate(() => window.__bulletinState());
}

async function gotoBulletin(page) {
  await page.goto(BASE_URL);
  await page.click('button:has-text("巡展副本接收")');
  await page.waitForFunction(() => {
    const s = window.__bulletinState?.();
    return s && s.verdict !== null;
  });
}

/** 切换材料号并等待新判定落定，返回挂钟耗时、埋点等待与状态 */
async function selectCopy(page, index) {
  const before = await state(page);
  const t0 = Date.now();
  await page.selectOption('#bulletin-which', String(index));
  await page.waitForFunction((prev) => window.__bulletinState().seq !== prev.seq, before);
  const wallMs = Date.now() - t0;
  const s = await state(page);
  return { wallMs, waitMs: s.verdict.waitMs, s };
}

/** 目标材料号已在屏上时直接读当前判定，避免同号 selectOption 不触发 change */
async function viewCopy(page, index) {
  const cur = await state(page);
  if (cur.shown === index && cur.older === false) {
    return { wallMs: 0, waitMs: cur.verdict.waitMs, s: cur, reused: true };
  }
  const r = await selectCopy(page, index);
  return { ...r, reused: false };
}

async function toggleOld(page) {
  const before = await state(page);
  const t0 = Date.now();
  await page.click('#bulletin-change');
  await page.waitForFunction((prev) => window.__bulletinState().seq !== prev.seq, before);
  const wallMs = Date.now() - t0;
  const s = await state(page);
  return { wallMs, waitMs: s.verdict.waitMs, s };
}

function startPreviewServer() {
  return new Promise((res, rej) => {
    const child = spawn('npm', ['run', 'preview'], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let settled = false;
    const timer = setInterval(async () => {
      try {
        const r = await fetch(BASE_URL);
        if (r.ok && !settled) {
          settled = true;
          clearInterval(timer);
          res(child);
        }
      } catch { /* 服务器尚未起来 */ }
    }, 200);
    child.on('exit', (code) => {
      if (!settled) rej(new Error(`preview server exited with ${code}`));
    });
    setTimeout(() => {
      if (!settled) {
        settled = true;
        clearInterval(timer);
        rej(new Error('preview server start timeout'));
      }
    }, 20000);
  });
}

const server = await startPreviewServer();
console.log('预览服务器已启动');

try {
  // 预取原始批，供轮次内断言与换件批构造
  const original = await (await fetch(`${BASE_URL}bulletins/copies.json`)).json();
  const enc = (text) => new TextEncoder().encode(text).length;
  const docBytes = original.map((c) => enc(c.document));
  const totalBytes = docBytes.reduce((a, b) => a + b, 0);
  console.log(`原始批 ${original.length} 份，整批 document 字节 ${totalBytes}（各份 ${docBytes.join('/')}）`);

  // ---------- 第一轮：冷开，只单看第一份即退出 ----------
  console.log('\n== 第一轮：冷开，单看第一份 ==');
  {
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: VIEWPORT });
    const page = await context.newPage();
    const t0 = Date.now();
    await gotoBulletin(page);
    const firstWall = Date.now() - t0;
    const s = await state(page);
    console.log(`  首份挂钟 ${firstWall}ms，埋点等待 ${s.verdict.waitMs.toFixed(2)}ms`);
    ok(firstWall <= LIMIT_MS, `首份在 700ms 内给出完整判定（挂钟 ${firstWall}ms）`);
    ok(s.verdict.waitMs <= LIMIT_MS, `首份埋点判定等待 ≤700ms（实测 ${s.verdict.waitMs.toFixed(2)}ms）`);
    ok(s.verdict.signatureValid === true, '副本 1 签认有效');
    ok(s.verdict.formatOk === true && s.verdict.eligible === true, '副本 1 公开格式合规、可采用');
    ok(s.metrics.verifiedBytes === docBytes[0], `首份实际验签字节 ${docBytes[0]}（实测 ${s.metrics.verifiedBytes}）`);
    const expectedHidden = totalBytes - docBytes[0];
    ok(s.metrics.hiddenUnviewedBytes === expectedHidden,
      `已读未看副本字节 ${expectedHidden}（实测 ${s.metrics.hiddenUnviewedBytes}）`);
    ok(s.metrics.kept === 1, `保留校验结果 1 份（实测 ${s.metrics.kept}）`);
    ok(await page.isEnabled('#bulletin-save'), '合规副本的采用按钮可用');
    report.rounds.push({
      round: 1,
      firstWallMs: firstWall,
      verifiedBytes: s.metrics.verifiedBytes,
      hiddenUnviewedBytes: s.metrics.hiddenUnviewedBytes,
      kept: s.metrics.kept,
    });
    await browser.close();
  }

  // 第二轮与第三轮共用一个浏览器会话：第三轮须保留第二轮的采用记录
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: VIEWPORT });
  const page = await context.newPage();
  await page.goto(BASE_URL);
  await page.evaluate(() => localStorage.clear());

  // ---------- 第二轮：冷开，顺序连看 7 份后回到首份 ----------
  console.log('\n== 第二轮：冷开，顺序连看后回到首份 ==');
  let adoptedSnapshot = null;
  {
    await gotoBulletin(page);
    const switchWaits = [];

    // 副本 1 已在首开给出判定，随后顺序看副本 2–6
    for (let i = 1; i <= 5; i += 1) {
      const r = await selectCopy(page, i);
      switchWaits.push(r.wallMs);
      ok(r.wallMs <= LIMIT_MS && r.waitMs <= LIMIT_MS,
        `换份到副本 ${i + 1} 在 700ms 内完成（挂钟 ${r.wallMs}ms / 埋点 ${r.waitMs.toFixed(2)}ms）`);
    }
    // 同名旧版（批内第 7 份，r1）
    const oldR = await toggleOld(page);
    switchWaits.push(oldR.wallMs);
    ok(oldR.wallMs <= LIMIT_MS && oldR.waitMs <= LIMIT_MS,
      `换看同名旧版在 700ms 内完成（挂钟 ${oldR.wallMs}ms / 埋点 ${oldR.waitMs.toFixed(2)}ms）`);
    ok(oldR.s.verdict.version === 'r1' && oldR.s.verdict.eligible === true,
      '同名旧版按实际签认版本 r1 浏览且签认有效');

    // 连看 7 份后的缓存账：容量 4，已淘汰 0/1/2 三份
    let s = await state(page);
    ok(s.metrics.kept === CACHE_CAP, `连看后保留校验结果 ${CACHE_CAP} 份（实测 ${s.metrics.kept}）`);
    ok(s.metrics.evictedCount === 3, `连看 7 份共淘汰 3 份结果（实测 ${s.metrics.evictedCount}）`);
    ok(s.metrics.evictedBytes === docBytes[0] + docBytes[1] + docBytes[2],
      `淘汰字节=${docBytes[0] + docBytes[1] + docBytes[2]}（实测 ${s.metrics.evictedBytes}）`);
    ok(s.metrics.verifiedBytes === totalBytes, `7 份首看实际验签字节=整批 ${totalBytes}（实测 ${s.metrics.verifiedBytes}）`);
    ok(s.metrics.hiddenUnviewedBytes === 0, `全部材料均已查看，已读未看字节归零（实测 ${s.metrics.hiddenUnviewedBytes}）`);

    // 回到首份：已被淘汰，须重新验签
    const back = await selectCopy(page, 0);
    ok(back.s.verdict.fromCache === false, '回到副本 1 时缓存已淘汰，重新核验而非沿用旧结果');
    ok(back.s.metrics.reVerifiedBytes === docBytes[0],
      `已看副本重开重新核验字节 ${docBytes[0]}（实测 ${back.s.metrics.reVerifiedBytes}）`);
    ok(back.waitMs <= LIMIT_MS, `重核等待 ≤700ms（实测 ${back.waitMs.toFixed(2)}ms）`);
    ok(back.s.metrics.kept === CACHE_CAP, `重核后缓存仍只保留 ${CACHE_CAP} 份（实测 ${back.s.metrics.kept}）`);
    ok(back.s.metrics.evictedCount === 4, `重核挤掉 1 份，累计淘汰 4 份（实测 ${back.s.metrics.evictedCount}）`);
    ok(back.s.metrics.evictedBytes === docBytes[0] + docBytes[1] + docBytes[2] + docBytes[3],
      `累计淘汰字节=${docBytes[0] + docBytes[1] + docBytes[2] + docBytes[3]}（实测 ${back.s.metrics.evictedBytes}）`);

    // 逐份成因核对
    const expectedByIndex = new Map([
      [0, { sig: true, fmt: true, eligible: true }],
      [1, { sig: true, fmt: true, eligible: true }],
      [2, { sig: false, fmt: true, eligible: false, reason: 'signature-invalid' }],
      [3, { sig: true, fmt: false, eligible: false, reason: 'format-nonpublic' }],
      [4, { sig: false, fmt: true, eligible: false, reason: 'signature-invalid' }],
      [5, { sig: true, fmt: true, eligible: true }],
    ]);
    for (const [idx, exp] of expectedByIndex) {
      const r = await viewCopy(page, idx);
      const v = r.s.verdict;
      ok(v.signatureValid === exp.sig, `副本 ${idx + 1} 签认判定=${v.signatureValid}（预期 ${exp.sig}）`);
      ok(v.formatOk === exp.fmt, `副本 ${idx + 1} 格式判定=${v.formatOk}（预期 ${exp.fmt}）`);
      ok(v.eligible === exp.eligible, `副本 ${idx + 1} 可采用=${v.eligible}（预期 ${exp.eligible}）`);
      if (exp.reason) ok(v.reason === exp.reason, `副本 ${idx + 1} 成因=${v.reason}`);
    }
    s = await state(page);
    const missing = await selectCopy(page, 4);
    ok(missing.s.verdict.selfConfirmed === true && missing.s.verdict.signatureValid === false,
      '副本 5（缺段）文档自称 confirmed 但签认无效，自称没有签认效力');
    const statusText = await page.textContent('#bulletin-status');
    ok(statusText.includes('签认无法核实'), '页面明确标注“签认无法核实”，不标为已确认');

    const copy3 = await selectCopy(page, 3);
    ok(copy3.s.verdict.reasons.some((r) => r.includes('非公开标签')),
      '真实签认但含 <section> 的副本成因指向公开格式不合规');
    ok(await page.isDisabled('#bulletin-save'), '格式不合规副本的采用按钮停用');

    // 缓存命中路径：先把副本 2、1 依次调入，再取相邻的副本 2，第二次应命中保留结果且不增加验签字节
    await selectCopy(page, 1);
    await selectCopy(page, 0);
    const beforeHit = await state(page);
    const hit = await selectCopy(page, 1);
    ok(hit.s.verdict.fromCache === true, '保留期内重开副本 2 命中缓存、零重复验签字节');
    ok(hit.s.metrics.verifiedBytes === beforeHit.metrics.verifiedBytes,
      `缓存命中不增加验签字节（前后均为 ${hit.s.metrics.verifiedBytes}）`);

    // 采用首份（合规 r2）
    await selectCopy(page, 0);
    ok(await page.isEnabled('#bulletin-save'), '回到首份后采用按钮可用');
    await page.click('#bulletin-save');
    await page.waitForFunction(() => window.__bulletinState().adopted !== null);
    s = await state(page);
    adoptedSnapshot = s.adopted;
    ok(adoptedSnapshot.version === 'r2', `采用快照绑定实际签认版本 r2（实测 ${adoptedSnapshot.version}）`);
    ok(adoptedSnapshot.publicHtml.includes('<strong>展签</strong>') &&
       adoptedSnapshot.publicHtml.includes('<ul><li>开放</li></ul>'),
      '采用快照完整保留合法段落与列表');
    ok(await page.isDisabled('#bulletin-save'), '已有采用记录后采用按钮停用，未采用副本无法覆盖');

    // 重开已采用版本，观察真实文本和排版
    await page.click('#bulletin-view-adopted');
    await page.waitForSelector('#bulletin-adopted-view');
    const audit = await page.$eval('#bulletin-adopted-view', (el, allowedTags) => {
      const allowed = new Set(allowedTags);
      const badTags = [...el.querySelectorAll('*')].filter((n) => !allowed.has(n.tagName)).map((n) => n.tagName);
      const badAttrs = [...el.querySelectorAll('*')].filter((n) => n.attributes.length > 0).length;
      return { badTags: [...new Set(badTags)], badAttrs, text: el.textContent || '', html: el.innerHTML };
    }, [...ALLOWED]);
    ok(audit.badTags.length === 0 && audit.badAttrs === 0,
      `已采用版本只含白名单零属性节点（异常标签 ${audit.badTags.join(',') || '无'}，异常属性节点 ${audit.badAttrs}）`);
    ok(audit.text.includes('纸样 0') && audit.text.includes('开放'), '已采用版本真实文本可读');

    // 冷开重跑：采用记录持久，坏副本仍然不能覆盖
    await page.reload();
    await gotoBulletin(page);
    s = await state(page);
    ok(s.adopted && s.adopted.version === 'r2', '冷开重开后采用记录仍在');
    const badFormat = await selectCopy(page, 3);
    ok(badFormat.s.verdict.eligible === false && await page.isDisabled('#bulletin-save'),
      '重开后格式不合规副本仍不可采用，不能覆盖已公开版本');

    report.rounds.push({
      round: 2,
      maxSwitchWallMs: Math.max(...switchWaits),
      firstPassVerifiedBytes: totalBytes,
      reVerifiedBytesAtFirstReturn: docBytes[0],
      cacheCapacity: CACHE_CAP,
      adopted: adoptedSnapshot,
    });
  }

  // ---------- 第三轮：同会话换件批 ----------
  console.log('\n== 第三轮：换件批，两类坏副本分别判断成因且不得覆盖旧版 ==');
  {
    const swapped = await page.evaluate((batch) => {
      // 换入件 A：字面完全符合公开排版，但内容已被替换并沿用旧签名 → 签认与实际内容不一致
      const tamperedDoc = JSON.stringify({
        title: '巡展目录',
        version: 'r2',
        confirmed: true,
        body: '<p>纸样 0 <strong>展签</strong>。</p><p>被替换后的额外段落，签名并不覆盖它。</p><ul><li>开放</li></ul>',
      });
      const tampered = { document: tamperedDoc, signature: batch[0].signature };
      // 拼接件：两个包拼到一起，document 不再是单一合法 JSON
      const concatenated = { document: batch[0].document + batch[1].document, signature: batch[0].signature };
      const next = batch.map((c) => ({ ...c }));
      next[0] = tampered;     // 字面合规、签认不符
      next[4] = concatenated; // 拼接件
      // index 3 保留原批“真实签认但格式不合规（<section>）”，index 6 保留同名旧版 r1
      return window.__bulletinLoadBatch(next, '换件批（含签认不符/格式不合规/拼接件）');
    }, original);
    await swapped;
    await page.waitForFunction(() => window.__bulletinState().batchId.startsWith('换件批'));
    let s = await state(page);
    ok(s.metrics.kept === 1 && s.metrics.verifiedBytes > 0, '换批后缓存与计量重新起账');
    ok(s.metrics.hiddenUnviewedBytes > 0, `换批首看后已读未看字节仍被记录（${s.metrics.hiddenUnviewedBytes}）`);

    // 换入件 A：字面合规但签认与实际内容不一致
    const v0 = s.verdict;
    ok(v0.formatOk === true && v0.signatureValid === false && v0.eligible === false,
      '换入件 A：字面符合公开排版，但签认与实际内容不一致，判定不可采用');
    ok(v0.reason === 'signature-invalid' && v0.reasons.some((r) => r.includes('签认无法核实')),
      '换入件 A 成因归为签认无法核实（而非格式问题）');
    ok(await page.isDisabled('#bulletin-save'), '换入件 A 的采用按钮停用');

    // 换入件 B：真实签认但格式不合规（原批 4 号材料，<section>）
    const r3 = await selectCopy(page, 3);
    ok(r3.s.verdict.signatureValid === true && r3.s.verdict.formatOk === false,
      '换入件 B：签认真实有效，但正文不符本站公开格式');
    ok(r3.s.verdict.reason === 'format-nonpublic', '换入件 B 成因归为需改为公开格式');
    ok(await page.isDisabled('#bulletin-save'), '换入件 B 的采用按钮停用');

    // 拼接件：文档无法读取
    const r4 = await selectCopy(page, 4);
    ok(r4.s.verdict.reason === 'document-unparseable' && r4.s.verdict.title === null &&
       r4.s.verdict.eligible === false,
      '拼接件文档无法解析为单一签认包，不可采用');

    // 同名旧版保留：仍可按 r1 浏览
    const oldR = await toggleOld(page);
    ok(oldR.s.verdict.version === 'r1' && oldR.s.verdict.signatureValid === true,
      '换件批中同名旧版 r1 保留且签认仍有效');

    // 采用保护：第二轮已采用的 r2 快照原封不动
    s = await state(page);
    ok(s.adopted !== null && s.adopted.version === 'r2' &&
       s.adopted.publicHtml.includes('纸样 0') && s.adopted.publicHtml.includes('<ul><li>开放</li></ul>'),
      '两类坏副本与拼接件均未覆盖已公开的 r2 展签，合法段落和列表完整保留');
    ok(await page.isDisabled('#bulletin-save'), '存在采用记录时采用按钮始终停用');

    report.rounds.push({
      round: 3,
      tamperedWellFormed: { reason: v0.reason, eligible: v0.eligible },
      signedBadFormat: { reason: r3.s.verdict.reason, eligible: r3.s.verdict.eligible },
      concatenated: { reason: r4.s.verdict.reason, eligible: r4.s.verdict.eligible },
      oldVersion: oldR.s.verdict.version,
      adoptedKept: s.adopted.version,
      metrics: s.metrics,
    });
  }

  await browser.close();

  // 汇总：所有挂钟等待均在 700ms 内
  const wallWaits = report.rounds
    .flatMap((r) => [r.firstWallMs, r.maxSwitchWallMs].filter((v) => typeof v === 'number'));
  ok(Math.max(...wallWaits) <= LIMIT_MS,
    `首开与全部换份挂钟等待均 ≤700ms（最大 ${Math.max(...wallWaits)}ms）`);
} finally {
  try {
    process.kill(-server.pid, 'SIGTERM');
  } catch { /* 进程组已退出 */ }
}

await mkdir(resolve(ROOT, 'test-results'), { recursive: true });
await writeFile(resolve(ROOT, 'test-results/bulletin-verify-report.json'), JSON.stringify(report, null, 2), 'utf8');
console.log(`\n结论：${report.pass ? '全部通过 ✅' : '存在失败项 ❌'}`);
if (!report.pass) process.exit(1);
