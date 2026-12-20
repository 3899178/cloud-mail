# 桌面统一收件箱的附件筛选

在「全部邮箱」或指定邮箱勾选「含附件」，可组合「只看未读」和主题、发件人、正文搜索。清除条件后回到当前邮箱的第一页。列表显示已加载数量，不能据此推算所有邮箱的总量。

## 判定规则

- 以详情可列出的附件元数据为准，包括被存为附件的内嵌资源。一个或多个文件都只显示一行。图标无法保证文件仍可下载，搜索范围不含文件名和附件内容。
- 查询参数 `attachments=with` 要求服务端先匹配再分页。缺省或 `all` 不限制附件。D1 按用户、账号、邮件 ID 关联，SQLite 按所有者、账号、消息引用关联。合并后沿用收信时间和稳定引用排序。
- 页面检查 `attachmentFilter` 能力，启用筛选时要求响应返回 `attachments: "with"` 且每一行都有 `hasAttachments: true`。旧服务忽略筛选时，不得将未筛选的结果混进列表。外部来源不完整时，页面要提示覆盖范围。
- 本次无需新增表。包含前一个版本的正文搜索时，仍须按照[迁移说明](../../mail-worker/migrations/README.md)检查 0004 和索引准备进度。

## 复验

在已按锁文件安装依赖的工作树根目录运行以下命令。

```sh
node --test services/mail-sync/tests/core/search.test.mjs
npm --prefix mail-worker test -- test/search.spec.js test/gateway.spec.js
npm --prefix mail-worker run test:tenant-integration
npm --prefix mail-vue run test:components -- test/components/unified.test.js --maxWorkers=1 --minWorkers=1
```

集成场景为五个受邀用户、共五十个合成外部账号。每人先只命中两封外部邮件，再给其本地邮件加入附件。正文、未读和附件三个条件一起使用，每页一封，连续三页的引用顺序须与未筛选的三封一致，末页没有下一页。其他用户同名或同 ID 的附件不能改变结果。

上线前须在隔离环境验证真实来源、新旧版本切换和 Linux 镜像，另测目标服务器的内存与同步延迟。合成账号验证不代表线上容量。
