# 图书馆展签安全发布台

用 React 19 + TypeScript + Vite 修订的展签发布台，含两个工作台（顶部导航切换）：

1. **展签发布台**：馆员能看到**原始来稿与馆内备注**，而公开预览与已发布页只呈现**允许公开的说明**；
2. **巡展副本接收**（本题新增）：分馆接收总馆巡展展签副本，只凭随站公开核验材料判断
   **签认真伪**与**本站公开格式合规性**，只有“真实签认且仍符合公开格式”的副本才可采用。

交付为纯静态站点，`dist/` 可直接托管，无后端、无登录、无账号体系。

## 一、展签发布台安全模型（公开过筛规则）

核心实现见 `src/core/sanitizer.ts`，在 inert `<template>` 中解析来稿（脚本不执行、资源不加载）：

1. **标签白名单**：公开输出只接受 `P / BR / STRONG / EM / OL / UL / LI / BLOCKQUOTE`
   （段落、换行、文字强调、有序/无序列表、引文）。
2. **内部容器整棵剔除**：任一元素带 `audience="staff"` 即视为内部，连同其全部后代排除
   （嵌套内部备注同样无法外泄，内部段落里的强调文字不会再被带进公开预览）。
3. **普通外层透明解包**：未标内部的 `div/section/span` 等普通容器不产生标签，
   其中允许公开的文字与合法排版继续保留——不会把开放段落里的强调和列表一起丢掉。
4. **交互/资源部件整棵剔除**：`form/fieldset/details/a/img/script/iframe/…` 不在白名单也不属于
   普通外层，整棵子树丢弃。来稿无法自建可交互部件、无法引入外部资源。
5. **属性零继承**：公开节点全部由应用新建，不复制任何来稿属性（`style/id/class/on*` 等均无法进入）。
6. **收紧规则**：`src/data/labels.ts` 中的 `RESTRICTION_RULES` 按“展签 + 文本片段”定位被收回
   公开权限的块；启用后重新过筛整批来稿，受影响段落从预览与发布页同时消失，未受影响内容保持可读。

馆员视图（`src/core/staffView.ts`）保留并高亮内部备注，但同样中和危险内容：资源标签降级为
“已停用的外部资源”占位，交互部件降级为普通 `div`，不复制任何来稿属性。

## 二、巡展副本接收（核验模型）

核验材料随题预置、随站静态发布在 `public/bulletins/`（构建后位于 `dist/bulletins/`）：

- `trust.json`：总馆 ECDSA P-256 公钥（JWK，`key_ops:["verify"]`），**唯一信任锚**；
- `copies.json`：巡展副本批，每份为 `{ document, signature }`，`document` 是被签的 JSON 字符串，
  内含 `title / version / confirmed / body`；
- `README.md`：材料说明。

核心实现见 `src/bulletin/verify.ts`，每份副本按固定顺序核验，任一不过即不可采用：

1. **文档可读**：`document` 必须能解析为单一 JSON（两个包拼到一起直接判 `document-unparseable`）；
2. **签认复核**：用总馆公钥对 `document` **原文**做 ECDSA/SHA-256 验签。文档里自称的
   `confirmed:true` **没有任何签认效力**——草稿补记、复制后缺段、拼接件即使自称已确认，
   签名不匹配就判 `signature-invalid`，页面绝不标为已确认；
3. **公开格式复核**（`checkPublicFormat`，严格模式，不做透明解包）：
   - 仅白名单标签 `P/BR/STRONG/EM/OL/UL/LI/BLOCKQUOTE`，出现 `<section>` 等非公开标签即不合规；
   - 所有节点**零来稿属性**；顶层只能是段落/引文/列表，列表内只能是 `<li>`，无游离文字、无空块；
   - 合规时由应用重建零属性干净节点树，合法段落与列表完整保留。

因此两类坏副本成因被明确区分：**签认不符**（含自称确认、缺段、拼接、字面合规但内容被替换）
归 `signature-invalid`；**真实签认但格式不合规**归 `format-nonpublic`。

### 同名换版与采用保护

- 下拉可顺序检查同批 6 份，“查看同名旧版”按钮切换批内第 7 份（同名 `r1`），按**实际签认版本**
  浏览，版本号直接取自签认文档；
- 采用写入 `localStorage`（`src/bulletin/adoption.ts`），保存零属性公开 HTML 快照；
  一旦已有采用记录，采用按钮立即停用，**任何未采用副本（含换入的坏副本）都不能覆盖已公开展签**；
- “查看已采用版本”重开快照，可观察真实文本与排版；“清除采用记录（本机演示）”仅用于本机重置。

### 校验计量与有界缓存

`CopyVerifier` 维护容量 **4** 的 LRU 校验结果缓存，并通过 `window.__bulletinState()` 暴露只读计量：

- `verifiedBytes`：实际送验的 `document` 字节（重开重验会再次累计）；
- `reVerifiedBytes`：曾看过的副本缓存淘汰后重开**重新核验**的字节；
- `hiddenUnviewedBytes`：整批已读入但未打开查看的副本字节；
- `kept`：当前保留的校验结果数；`evictedCount/evictedBytes`：淘汰结果数与字节；
- 每次判定的实测等待 `waitMs`（限 **700 ms**），以及缓存命中/未命中次数。
- 缓存键含 `index + document 长度 + signature`，同位置换入新副本时旧判定天然失效，不会误用。

## 本地启动

要求 Node 22（仓库在 Node 22.14 / npm 10.9 下验证）。

```bash
npm ci            # 或 npm install
npm run dev       # 开发服务器：http://127.0.0.1:5173
npm run build     # 类型检查 + 产出 dist/（相对路径，可静态托管，含 dist/bulletins/）
npm run preview   # 本地预览构建产物：http://127.0.0.1:4173
```

### Docker 一键启动

```bash
docker compose up --build
# 打开 http://localhost:8080 ，容器内 nginx 直接服务 dist/
```

多阶段 `Dockerfile`：Node 构建 → nginx 静态托管；`bulletins/` 材料随 `dist/` 一并进入镜像。
也可把 `dist/` 放到任意静态服务器/对象存储。

> 说明：本隔离容器内无 Docker 守护进程，未能实跑镜像构建；已实跑 `npm run build` 验证构建产物，
> Dockerfile/nginx.conf 为标准纯静态托管配置。

### 测试账号

本应用是**纯前端静态应用**，无登录、无后端、无账号体系；所有状态（审定、发布快照、采用记录、计量）
保存在浏览器 `localStorage`。无需任何测试账号，打开即用。展签发布台点“重置”、巡展接收页点
“清除采用记录（本机演示）”可清空对应本地状态。

## 验证方式与实际结论

### 1. 展签发布台（860×680 Chromium）

```bash
npm run build && npm run verify
```

`scripts/verify.mjs` 自动起 `vite preview`，完成两轮冷开验收与安全审计。最近一次实跑
（报告 `test-results/verify-report.json`，日志 `test-results/desk-run.log`）结论 **全部通过 ✅**：

| 验证项 | 时限/预期 | 实测 | 结果 |
| --- | --- | --- | --- |
| 第一轮首份公开预览可核对 | ≤ 900 ms | 46 ms（挂钟）/ 埋点 0.40 ms | 通过 |
| 第二轮冷开首份可核对 | ≤ 900 ms | 91 ms | 通过 |
| 逐份切换（L2–L6）正确呈现 | 每份 ≤ 450 ms | 最大 22 ms | 通过 |
| 收紧后已打开预览更新 | ≤ 1200 ms | 29 ms | 通过 |
| 第一轮实际过筛 | 1 份 / 368 字节 | 同 | 通过 |
| 第二轮会话内重处理 | 12 份次 / 3934 字节 | 同 | 通过 |
| 批量审定 / 收紧复核处理量 | 各 6 份 | batch=6，recheck=6 | 通过 |
| 公开节点白名单 + 零属性 + 无内部泄漏 | 全部满足 | 0 异常节点 | 通过 |
| 跨站请求 | 0 | 0 | 通过 |

### 2. 巡展副本接收（860×680 Chromium，限 700 ms）

```bash
npm run build && npm run verify:bulletin
```

`scripts/bulletin-verify.mjs` 自动起 `vite preview`，按题目脉络跑三轮
（报告 `test-results/bulletin-verify-report.json`，日志 `test-results/bulletin-run.log`，
界面截图 `test-results/bulletin-*.png`）。最近一次实跑结论 **全部通过 ✅**：

- **第一轮（冷开，单看第一份即退出）**：首份挂钟 **188 ms**（埋点约 14 ms）给出完整
  “签认有效 + 格式合规 + 可采用”判定；实际验签 **132 字节**，已读未看 **747 字节**，保留结果 1 份。
- **第二轮（冷开，顺序连看 6 份 + 同名旧版，回到首份，再采用、重开）**：
  - 各次换份挂钟最大 **40 ms**、同名旧版切换同量级，全部远低于 700 ms；
  - 7 份首看累计实检 **879 字节**（各份 132/132/124/118/109/132/132）；
  - 成因逐份核对：副本 1/2/6 可采用；副本 3（自称已确认的草稿）与副本 5（缺段）签认无法核实；
    副本 4（真实签认但含 `<section>`）需改为公开格式；第 7 份同名旧版按 **r1** 浏览且签认有效；
  - 缓存容量始终为 **4**：连看后淘汰 3 份（388 字节），回首份时首份已被淘汰、**重新核验 132 字节**，
    累计淘汰 4 份（506 字节）；保留期内重开命中缓存、验签字节零增长；
  - 采用副本 1（r2），快照保留 `<strong>展签</strong>` 段落与 `<ul><li>开放</li></ul>` 列表，
    采用按钮随即停用；冷开重开后采用记录仍在，坏副本仍不可采用、不能覆盖。
- **第三轮（同一会话换件批，保留同名旧版）**：
  - 换入件 A **字面完全符合公开排版但内容被替换并沿用旧签名** → 判 `signature-invalid`
    （签认与实际内容不一致），不可采用；
  - 换入件 B **真实签认但格式不合规（`<section>`）** → 判 `format-nonpublic`，不可采用；
  - 拼接件（两个包拼到一起）→ `document-unparseable`，不可采用；
  - 同名旧版 r1 仍可正常浏览；第二轮已采用的 **r2 快照原封不动，三类坏副本均未覆盖**，
    合法段落与列表完整保留。

> 数值随机器波动，以 `test-results/` 下当次报告为准；任一断言失败时脚本以非零码退出。

## 目录结构

```
public/bulletins/       随站核验材料（trust.json 公钥、copies.json 副本批、README）
src/
  core/sanitizer.ts     发布台公开过筛器（白名单/内部子树/容器分级/收紧/统计）
  core/staffView.ts     发布台馆员视图（保留内部备注、中和危险内容）
  core/storage.ts       发布台 localStorage 持久化与计数模型
  data/labels.ts        6 份合成展签样本（双修订）与收紧规则
  bulletin/verify.ts    巡展副本核验核心（ECDSA 验签 + 严格公开格式 + LRU 计量）
  bulletin/adoption.ts  巡展采用记录存储（不合规件无法写入/覆盖）
  bulletin/BulletinDesk.tsx  巡展副本接收页（状态、成因、采用、计量出口）
  App.tsx               两个工作台导航 + 展签发布台状态流
  main.tsx / style.css
scripts/verify.mjs          发布台 860×680 两轮自动化验证
scripts/bulletin-verify.mjs 巡展副本 860×680 三轮自动化验证（700 ms 时限）
Dockerfile / nginx.conf / docker-compose.yml   静态托管容器化
```

样本中的内部备注（台布、借展编号、清点事项等）与巡展副本正文均为虚构词句，仅用于演示核验效果。
