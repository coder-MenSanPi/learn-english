# Learn English · 英语学习助手

纯前端英语精读跟读工具。粘贴文章、划选生词、AI 释义与 TTS 朗读、倍速听力跟读，学习记录全部保存在本地。

![Python](https://img.shields.io/badge/Python-3.8+-blue)
![License](https://img.shields.io/badge/License-MIT-green)

## 功能

- **划选生词** — 拖拽选中单词或词组，一键学习释义
- **AI 释义** — DeepSeek 提供中文释义、例句与用法说明
- **TTS 朗读** — 支持火山引擎 / MiniMax 语音合成
- **听力跟读** — 0.5× / 0.7× / 1.0× 倍速播放整句
- **对话记录** — 左侧栏保存每次学习，DeepSeek 自动总结命名
- **本地持久化** — 数据存在项目 `db/` 目录，复制整个文件夹即可换机继续用
- **局域网访问** — 启动后手机可通过同一 Wi-Fi 访问

## 快速开始

### 1. 克隆项目

```bash
git clone https://github.com/coder-MenSanPi/learn-english.git
cd learn-english
```

### 2. 配置 API Key

API Key **不在前端输入**，统一在项目根目录 `.env` 配置，由 `server.py` 代理转发，避免泄露。

```bash
cp .env.example .env
# 编辑 .env 填入密钥后重启 server.py
```

| 变量 | 说明 |
|------|------|
| `DEEPSEEK_API_KEY` | DeepSeek 翻译 / 释义 / 对话总结 |
| `MINIMAX_API_KEY` | MiniMax TTS |
| `VOLC_APP_ID` + `VOLC_ACCESS_KEY` | 火山 TTS（app 模式，推荐） |
| `VOLC_API_KEY` | 火山 TTS（apikey 模式，需设 `VOLC_AUTH_MODE=apikey`） |

前端 **设置** 中仍可调整模型、音色、语速等非敏感选项。

### 3. 启动服务

```bash
python3 server.py
```

浏览器打开：**http://127.0.0.1:8081**

> **必须用 `server.py`**，不要用 `python3 -m http.server`（否则无法读写 `db/` 目录，也无法代理 API）。

自定义端口：

```bash
PORT=8080 python3 server.py
```

## 使用流程

1. 点击 **新建对话**（或继续历史对话）
2. 粘贴英文文本 → **解析文本** → 划选生词
3. **学习生词** 查看释义并朗读 → **听力练习** 跟读整句

## 数据目录

```
db/
├── sessions/           # 对话记录（每条一个 .json）
├── records/            # 单词释义缓存
├── audio/              # TTS 音频（.mp3）
└── current_session.json
```

**换电脑**：复制整个项目文件夹（含 `db/`）到新机器，运行 `python3 server.py` 即可恢复全部学习记录。

## 项目结构

| 文件 | 说明 |
|------|------|
| `server.py` | 本地服务（静态页面 + 数据 API + TTS / DeepSeek 代理） |
| `index.html` | 页面入口 |
| `app.js` | 核心业务逻辑 |
| `store.js` | 前端存储接口（读写 `db/`） |
| `styles.css` | 样式 |
| `proxy.py` | 独立 TTS 代理（旧版，已被 `server.py` 整合，可忽略） |
| `db/` | 本地数据库目录（运行时自动创建） |

## 环境要求

- Python 3.8+（仅标准库，无需 pip 安装依赖）
- 现代浏览器（Chrome / Firefox / Safari / Edge）
- DeepSeek API Key（必需，用于释义与总结）
- 火山引擎或 MiniMax API Key（至少配置一个，用于 TTS 朗读）

## License

MIT
