# 本地开发指南

## 启动

安装 Node.js 24.12 或更高版本。在项目根目录执行：

```powershell
npm ci
npm run dev
```

打开 <http://127.0.0.1:3000>。服务端监听文件变化，修改聊天界面的 TSX 后运行 `npm run build` 并刷新页面。若端口被占用，可在启动前设置 `$env:PORT = "3001"`。

## 接入 DeepSeek

将 `.env.example` 复制为 `.env`，填写 `DEEPSEEK_API_KEY` 后重启。可用 `DEEPSEEK_MODEL` 更换模型。密钥仅保存在本地配置中。

## 代码入口

| 文件                                         | 用途                                 |
| -------------------------------------------- | ------------------------------------ |
| [src/App.tsx](src/App.tsx)                   | 发送当前会话消息并显示流式回复       |
| [server/index.ts](server/index.ts)           | 启动服务并连接各后端模块             |
| [server/intent.ts](server/intent.ts)         | 定义对话角色、指令拆分和工具选择规则 |
| [server/agent.ts](server/agent.ts)           | 调用模型、执行工具并生成回复         |
| [server/task-store.ts](server/task-store.ts) | 读写 SQLite 任务与完成记录           |
| [server/knowledge.ts](server/knowledge.ts)   | 切分、索引和检索知识片段             |
| [server/sessions.ts](server/sessions.ts)     | 管理独立会话和聊天记录               |
| [server/memory.ts](server/memory.ts)         | 提取、去重及检索长期记忆             |
| [server/context.ts](server/context.ts)       | 两级上下文压缩及增量摘要             |
| [server/followups.ts](server/followups.ts)   | 定时回访及事件调度                   |
| [server/personal.ts](server/personal.ts)     | 个人记忆、每周回顾及执行记录接口     |
| [server/openapi.yaml](server/openapi.yaml)   | 任务 API 定义                        |

## 导入和查询资料

项目仓库提供了两份示例 PDF，并附有对应的 Markdown 文本。把可复制文字的 PDF 提取成 Markdown 或 TXT 后，即可走同一导入流程。导入前可在文本标题中标注 PDF 页码。

```powershell
npm run knowledge:import -- "examples/每周回顾手册.md" "examples/三栏读书笔记.md"
npm run knowledge:search -- "每周回顾的三步是什么？"
```

首次导入会下载量化中文 Embedding 模型到 `data/embedding-cache`，后续在本地计算向量。CLI 检索无需 DeepSeek API 密钥，同一路径的文档内容变化后可重新导入。

任务、完成记录、知识库索引、会话历史、长期记忆、历史摘要及回访事件保存在 `data/todo.sqlite` 中。若存在旧 `data/tasks.json`，服务会在第一次启动时导入一次。前端根据会话 ID 读取历史消息，刷新页面后可继续当前会话。服务运行期间会自动处理到期回访事件。

## 本地检查

```powershell
npm test
npm run typecheck
npm run lint
npm run build
```
