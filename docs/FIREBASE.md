# Firebase 配置与验证

## 初始化

1. 本项目使用 Firebase 项目 `personalfinanceanalytics`、Authentication 邮箱密码方式及 Cloud Firestore。邮箱账号仅由项目所有者在控制台创建，网站没有公开注册入口。
2. 复制 `.env.example` 为 `.env.local`，填写 Web 应用的 API key、authDomain、projectId、appId。开发 Emulator 可设 `VITE_FIREBASE_USE_EMULATORS=true`。这些 Web 配置用于定位项目，**不是访问控制密钥**；不要提交 service account 或私钥。
3. `firestore.rules` 只允许已登录且 UID 为 `iy5B6MYqhwWoYvnSJrXPePOR74d2` 的账号访问同 UID 路径。无需创建 `authorizedUsers` 文档。若在控制台重建账号导致 UID 改变，必须先更新规则中的 UID 并重新发布规则。
4. 使用 Firebase CLI 在测试项目部署规则和索引并验证，再考虑生产：

```bash
npx firebase login
npx firebase use YOUR_PROJECT_ID
npx firebase deploy --only firestore:rules,firestore:indexes
npm run build
npx firebase deploy --only hosting
```

上述命令是手工步骤；仓库没有执行生产部署。Hosting 配置启用 SPA fallback 和基础安全响应头。生产域名需要 HTTPS。

## 控制台逐项操作

1. 打开 [Firebase 控制台](https://console.firebase.google.com/)，新建项目或选择自己的项目。项目 ID 记下来。此网站不依赖 Google Analytics，创建时可以不启用。
2. 项目概览中点击 Web 图标 `</>` → 注册应用。昵称可写“个人财务分析中心”。本仓库已有 Hosting 配置，注册时无需重新生成项目文件。注册后在“项目设置 → 您的应用 → SDK 设置和配置 → Config”复制 `apiKey`、`authDomain`、`projectId`、`appId`，分别填写到根目录 `.env.local` 的四个 `VITE_FIREBASE_*` 项；`VITE_FIREBASE_USE_EMULATORS=false`。没有用到的 `measurementId` 不必填写。修改后重启 `npm run dev`。
3. Authentication → Sign-in method 只需启用电子邮件/密码。Authentication → Users 手动创建自己的账号，确认 User UID 与规则中一致。本站提供邮箱登录、退出、密码重置及会话恢复。
4. Authentication → Settings → Authorized domains：检查部署后使用的域名。本站不使用 Google 登录。
5. 左侧“Firestore Database → 创建数据库”：选择 `(default)` 数据库、Firestore Native/Standard，选定合适的地区，并选**生产模式**作为初始规则。不要用开放的测试模式承载财务数据；随后部署本仓库的 `firestore.rules`。
6. 在项目根目录运行下方规则部署命令。它会把本地的规则与索引部署到指定项目，覆盖控制台现有规则。登录账号的 UID 必须与规则一致。

```bash
npx firebase login
npx firebase deploy --project personalfinanceanalytics --only firestore:rules,firestore:indexes
```

7. 打开网站“设置与同步 → Firebase 云账本”，勾选同步范围，再用控制台创建的邮箱账号登录。刷新页面后，Firebase Auth 会恢复登录状态，网站自动连接云账本。
8. 无需手动创建 Firestore 文档；首次连接会写入必要的个人设置、分类和规则。云端批次撤销会删除该批次交易、分类记录、身份索引及关联，其他设备通过监听收到删除。
9. 先用虚构数据检查登录、导入、分类和重新打开后的同步。无误后再决定是否用云模式保存真实流水。本地账本不会自动上传到云端。
10. 如需上线网站，在项目根目录运行 `npm run build`，确认 `dist/` 生成，再运行 `npx firebase deploy --project YOUR_PROJECT_ID --only hosting`。部署后打开控制台显示的 `PROJECT_ID.web.app` 地址检查网站与图标。favicon 随 `dist/` 自动发布，不需要单独在 Firebase 上传。

仅在本机体验而不打算同步或上线时，以上 Firebase 步骤都不是必需的，直接使用本地账本即可。

## 数据范围与同步

首次连接先确认同步范围。云端规范化交易含日期、金额、币种、摘要、对手名称、银行名/账户别名、参考号、分类和关联。完整对方账号、原始列 JSON、PDF、密码、绝对路径与原始备注默认清空后写入 Firestore。对手名称、摘要和用户备注仍可识别个人财务行为，请自行评估是否使用云模式。

默认使用内存缓存；勾选“信任此设备”才启用持久多标签缓存。Firestore 是云模式的权威来源，本地模式不会自动上传。登出时取消监听并切换到独立本地账本。监听聚合 `fromCache` 和 `hasPendingWrites` 状态，不把本地待写当作服务器确认。云端导入要求在线，强身份使用在线事务；批次未完成时交易不参与正式统计。分类更新按 revision 事务校验。云端不支持直接修改原始交易文档。

Firestore 读取、写入、存储和索引会产生用量；可在控制台配置预算提醒，提醒并非硬性费用上限。规则是授权防线，不能替代数据备份。App Check 可按项目情况另行启用，本版未强制。

## Emulator

安装 Java 后运行：

```bash
npm run test:rules
npm run test:cloud
npm run emulators
```

脚本使用 `demo-pfa` 模拟项目。`test:rules` 已在 Firestore Emulator 跑通 4 项权限测试；`test:cloud` 的基础云端导入、读取、分类修订、重复拦截与退出隔离曾跑通 1 项。随后补充了中断批次账户映射恢复用例，本轮按要求未再执行。首次运行需下载 Firestore Emulator jar。真实账号、跨设备断线恢复和费用行为仍需在您自己的项目实测。

## 当前限制

当前云端导入按交易逐笔事务写入，中断后根据同一文件、工作表及行号恢复已写交易的账户映射；相同强身份若属于其他未完成批次会停止并提示先恢复该批次。大文件云端速度与费用尚未实测；云端账户来源标识仅留尾号，跨设备新来源需在导入预检中人工绑定。复杂同字段冲突、离线编辑队列和原始字段本地侧车仍需补充。现有业务模型没有预算记录，因此暂无预算数据可同步。云端批次撤销需在线完成；中途失败时保留失败批次，可再次撤销。真实银行数据应在自己的测试项目验证权限与恢复流程后再使用。
