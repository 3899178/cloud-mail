# Android attachment cancellation checks · 2026-12-12

The attachment queue now lets already queued tasks run their cancellation cleanup when the Activity closes. Each task checks for cancellation and a changed session before opening the destination, during copying and after the provider and network streams close. The client reports incomplete cleanup if the provider refuses deletion while the Activity can still display a message.

## Reproduction

From `android/`, using JDK 17, Android SDK 36 and Gradle 8.13, the tested task set was:

```sh
./gradlew --offline -PcloudMailVersionCode=5 -PcloudMailVersionName=0.1.4 :app:testDebugUnitTest :app:assembleDebug :app:assembleDebugAndroidTest :app:lintDebug :app:lintRelease :app:assembleRelease
```

The Windows run used the cached Gradle distribution and a local dependency repository override. Two new tests reproduced failures before the fix. The final build reported 134 actionable tasks. All 12 unit tests passed, including six [download tests](../../android/app/src/test/java/top/m3899178/cloudmail/AttachmentDownloadTest.kt). Debug and release lint XML reports each contained zero issues. In the queue test two destination documents were cleaned up and only the already active transfer contacted the simulated server.

| Isolated emulator | Instrumentation result |
| --- | --- |
| Android 8, API 26 | OK (5 tests) |
| Android 16, API 36 | OK (5 tests) |

Both emulators ran [DeviceStateTest](../../android/app/src/androidTest/java/top/m3899178/cloudmail/DeviceStateTest.kt). The added case saves 65,547 synthetic bytes in the app cache, invalidates the device session after writing a chunk to another file, and verifies removal of only the partial file and every byte of the original.

- Debug APK SHA256: `24a628faf18e76d474118e59de2f2b0238044a64678a92a32a7504e79132f750`
- Unsigned release candidate SHA256: `972a0c8b441e7486ac0a7106a027683dbfbf88ee4374382ffe84efc34c8ecd7d`

The tests inject invalidation directly. The public site still lacks the Android bridge. A real system file picker and document provider, production logout during a download, process death and physical Honor testing remain unverified. Process termination may prevent cleanup. The unsigned build cannot be used for release or signature-upgrade acceptance.
