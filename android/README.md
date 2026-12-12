# Cloud Mail 安卓客户端

使用 Android 8 或更新版本，登录后点击顶部「通知」绑定当前设备。后台每隔约 15 分钟检查一次，系统省电时可能延后。通知显示新邮件数量。需要保存附件时，点击邮件里的原附件并选择保存位置。可在网页「设置」中撤销已绑定的设备。

客户端在 `https://mail.3899178.top` 打开原站。设备绑定、撤销与通知需要站点和 AWS 同步服务提供同一版本的设备接口。绑定凭据保存在 Android Keystore 保护的存储中。

统一下载接口用 `X-Cloud-Mail-Attachment-Size` 提供已知的原附件字节数，App 边保存边核对，避免把截断的文件显示为保存成功。外部附件需要同步服务和网页网关都提供此响应头。旧版服务仍可下载，并在响应有 `Content-Length` 时核对大小。

## 构建

使用 JDK 17、Android SDK 平台 36 及 Build Tools 36.0.0。Gradle Wrapper 固定了构建工具版本和下载校验值。运行下列命令构建调试 APK。Windows 可使用 `gradlew.bat`。

```sh
cd android
./gradlew testDebugUnitTest lintDebug assembleDebug
```

在专用测试设备或模拟器上运行 `./gradlew connectedDebugAndroidTest`。测试会清空调试版设备绑定，并在 Android 13 及以上申请或授予调试版通知权限。要覆盖初始拒绝权限的情况，可先在系统设置中关闭调试版通知，再单独运行以下用例。

```sh
./gradlew connectedDebugAndroidTest "-Pandroid.testInstrumentationRunnerArguments.class=top.m3899178.cloudmail.DeviceStateTest#pollRetriesThenPostsOnlyTheCountAndClearsOnServerRevocation"
```

通知轮询测试模拟服务器响应，使用实际的设备存储和系统通知，检查断网重试、通知只显示数量、撤销后清除通知以及切换账号时的状态隔离。正式发布前还需用真机验证后台调度、实际网络连接和省电模式下的通知延迟。

调试版本使用单独的安装包 ID。给调试构建加上 `-PcloudMailPreview=true` 可连接 Cloudflare 预览站。

正式签名由已有的发布密钥完成。构建进程从 `CLOUD_MAIL_ANDROID_KEYSTORE`、`CLOUD_MAIL_ANDROID_STORE_PASSWORD`、`CLOUD_MAIL_ANDROID_KEY_ALIAS` 和 `CLOUD_MAIL_ANDROID_KEY_PASSWORD` 读取签名配置。为每次发布传入递增的 `-PcloudMailVersionCode` 和对应的 `-PcloudMailVersionName`。运行 `assembleRelease` 后使用 `apksigner verify --print-certs` 核对发布证书，并为 APK 生成 SHA256。

GitHub 发布工作流只接受 `main` 上明确指定的提交。签名凭据从受保护的 `android-release` 环境读取。工作流核对签名和 APK 元数据，并将安装包和校验值放入 GitHub Release 草稿，待真机验收后发布。
