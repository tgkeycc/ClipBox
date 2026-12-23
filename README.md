<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./public/logos/squirrel-ink-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./public/logos/squirrel-ink-light.svg" />
    <img src="./public/logos/squirrel-ink-light.svg" alt="ClipBox Logo" width="84" height="84" />
  </picture>
</p>

<h1 align="center">ClipBox</h1>

<p align="center">
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-MITNC--1.0-red.svg" alt="License: MITNC-1.0" />
  </a>
  <a href="https://github.com/tgkeycc/ClipBox-Extension">
    <img src="https://img.shields.io/badge/Browser_Extension-ClipBox--Extension-141413.svg" alt="ClipBox Browser Extension" />
  </a>
</p>

> 免费零成本的灵感收藏夹（Cloudflare Workers + D1 + Workers AI），支持 iOS 快捷指令与 [官方浏览器插件](https://github.com/tgkeycc/ClipBox-Extension) 一键存链接/截图、AI 自动摘要与 OCR 识字。

<p align="center">
  <img src="./docs/preview.jpg" alt="ClipBox 界面预览" width="100%" />
</p>

## 项目简介

平时在手机上刷 **公众号、小红书、抖音、知乎、X、B站或普通网页** 时，经常遇到想保留下来、回到电脑上再细看或整理的内容。市面上现成工具大多需要订阅付费，自托管又往往需要买服务器或绑卡开通对象存储。

**ClipBox** 就是为了解决这个问题而生的极简个人收藏工具：
- 手机端配合 **iOS 快捷指令**（系统分享菜单 / 轻点背面一键截屏），不打断阅读即可把链接或截图静默发送到自己的收藏夹；
- 服务端完全跑在 **Cloudflare Workers + D1 (SQLite) + Workers AI** 免费套餐上，单仓一体、零运维、无需开通 R2，并自带 AI 中文摘要、截图 OCR 识字、自动打标签和去重；
- 电脑端与手机端浏览器打开即可随时按平台、标签、未读/已读状态和全文搜索来消化收藏。

> 🤖 **开发说明**：本项目由 **AI 协作开发** 完成（从架构设计、前后端编码、Workers AI 集成到 Cloudflare 一键部署配置均通过 AI 辅助构建）。欢迎提出 Issue、PR 或基于本项目二次定制。

---

## 一键部署到 Cloudflare（推荐，零命令行）

<a href="https://deploy.workers.cloudflare.com/?url=https://github.com/tgkeycc/ClipBox" target="_blank" rel="noopener noreferrer">
  <img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare" />
</a>

点击按钮后，Cloudflare 会自动完成全部流程（无需本地安装 Node 或终端命令）：
1. 自动将仓库克隆到你的 GitHub 账号
2. **自动创建免费 D1 数据库**、绑定 **Workers AI**
3. **自动执行数据库迁移**并部署上线
4. 打开生成的网址 → **首次初始化设置登录密码** → 进入后台左下角 **「⚙️ 设置」** 复制自动生成的 `API_TOKEN` → 即可开始使用！

---

## 核心特性

- **100% 免费且无需绑卡**：仅使用 Cloudflare Workers、D1 和 Workers AI 免费套餐（硬上限熔断，超额不扣费）。
- **0 环境变量**：首次打开网页设置登录密码，系统自动生成用于快捷指令的 `API_TOKEN`，所有设置统一在后台 **「⚙️ 设置」** 中管理。
- **中文互联网平台深度适配**：
  - 自动清洗 **小红书 / 抖音 / 公众号 / 知乎 / B站 / X (Twitter)** 分享口令并提取真实链接与平台分类。
  - X 推文自动解析作者、正文与配图；普通网页与公众号自动抓取标题与封面缩略图（内置 Worker 代理绕开防盗链，不占 D1 空间）。
- **免费 Workers AI 智能整理**：
  - 链接/文章后台自动生成中文核心摘要与分类标签。
  - 手机截图后台自动 **OCR 识字**、生成标题与摘要，支持在搜索框直接搜截图里的文字。
  - 内置每日定时任务（Cron Trigger `15 0 * * *`），当天免费 AI 额度耗尽或超时未完成的条目会在次日额度重置后自动补跑。
- **精准去重**：自动展开 `xhslink.com`、`b23.tv`、`v.douyin.com`、`t.co` 等短链并剥离追踪参数，配合数据库唯一索引防止连点或换参数重复入库。
- **多端舒适阅读**：
  - **瀑布流 / 网格** 一键切换，桌面端按屏幕宽度自适应 2~5 列，手机端左侧抽屉式侧边栏。
  - **深色 / 浅色模式**、自定义标签筛选、备注编辑、未读/已读管理与 **全部已读 / 清空已读** 批量操作。
  - 电脑端支持任意位置直接 **`Cmd/Ctrl + V`** 粘贴链接或截图入库。

---

## 绑定自己的自定义域名（可选，国内直连秒开）

一键部署完成后，如果你有托管在 Cloudflare 的域名：
1. 进入 Cloudflare 控制台 → **Workers & Pages** → 点击你的 `clipbox` Worker
2. 进入 **Settings** → **Domains & Routes** → 点击 **Add** → 选择 **Custom Domain**
3. 输入你的子域名（如 `clip.yourdomain.com`），Cloudflare 会自动配置 DNS 并签发免费 HTTPS 证书。

---

## iOS 快捷指令配置

登录 ClipBox 后，点击左下角 **「系统设置」** 即可一键复制专属的 **`API_URL`**（`https://你的域名/api/collect`）和 **`API_TOKEN`**。

### 方式一：一键导入官方快捷指令（推荐）

| 快捷指令 | 用途 | 导入链接 |
| :--- | :--- | :--- |
| **保存到 ClipBox** | 存链接 / 分享口令（开启「在共享表单中显示」，无输入时自动读取剪贴板） | [一键添加到快捷指令](https://www.icloud.com/shortcuts/690136405a524a26be0c9d4cfb30f02c) |
| **截屏到 ClipBox** | 一键截屏上传（推荐绑定「轻点背面两下」或悬浮球「轻点两下/长按」） | [一键添加到快捷指令](https://www.icloud.com/shortcuts/2f3770e04aff4f43948e7feede2504dd) |

导入时会弹窗引导填写 `API_URL` 与 `API_TOKEN`；若暂未填写，也可先跳过设置，稍后在快捷指令编辑页按顶部注释填入。

### 触发方式

- **悬浮球（辅助触控）**：进入 iPhone **设置 → 辅助功能 → 触控 → 辅助触控 → 自定操作**，将「轻点两下 / 长按」直接绑给快捷指令（不弹菜单、不遮挡截图）。
- **轻点背面**：进入 iPhone **设置 → 辅助功能 → 触控 → 轻点背面**，可按需将「轻点两下 / 三下」绑定快捷指令（日常偶有误触）。

### 方式二：手动配置（可选）

1. **存链接 / 分享口令**（在快捷指令信息中开启「在共享表单中显示」，无输入时选「获取剪贴板」）：
   - `获取 URL 内容` → 方法 `POST` → 头部 `Authorization: Bearer 你的API_TOKEN` → 请求体 `JSON` → 添加文本字段 `text = 输入快捷指令的信息`。
2. **一键截屏上传**（推荐在 iPhone **设置 → 辅助功能 → 触控 → 轻点背面** 中绑定）：
   - `截屏` → `调整图像大小`（宽度 `1080`，高度自动）→ `转换图像`（格式 `JPEG`，质量约 `60%`，单张约 150~250 KB，上限 900 KB）→ `获取 URL 内容`（方法 `POST`，头部 `Authorization: Bearer 你的API_TOKEN`，请求体选 `文件` 并选择 `转换后的图像`）。

---

## 浏览器插件（Chrome / Edge / Arc）

电脑端推荐使用官方配套浏览器扩展 **[ClipBox-Extension](https://github.com/tgkeycc/ClipBox-Extension)**：
- 直接从当前已打开的标签页提取标题、高清封面与正文摘录，轻松绕过 B 站、小红书、Linux.do、微信公众号、知乎、X 等平台的云端抓取限制；
- 支持一键 **Retina 高清截屏归档（AI 识图）**、**网页右键速存**（网页 / 选中文字 / 链接 / 图片）与 **快捷键静默秒存**；
- 详见插件仓库：[github.com/tgkeycc/ClipBox-Extension](https://github.com/tgkeycc/ClipBox-Extension)。

---

## 命令行手动部署（可选）

```bash
git clone https://github.com/tgkeycc/ClipBox.git clipbox
cd clipbox
npm install
npx wrangler login
npx wrangler d1 create clipbox-db
# 将输出的 database_id 填入 wrangler.jsonc
npm run deploy
```

---

## Cloudflare Workers Free 免费额度参考

只要账号保持在默认的 **Workers Free** 套餐，所有服务均采用硬上限熔断机制，超额只会暂停至次日 UTC 00:00 重置，**不会产生任何费用**：

| 服务 | 免费额度 |
| :--- | :--- |
| **Workers** | 100,000 次请求 / 天 |
| **D1 数据库** | 500 万行读 / 天、10 万行写 / 天、单库 500 MB（按宽 1080 + 60% JPEG 约可存 2,000~3,000 张截图，可在「⚙️ 设置」查看实时用量） |
| **Workers AI** | 10,000 Neurons / 天（超额时正常保存收藏，并于次日 UTC 00:15 自动补跑 AI 摘要） |

> 💡 **老版本升级提示**：若你从早期未拆分图片表的旧版本升级，且库内已存有数百张大图，执行 `wrangler d1 migrations apply` 前建议先清理不再需要的已读大图，避免单条迁移语句触及 D1 执行时长上限。

## License

本项目遵循 **[MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE)** 协议（源自 [the-shop/mitnc](https://github.com/the-shop/mitnc)）。
