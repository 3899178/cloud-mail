# Android notification recovery and upgrade checks · 2026-12-12

The notification worker now keeps its previous local and external progress markers if work stops before posting, the notification channel is disabled or Android rejects the post. A successful post advances the markers. Batches with no unread arrivals advance silently. If the process dies after posting but before saving, the next check may repeat a count. The app uses one notification ID. The checks below do not measure when a person actually sees the alert.

## Reproduction

From `android/`, use the JDK and SDK listed in [the Android README](../../android/README.md).

```sh
./gradlew testDebugUnitTest lintDebug assembleDebug assembleDebugAndroidTest
./gradlew lintRelease assembleRelease -PcloudMailVersionCode=5 -PcloudMailVersionName=0.1.4
./gradlew connectedDebugAndroidTest
```

Local checks used cached Gradle 8.13 and the AndroidJUnitRunner against isolated x86_64 emulators. Two JVM cases reproduced lost arrivals before the ordering fix. All nine JVM tests passed after it. Debug and release lint reported no issues after adding the legacy backup rules.

The packaged manifest disables app backup and cleartext traffic. AAPT inspection of both variants resolved the resource IDs for `fullBackupContent` and `dataExtractionRules`. Both excluded WebView state and the encrypted device preferences. The newer rules specify both cloud and device transfer exclusions. See [Android backup rule formats](https://developer.android.com/identity/data/autobackup).

## Debug device checks

The rebuilt debug APK (SHA256 `4576f62916c80d9986a0030e60e4a205903f09612e1a3630a8c91c6850cd0a8c`) passed all four [instrumentation tests](../../android/app/src/androidTest/java/top/m3899178/cloudmail/DeviceStateTest.kt) on both Android 8 (API 26) and Android 16 (API 36). They cover encrypted state, stale result rejection, simulated cancellation and permission failure followed by retry, one periodic job, notification removal on invalidation, and attachment naming. The tests exercise a 15-minute scheduling setting without waiting through a real background delivery cycle.

## Signed upgrade scope

The Android 16 emulator upgraded the signed 0.1.2 app to signed 0.1.3 in place. First install time stayed unchanged. The installed APK SHA256 matched the GitHub draft asset, `6aa5b12cf45bd106f491cd0946d82d1454abe7b74dd614c993f977fafb528c43`. Both APKs used certificate SHA256 `b49609c1260be861f4e776f02dfbaaafee86f85c594be1f3c5fbe4353233d585`.

The notification fix is in the 0.1.4 candidate. Its release build is unsigned. Public release still requires the original signing identity, upgrade testing of this version, production device APIs and a physical Honor device check covering enrollment, background delays, revocation and attachment saving.
