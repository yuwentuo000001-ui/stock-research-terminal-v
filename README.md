# 股票投研看板（GitHub Pages 独立版）

一个完全独立、零成本、自动更新的模块化股票看板：纯静态网页（无需构建），托管在 **GitHub Pages**，由 **GitHub Actions** 在每个交易日收盘后自动刷新数据。不依赖任何付费服务或 API Key。

包含：自选股栏、总览对比（可排序表格 + 累计涨跌幅曲线）、5 个可拖拽模块（股价波动 / 财报数据 / 财报分析 / 估值与催化 / 情报搜集），支持深色/浅色模式，布局自动保存在浏览器本地。

初始数据为 2026 年 12 月 18 日收盘的已核实数据（英伟达、英特尔、甲骨文、SK 海力士、特斯拉），上传后第一天即可直接使用。

## 三步免费部署

1. **新建仓库**：登录 GitHub，点右上角 **+ → New repository**，填写仓库名（例如 `stock-dashboard`），选择 **Public**（免费账户的 GitHub Pages 需要公开仓库），点 **Create repository**。
2. **上传文件**：解压本压缩包，把里面的全部内容（包括隐藏的 `.github` 文件夹和 `.nojekyll`）上传到仓库根目录。网页上传：仓库页面 **Add file → Upload files**，把文件拖进去后点 **Commit changes**。
   - 如果网页上传漏掉了 `.github` 文件夹，可在仓库里点 **Add file → Create new file**，文件名输入 `.github/workflows/update-and-deploy.yml`，粘贴该文件内容后提交。
   - 或者用命令行：`git init && git add -A && git commit -m "init" && git branch -M main && git remote add origin <仓库地址> && git push -u origin main`
   - 注意：默认分支需为 `main`。
3. **开启 Pages 并运行一次**：进入仓库 **Settings → Pages**，在 **Build and deployment → Source** 选择 **GitHub Actions**。然后到 **Actions** 标签页，左侧选择「更新数据并部署到 GitHub Pages」，点 **Run workflow → Run workflow**。运行完成后，Pages 设置页会显示访问地址，形如 `https://<用户名>.github.io/<仓库名>/`。

如果 Actions 标签页提示工作流被禁用，点一下启用即可。

## 日常使用

- **自动更新**：每个工作日 21:30 UTC（即北京时间次日 05:30，对应美东收盘后）自动抓取最新收盘价、周线、52 周区间、市值、市盈率、现金流、现金/债务、分析师目标价、季度财报、下次财报日期和新闻，写回 `data/stocks.json` 并重新部署。
- **手动刷新**：仓库 **Actions → 更新数据并部署到 GitHub Pages → Run workflow**。
- **增删股票**：在 GitHub 上打开 `data/config.json`，点铅笔图标编辑 `watchlist`：
  - 删除一只股票：删掉对应的那一段 `{ ... }`。
  - 新增一只股票：复制一段并修改，例如：
    ```json
    { "ticker": "AAPL", "name": "苹果", "currency": "USD", "exchange": "NASDAQ", "note": "消费电子" }
    ```
    `ticker` 使用 Yahoo Finance 代码（美股直接写代码；韩股加 `.KS`，如 `005930.KS`；港股加 `.HK`，如 `0700.HK`）。
  - 提交后，新股票会先显示「待更新」，下一次自动或手动刷新后就会出现数据。「财报分析」为人工整理内容，自动更新不会覆盖；新股票可在 `data/stocks.json` 中自行补充 `analysis`。

## 交互 K 线与 TradingView

- 「股价波动」模块默认显示 **交互 K 线**：由看板原生绘制，读数栏固定在图表上方（日期、收盘价、涨跌幅、开 / 高 / 低 / 成交量），价格区与成交量区分栏显示，任何标签都不会压在 K 线上。
  - 支持 日K / 周K 与 1月 / 3月 / 6月 / 1年 切换，并绘制 MA5 / MA20。
  - 电脑上鼠标悬停、手机上左右拖动或按住图表，可逐根查看 K 线：当前 K 线会高亮（竖向十字线、横向价格虚线、高亮带、收盘价圆点），右侧价格轴显示高亮价格标签，底部显示日期标签，上方读数栏同步显示该 K 线的收盘价与相对上一根的涨跌幅。每切换一根 K 线会触发一次轻微震动（仅支持 `navigator.vibrate` 的浏览器，如 Android Chrome；iOS Safari 不向网页开放震动）。
  - 手机上上下滑动仍可正常滚动页面。
  - 数据：美股、港股来自腾讯证券公开 K 线（前复权）；接口不可用时，追踪股票回退到 `data/stocks.json` 中每日更新的日 K 数据（`ohlcv`）。SK 海力士（韩股）使用本地每日更新的日 K 数据。
- 美股可切换到 **TradingView** 图表组件（已设置 `hide_legend: true`，隐藏图内左上角图例）。行情可能有延迟（例如美股约 15 分钟），以交易所为准。
- 「总览对比」顶部有一条 TradingView 实时报价滚动条，展示自选股的最新价格。
- **tvSymbol（可选）**：data/config.json 中每只股票可填写 TradingView 代码，格式为“交易所:代码”，例如 NASDAQ:NVDA、NYSE:ORCL、KRX:000660。不填时会自动推断：.KS / .KQ 对应 KRX，.HK 对应 HKEX，无后缀的美股直接使用原代码。
- 旧版本保存在浏览器中的「实时行情 / 历史复盘」选择会自动迁移为「交互 K 线」。
- 注意：韩国（KRX）、香港（HKEX）交易所的行情因授权限制无法在 TradingView 免费嵌入组件中显示，因此这些股票只显示交互 K 线，并附上在 TradingView 网站查看的链接。

## 搜索美股与港股

- 顶部搜索框可搜索全部美股（NASDAQ / NYSE / AMEX，含 ETF，约 12,000 只）和全部港股（主板、创业板、ETF、房地产信托基金，约 3,200 只，不含窝轮、牛熊证、债券和人民币柜台）。
- 支持股票代码（`AAPL`、`0700`、`700`、`0700.HK`）、简体或繁体中文名（`腾讯`、`騰訊`、`苹果`）和英文名；下拉框内可按 全部 / 美股 / 港股 筛选。电脑上按 `/` 可直接聚焦搜索框，用 ↑ ↓ 选择、Enter 打开、Esc 关闭。
- 搜索到原本追踪的股票（如 NVDA）会直接打开它的完整看板；其他股票会在看板内打开：
  - **美股**：腾讯证券公开行情报价 + TradingView 的 K 线、财务、公司资料和新闻组件；也可切换到本地绘制的 K 线。
  - **港股**：港股无法在 TradingView 免费嵌入组件中显示，因此使用腾讯证券公开行情，在看板内直接显示报价、市盈率、市净率、市值和前复权日 K / 周 K（蜡烛图或收盘线）。
  - 搜索打开的股票没有人工整理的中文财报分析，页面会说明这一点，并提供 TradingView、Yahoo Finance、雪球、东方财富、SEC / 披露易等链接。
- 点击 **+ 加入自选** 可把搜索到的股票固定到顶部自选栏，保存在浏览器本地（localStorage），刷新后仍在；点 × 或「已加自选」可移除。
- 名单文件 `data/universe.json` 由 `scripts/build_universe.py` 从 NASDAQ Trader 与港交所证券名单生成，每次自动更新时一并刷新；上游下载失败时保留旧名单，不影响部署。

## 财报档案 · 分公司卡片

原「财报分析」模块升级为「财报档案 · 分公司卡片」（模块 id 仍为 `analysis`，已保存的布局不受影响）：

- 「当前公司 / 全部公司分类」切换；「全部公司分类」按 英伟达、英特尔、甲骨文、SK 海力士、特斯拉 分组展示，并可用公司按钮快速跳转。
- 类型筛选：全部 / 季报 / 年报 / 业绩快报。
- 卡片只展示核心指标（营收及同比、净利润或营业利润、毛利率等）和一句中文结论；点击卡片打开详情弹窗。
- 弹窗有两个标签：「中文翻译与完整明细」（中文摘要、亮点、财务明细表、指引与风险，并提供「全文网页翻译」按钮）和「英文原件留存」（英文标题、表格、提交日期、Accession Number、英文要点与财务科目，提供「打开官方英文原件 (SEC / IR)」和「复制英文原文摘要」）。按 Esc、点 × 或点背景可关闭。
- 搜索打开的美股：由浏览器直连 SEC EDGAR 公告和 `data/sec_xbrl.json` 动态生成卡片，表格科目与 8-K 事项自动译为中文；中概股等只提交 6-K 的外国公司，其 6-K 标为「公告 6-K」。
- 搜索打开的港股：显示港交所披露易中英文公告入口卡片。
- 数据：`data/earnings_archive.json`，由 `python scripts/build_earnings_archive.py` 根据 `stocks.json`、SEC 公告和 SEC XBRL 生成（`--offline` 时使用已核实的 8-K 附件文件名）。

## 美联储 FOMC 会议

新增第 7 个可拖拽、可折叠的模块「美联储 FOMC 会议」（模块 id `fomc`）。之前保存过 5 或 6 个模块布局的浏览器会自动把新模块追加到末尾，原有顺序不变。预置股票和搜索打开的美股/港股页面都会显示该模块。

- 顶部摘要：当前联邦基金利率目标区间、最近一次决议，以及下次会议日期、决议公布的北京时间和倒计时。
- 全年时间线：2026 年与 2027 年各 8 次会议。已召开的节点用实心圆点并标出决议（维持 / 加息 / 降息）和目标区间；未召开的节点用虚线圆点并标出日期和北京时间；◆ 表示该次会议公布经济预测摘要（点阵图）。点击节点会滚动并高亮对应卡片。时间线随「年份」筛选切换。
- 筛选：年份（全部 / 2026 年 / 2027 年）、状态（全部 / 已召开 / 未召开）、决议与类型（全部 / 降息 / 加息 / 维持利率 / 含点阵图 (SEP)）。
- 已召开卡片：状态、决议与目标区间、是否含点阵图、美国会议日期、北京时间决议公布时间、中文核心摘要和投票结果；点击打开详情弹窗，含「中文核心要点」（决议摘要、目标区间、变动幅度、投票、按主题翻译的要点，以及声明 / 新闻发布会 / SEP / 纪要链接）和「英文原件留存」（官方英文声明全文、官方声明 / 发布会 / SEP / 纪要链接、「复制英文原文」、「网页全文中译」）。
- 未召开卡片：清楚写出美国会议日期与北京时间决议公布时间（夏令时为次日 02:00，冬令时为次日 03:00）、倒计时，内容只写「暂时未开启会议」；点击可查看日程详情与美联储官网日程链接。
- 数据：`data/fomc.json`，由 `python scripts/update_fomc.py`（仅标准库）从美联储官网 https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm 及各次会议官方声明解析生成，GitHub Actions 每日自动同步；下载失败时保留旧文件。

## 美国非农数据（NFP）

新增第 8 个可拖拽、可折叠的模块「美国非农数据（NFP）」（模块 id `nfp`），版式与交互和「美联储 FOMC 会议」模块一致。之前保存过 5、6 或 7 个模块布局的浏览器会自动把新模块追加到末尾，原有顺序不变。预置股票和搜索打开的美股/港股页面都会显示该模块。

- 按**公布年份**归类：2026 年 12 期（2026 年 1 月 9 日公布的 2025 年 12 月非农 … 2026 年 12 月 4 日公布的 2026 年 11 月非农），2027 年 12 期（2027 年 1 月 8 日公布的 2026 年 12 月非农 … 2027 年 12 月 3 日公布的 2027 年 11 月非农），均来自 BLS 官方存档与发布日程。
- 顶部摘要：最新一期非农新增（首次公布值）、失业率、平均时薪，以及下次公布的北京时间和倒计时。
- 全年时间线：每期一个节点，节点上方为公布月份，日期为美国公布日期；已公布节点按就业表现着色并标出新增非农，未公布节点用虚线圆点并标出北京时间。点击节点会滚动并高亮对应卡片。
- 筛选：年份（全部 / 2026 年 / 2027 年）、状态（全部 / 已公布 / 未公布）、就业表现（全部 / 强劲 (≥15万) / 温和 (5–15万) / 偏弱 (<5万，含减少)）。
- 已公布卡片：已公布、新增非农（万人与 K）、失业率、数据所属月份、美国公布日期与北京时间（夏令时 20:30，冬令时 21:30）、新增非农 / 失业率 / 时薪环比 / 时薪同比、中文核心摘要；点击打开详情弹窗，含「中文核心要点」（首次公布值、当前修正后数值、失业率、平均时薪、劳动参与率、前值修正英文原文）和「英文原件留存」（BLS 官方英文新闻稿正文、官方新闻稿与发布日程链接、「复制英文原文」、「网页全文中译」）。
- 未公布卡片：清楚写出数据所属月份、美国公布日期与北京时间、倒计时，内容只写「暂时未公布数据」；点击可查看日程详情与 BLS 官方发布日程链接。
- 数据：`data/nfp.json`，由 `python scripts/update_nfp.py`（仅标准库）从 BLS 官方发布日程 https://www.bls.gov/schedule/news_release/empsit.htm 、存档新闻稿 https://www.bls.gov/bls/news-release/empsit.htm 与 BLS 公共数据 API 生成，GitHub Actions 每日自动同步；下载失败时保留旧文件。bls.gov 网页对部分自动访问返回 403 时，脚本会改读 Internet Archive 保存的同一 bls.gov 页面快照。

## 文件说明

| 文件 | 作用 |
| --- | --- |
| `index.html` / `styles.css` / `app.js` / `kline.js` | 看板页面（纯静态，无构建步骤）；`kline.js` 为交互 K 线组件 |
| `data/config.json` | 自选股列表（名称、货币、交易所、备注） |
| `data/stocks.json` | 看板数据（价格、周线、季度财报、分析、估值、新闻） |
| `search.js` | 搜索框与搜索打开的美股/港股视图 |
| `data/universe.json` | 搜索用的美股 + 港股名单 |
| `sec.js` | 「SEC 官方公告」模块：浏览器直连 SEC EDGAR 读取最新公告，展示官方 XBRL 财报 |
| `data/sec_cik.json` | 美股代码 -> SEC CIK 对照表（来自 SEC company_tickers.json） |
| `data/sec_xbrl.json` | 各公司核心 XBRL 财务科目（由 SEC companyfacts 批量包压缩生成；XBRL 接口不允许浏览器跨域读取） |
| `data/sec_filings.json` | 追踪中美股的 SEC 公告快照（浏览器无法直连 SEC 时的兜底） |
| `earnings.js` | 「财报档案 · 分公司卡片」模块与财报详情弹窗 |
| `data/earnings_archive.json` | 按公司分类的财报档案（5 家追踪公司，每家 9 张卡片） |
| `scripts/build_earnings_archive.py` | 生成 `data/earnings_archive.json` |
| `fomc.js` | 「美联储 FOMC 会议」模块：时间线、筛选、会议卡片与详情弹窗 |
| `data/fomc.json` | 2026 / 2027 年 FOMC 会议日程、决议、投票与官方声明原文 |
| `scripts/update_fomc.py` | 从 federalreserve.gov 生成 `data/fomc.json`（仅标准库） |
| `nfp.js` | 「美国非农数据（NFP）」模块：时间线、筛选、发布卡片与详情弹窗 |
| `data/nfp.json` | 2026 / 2027 年非农发布日程、首次公布与修正后数值、失业率、时薪、劳动参与率与官方新闻稿原文 |
| `scripts/update_nfp.py` | 从 bls.gov 生成 `data/nfp.json`（仅标准库） |
| `scripts/build_sec.py` / `scripts/sec_xbrl.py` | 生成上述 SEC 数据文件 |
| `scripts/build_universe.py` | 生成 `data/universe.json`（附繁简转换表 `scripts/t2s_*.txt`） |
| `scripts/update_data.py` | 每日更新脚本（yfinance + Google News RSS 回退，按字段安全合并） |
| `requirements.txt` | Python 依赖（仅 yfinance） |
| `.github/workflows/update-and-deploy.yml` | 自动更新与部署流程 |

## 本地预览（可选）

在项目目录运行 `python3 -m http.server 8000`，浏览器打开 `http://localhost:8000`。直接双击 `index.html` 会因为浏览器安全限制无法读取数据文件。

本地手动更新数据：`pip install -r requirements.txt && python scripts/update_data.py`。

## 说明

- 数据来自 Yahoo Finance，可能有延迟或个别字段缺失；抓取失败时会保留上一次的数据。
- GitHub 对长期无活动的仓库可能会暂停定时任务，届时在 Actions 页面重新启用即可。
- 本项目仅供信息参考，不构成投资建议。

## 数据真实性与来源透明度规范

- **零无来源静态点评**：已彻底清除 `stocks.json` 中的静态 `analysis`、`catalysts`、`balanceNote` 及无链接估计财报日；所有新闻条目均附来源名称与可验证原链，并区分「Yahoo Finance 自动抓取」与「已核验原链」。
- **收盘价与日期口径一致**：`scripts/update_data.py` 依据交易所 `marketState` 自动剔除未收盘盘中 K 线，确保 `price`、`lastCloseDate` 与 `ohlcv` 最后一根 100% 一致；总览页按各市场分别标明每只股票的真实已收盘日；美股财季截止日对齐 `data/sec_xbrl.json`（SEC EDGAR 官方 XBRL）。
- **财报档案自动更新**：`scripts/build_earnings_archive.py` 已接入 GitHub Actions 每日工作流，美股季度与全年核心数字直接取自 SEC 官方 XBRL，SK 海力士按单份官方新闻稿去重并附 `news.skhynix.com` 原链与发布日，详情弹窗明确区分「中文摘要（人工翻译自官方文件）」与「基于 SEC XBRL 官方数据自动整理」，并将英文标签页命名为「英文原文摘录（附官网原件链接）」。
- **宏观模块来源透明**：美联储 FOMC 明确标注「中文核心要点（人工翻译自美联储官方声明）」与「自动提取摘要（未人工校对）」；美国非农（NFP）在页面底部与详情弹窗如实披露经由 Internet Archive 保存的 BLS 官方页面快照通道（附可点击快照链接），并对失业率、平均时薪及其环比/同比并列展示初值与 BLS Public API 最新修正值。
- **缓存与更新失败提示**：各数据更新脚本在网络抓取失败回退缓存时写入 `stale`、`lastError` 与 `dataAsOf`，前端对应模块顶部以醒目提示条告知；SEC EDGAR 5 分钟会话缓存如实标为「SEC EDGAR 会话缓存（读取于 HH:MM）」。
