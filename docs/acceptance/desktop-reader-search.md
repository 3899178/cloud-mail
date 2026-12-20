# 电脑端跨邮箱正文搜索

当前为独立候选，未执行正式站迁移。复现时，关键词「学费」命中了仅含 `title="学费"` 的链接，漏掉了正文里的 `学<strong>费</strong>`。两端均已加入对应回归用例。

## 搜索规则

- [共享提取逻辑](../../shared/unified-mail/search.mjs)使用两端已锁定的 HTML 解析器。阅读区有 HTML 时选择这份正文。忽略标签属性、注释、脚本、样式和模板，解码实体，合并连续空白，保留行内标签两侧的相邻文字。纯文本邮件仍然搜索原文。主题、发件人和字面量搜索规则不变。
- 例如在正文搜索「学费 A&B」，可匹配 `学<strong>费</strong>&nbsp;A&amp;B`。只有链接地址、被替代的纯文本版本或附件中出现的词不会命中 HTML 正文。这是结构化文字提取，无法完全复现浏览器对畸形 HTML、CSS 和所有空白的处理。阅读区仍独立净化 HTML。
- [本地网关](../../mail-worker/src/service/unified-feed.js)与[外部服务](../../services/mail-sync/src/core/store.mjs)在分页前筛选。按当前服务端用户和邮箱范围分批处理旧信，首次正文搜索会增加数据库写入及占用。索引未完成不能解释为没有邮件。网关拒绝把旧服务的源码匹配当作完整结果。
- [迁移和回退步骤](../../mail-worker/migrations/README.md)仅在隔离环境演练后用于正式部署。SQLite 保留原版本号，新增派生表随原消息删除。数据库卷可用空间少于 72 MiB 时暂停补建，预留 64 MiB 和写入余量。主题、发件人及已经完整整理过的范围仍可查询。

## 可复查的场景

在安装开发依赖的项目根目录运行以下命令。

```powershell
node --test services/mail-sync/tests/core/search.test.mjs
npm --prefix mail-worker test -- test/search.spec.js
npm --prefix mail-worker run test:tenant-integration
npm --prefix mail-vue test -- --maxWorkers=2 --minWorkers=1
npm --prefix mail-vue run build
```

1. [SQLite](../../services/mail-sync/tests/core/search.test.mjs) 测 53 封较新的属性误命中、旧库 65 封跨批重启、解绑、低空间保护及附件之外的正文保真。
2. [本地数据库](../../mail-worker/test/search.spec.js) 测迁移重入、已有 26 封邮件分批处理、其他用户隔离、更新世代、软删除、物理删除和旧同步服务。
3. [网关联动](../../mail-worker/test/integration/tenant.scenario.js) 使用 5 个模拟用户、50 个合成账号。对每个人分别搜索跨标签的「学费&收据」，本地一封和外部两封的引用应与已知结果一致。仅含属性名的搜索结果为空。
4. [桌面组件](../../mail-vue/test/components/unified.test.js) 验证待处理提示、保留搜索条件自动重试和空间不足提示。

正式站仍需确认容量、真实旧库恢复、典型大邮件的处理耗时、Linux 镜像、真实浏览器及授权测试邮箱。不得仅凭本机通过扩大人员范围。
