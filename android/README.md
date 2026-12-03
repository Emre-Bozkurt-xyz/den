# Den for Android

A small Kotlin app: one WebView on the live `https://den.ems-place.com`, plus what a browser
tab can't do. Today that is keeping a call alive when you leave the app: a foreground service,
an ongoing-call notification with Hang Up, and Picture-in-Picture for video calls. Plan and
status: [`docs/NATIVE_APPS.md`](../docs/NATIVE_APPS.md).

This folder is its own Gradle project. It is not part of the npm workspaces, lint, tests,
Docker images or `deploy.sh`.

## Build

You need JDK 17+ (21 works) and the Android SDK, with platform 37 and build-tools 37.
`ANDROID_HOME` must point at the SDK.

```sh
cd android
./gradlew assembleDebug        # app/build/outputs/apk/debug/app-debug.apk
```

The debug build is its own app, **Den Dev** (`com.emsplace.den.dev`), so it installs next to a
release build.

## Run on a phone

Turn on Developer options → Wireless debugging, then on this machine:

```sh
adb pair <ip>:<pairing-port>     # code from "Pair device with pairing code"
adb connect <ip>:<port>
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

## Which server it loads

- **Release builds** always load `https://den.ems-place.com`.
- **Debug builds** load the same site by default, or any origin passed at launch. The choice
  is remembered; `-e origin prod` resets it.

  ```sh
  adb reverse tcp:5174 tcp:5174      # also 3000, 7880, 7881 for calls against local LiveKit
  adb shell am start -n com.emsplace.den.dev/com.emsplace.den.MainActivity -e origin http://localhost:5174
  ```

  Use `localhost` through `adb reverse`, not the host's LAN IP. `localhost` is a secure context,
  so the camera and mic work; plain `http` is allowed for it in debug builds only
  (`src/debug/res/xml/network_security_config.xml`). Run Vite with `--host 127.0.0.1`, because
  `adb reverse` connects over IPv4.

Debug builds also enable WebView remote debugging: `chrome://inspect` on the laptop.

## How it talks to the page

`window.denNative` is injected with `WebViewCompat.addWebMessageListener`, **for the loaded Den
origin only**. Messages are JSON strings; the web side is `app/src/lib/native/bridge.ts`.

| Message | Direction | Effect |
|---|---|---|
| `call.active {callId, chatId, video, title}` | page → app | start/update `CallService` (mic, and camera if video); keep the renderer important; arm auto-PiP for video |
| `call.ended` | page → app | stop the service, disarm PiP |
| `call.hangup` | app → page | the notification's Hang Up button |
| `pip {active}` | app → page | the page switches to its one-video PiP layout |

Camera and mic permission is granted to the Den origin only, once Android's runtime permission is
held. Links to anything that isn't Den open in the system browser.

## Testing

An emulator E2E (the app in an emulator + a headless Chromium, against a local Den + LiveKit) is described
in `docs/NATIVE_APPS.md` §7. It covers ringing, answering, the service, the notification, PiP,
60s in the background, forced Doze, screen off, and Hang Up from the notification. The real-device
half (Samsung, 15 minutes, Bluetooth, earpiece) is a manual run.
