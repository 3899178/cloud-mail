# 桌面登录后返回原页面

基线为 4c4ee46。只调整网页。登录前的目标用固定页面标识表达。恢复权限路由前等待当前用户资料和菜单就绪。没有指定目标时进入原本的本地收件箱 /inbox。无法识别的 resume 值或无权访问的管理页回到本地收件箱。直接退出登录保持原行为。

## 本地复核

在仓库根目录运行以下命令。

```sh
npm --prefix mail-vue run test:components -- test/components/login-return.test.js test/components/login-form-return.test.js test/components/owned-attachment-http.test.js --maxWorkers=1 --minWorkers=1
npm --prefix mail-vue run test:components -- --maxWorkers=2 --minWorkers=1
npm --prefix mail-vue run build
```

| 场景 | 预期 |
| --- | --- |
| 未登录打开 /settings?health=attention#external-mailboxes | 只携带 resume=attention，登录后回到待处理账号 |
| 直达本地收件箱或统一邮箱 | 分别回到 /inbox、/unified，丢弃邮件引用、搜索词及无关参数 |
| 先用管理员登录，再换无用户管理权限的账号 | 后者不能恢复 /all-users，不复用管理员路由 |
| 登录地址携带外部网址、重名参数或未允许的页面名 | 留在本站本地收件箱 |
| 同标签页第三方登录 | 只暂存允许的页面标识，回调消费一次，服务商不匹配则放弃恢复 |
| 当前账号附件会话过期 | 重新登录后只恢复页面，旧账号的迟到响应不会中断当前用户 |

单测使用模拟会话和请求，不向真实邮箱服务提交凭据。恢复页面不恢复未保存的编辑内容，不自动重放发送或下载。现有统一列表和账号设置均是静态页面，外部邮箱数据仍由服务端鉴权。未增加任何角色授权。上线前应在隔离预览使用真实登录、主动退出、权限切换和原有登录方式逐项复核。回退代码可恢复到 4c4ee46。
