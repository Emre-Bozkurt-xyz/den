# Native apps — Android + Windows (roadmap #7)

Status: **in progress (2026-12-03).** D1 and D3 decided (§9). The Android shell exists (`android/`), and spike S1 has passed its emulator half (§7); the real-device half is next. The owner pulled roadmap #7 ("native wrappers if
PWA friction is real") ahead of E2EE v2 after the first real calls (PROJECT.md §14). The open
decisions are in §9; two spikes (§7) come before any real build.

## 1. Why, and what this is not

- **The web app stays the product.** Each app is a shell around the live `den.ems-place.com`
  plus the OS integration a browser cannot have. No second UI, except where the OS forces one (§4.4).
- **The driver is calls on phones.** Owner report 2026-12-03: leaving the Android PWA mid-call
  drops the call. The LiveKit log shows the phone's session closing as
  `PEER_CONNECTION_DISCONNECTED` 95s in. A browser tab cannot tell Android "this is a call", so
  once it is in the background it loses mic, camera and network priority. Only an app holding a
  foreground service can.
- **Desktop is a smaller win** (owner: "not that big of a deal"):
  - a push-to-talk / mute hotkey that works while another app has focus;
  - ringing when no Den tab is open;
  - a better screen-share flow. Screen share itself already works in desktop browsers.
- **Honest gap: most of the circle is on iPhone, and nothing here helps them.** See §6.

## 2. Shape (all platforms)

- **The apps load the live site; they do not bundle the frontend.** This is the Vault desktop
  precedent (`vault/desktop`), chosen for three reasons:
  - one UI, so a deploy updates every app at once;
  - the session cookie stays first-party on `den.ems-place.com`. A bundled frontend
    (`tauri://localhost`, `https://appassets…`) would make every API call cross-site. SameSite=Lax
    breaks that, and fixing it means reworking auth (invariant 9);
  - offline, the app shows a local splash page with a retry.
- **Narrow, origin-locked native bridge.**
  - Windows: Tauri capabilities with `remote.urls` = the Den origin only.
  - Android: `WebViewCompat.addWebMessageListener` with the allowed-origin rule
    `https://den.ems-place.com`.
  - Any XSS on Den would get bridge access, so the bridge exposes named commands only. It has no
    filesystem, shell or generic window access (§3).
- **Web side:** `app/src/lib/native/` detects the shell and exposes `native.*`, which does
  nothing on the plain web. App-only code loads lazily. There is no `@tauri-apps/api` in the
  bundle: the shell injects its own global, as Vault does (invariant 10).
- **Navigation lock:** anything outside the Den origin opens in the system browser.
- **Repo:**
  - `/android` (Gradle, Kotlin) and `/desktop` (Tauri) live outside the npm workspaces.
  - Release artifacts are built by their own CI jobs when a tag is pushed.
  - Neither is touched by `deploy.sh`.
- **Invariants unchanged:**
  - Native code calls the same REST routes with the WebView's cookie, so `assertMember` still
    gates everything and nothing new mints LiveKit tokens (§15).
  - The bridge is in-process app↔shell, not a network channel, so it is not a second WS envelope
    (invariant 4).
  - Apps cache nothing beyond what the WebView already does (invariant 3).

## 3. Bridge (proposed surface)

| Message | Direction | Android | Windows |
|---|---|---|---|
| `call.active {callId, chatId, video, title}` / `call.ended` | web → shell | start/stop the call foreground service + Telecom call | ring window off; hotkeys on/off |
| `call.answer {callId, chatId}` / `call.decline` | shell → web | from the incoming-call notification | from the ring window |
| `audio.routes` / `audio.setRoute` | web ⇄ shell | earpiece / speaker / Bluetooth | — |
| `pip {active}` | shell → web | the Activity entered Picture-in-Picture: show a remote-video-only layout | — |
| `ptt {down}` / `mute.toggle` | shell → web | — | global hotkeys |
| `badge {count}` | web → shell | launcher badge (where supported) | taskbar overlay icon |
| `notify {…}` | web → shell | — | native toast while the app runs (no Web Push in WebView2) |
| `app.info` / `update.*` | web ⇄ shell | version, sideload update | Tauri updater |

## 4. Android

### 4.1 Shell: plain Kotlin, no framework (recommended)

The cross-platform part is already the website. What is left is Android-only Kotlin:
- a foreground service;
- Telecom;
- FCM;
- the incoming-call notification.

Capacitor or Tauri-mobile would only wrap these, and would inject their own bridge JS into the
page. A single-Activity WebView app is a small codebase we fully own. The alternatives are D2.

- **WebView settings:**
  - `mediaPlaybackRequiresUserGesture = false`, for the ringtone.
  - `onPermissionRequest` grants camera/mic **only** to the Den origin, and only once the app
    holds the Android runtime permission, which it asks for on the first call.
- **Login:**
  - Passwords work as-is.
  - Passkeys in a WebView need androidx.webkit `setWebAuthenticationSupport` plus Digital Asset
    Links: Den must serve `/.well-known/assetlinks.json` with the app's signing-cert fingerprint.
    Verify.
- **Files:** `onShowFileChooser` for the media picker (gallery + camera capture).
  `DownloadListener` handles presigned R2 links.
- **Service worker** caching works in WebView. **Web Push does not**, so the app needs FCM (§4.3).

### 4.2 Background calls (the point of the app)

- **The call is registered with the OS.** On `call.active` the app:
  - starts a foreground service of type `microphone|camera`;
  - registers the call through `androidx.core:core-telecom` (`CallsManager`). That gives audio
    focus, Bluetooth headset buttons, and the system treating it as a call;
  - posts a `CallStyle.forOngoingCall` notification with a hang-up button.

  Android 12+ only allows starting the service from the foreground. That is fine here, because
  starting or answering a call is always a tap inside the app.
- **The WebView keeps running.**
  - Never call `onPause()` / `pauseTimers()` during a call.
  - Use `setRendererPriorityPolicy(RENDERER_PRIORITY_IMPORTANT, waivedWhenNotVisible = false)`.
  - Hold a Wi-Fi lock while in a call.

  The web side needs no change: LiveKit's `adaptiveStream` already pauses remote video while the
  page is hidden, and audio continues.
- **Picture-in-Picture:** leaving the app during a video call enters PiP. The WebView keeps
  rendering, and the page gets `pip` so it can show only the remote video.
- **Audio routing:** default to the earpiece for voice calls and the speaker for video, with a
  switcher in the call screen. Uses `setCommunicationDevice` (API 31+). Chromium's WebRTC audio
  mode inside a WebView is a spike question.
- **Gate:** spike S1 (§7) must prove the WebView's media survives the background before any of
  this is built properly. If it does not, use §4.4.

### 4.3 Ringing and notifications (FCM)

- **The ring.** Ringing a phone whose app is closed needs a high-priority FCM data message. On
  receipt the app posts a full-screen-intent `CallStyle.forIncomingCall` notification:
  - **Answer** opens the app straight into the call (`call.answer` → the web joins);
  - **Decline** posts `/calls/:id/decline` natively, reusing the WebView's cookie via
    `CookieManager`. No second auth.
- **`USE_FULL_SCREEN_INTENT`** is restricted on Android 14+. For sideloaded apps it should be
  granted on install. Verify that; the fallback is a prompt that links to the settings page
  (`canUseFullScreenIntent`).
- **Message notifications** move to FCM too, inside the app.
- **Double notifications:** a phone that still has the PWA installed would get both. The PWA's
  notifications are turned off, or the PWA uninstalled, when the app is installed.
- **Privacy.** Web Push payloads today are end-to-end encrypted, so Google, which carries Chrome's
  pushes, cannot read them. FCM data messages are not encrypted. **Recommended:** the app
  registers a P-256 key + auth secret with its FCM token, exactly as a browser does for Web Push.
  The server encrypts with the `web-push` library's existing aes128gcm encryption and sends the
  ciphertext through FCM. That is no new server crypto and the same exposure as today. (D3)
- **Server changes:**
  - a `native_push_tokens(user_id, session_id, platform, token, p256dh, auth)` table, tied to the
    session so revoking the session stops its pushes (migration; §5 of PROJECT.md);
  - an FCM HTTP v1 sender. The service-account JWT can be signed with `node:crypto`, so no
    `firebase-admin`;
  - a Firebase project (free), with the service-account JSON as a new secret on the mini PC.

  The phone needs Google Play Services; Samsung has them.

### 4.4 Fallback / later: a native call engine

Two things would force this: S1 fails (WebView media dies in the background), or **phone screen
sharing** is wanted. Android WebView has no `getDisplayMedia`; the native SDK does it through
`MediaProjection`, which also needs a `mediaProjection` foreground service.

In this mode, the call screen is Kotlin + `io.livekit:livekit-android`:
- The web hands off the join.
- The native side calls `POST /chats/:id/call` with the cookie. Same token endpoint, same
  identity, server untouched.

Costs:
- a second call UI to maintain;
- noise suppression does not carry over. The options are Android's platform NS, or native RNNoise
  through LiveKit's audio-processing hook; GTCRN would be a port.

### 4.5 Distribution

- A sideloaded APK signed with our own release key. **Back the key up:** losing it means every
  user must uninstall to update.
- Published on GitHub Releases (the repo is public). The app checks a `latest.json` (version, APK
  URL, sha256), downloads, and hands off to `PackageInstaller`. The first install needs "install
  unknown apps" once.
- The Play Store ($25 once) is optional later: auto-update with no sideload friction.

## 5. Windows

Tauri v2, ported from the Vault shell (`vault/desktop`). WebView2 is Chromium, so the call stack
behaves as it does in Chrome: getUserMedia, AudioWorklet + WASM noise suppression, LiveKit.

**Carried over almost as-is:**
- splash/offline page and the capability allowlist;
- single instance, window state, tray, autostart;
- the updater (GitHub Releases, its **own** minisign key, not Vault's), NSIS per-user install;
- the "Den Dev" debug identity.

**Den-specific:**
- **Global hotkeys:** push-to-talk (press/release) and mute toggle, configurable. They are
  registered **only while in a call**, so Den does not hold a global chord all day. This extends
  the existing in-page PTT setting.
- **Ring while hidden in the tray.**
  - The hidden window keeps its socket. `call.state.updated` → `ring.show` → a small
    always-on-top, frameless ring window with Answer/Decline (Vault's capture popup pattern).
  - Hidden WebView2 windows get throttled, so the app needs `additionalBrowserArgs`
    (`--disable-background-timer-throttling --disable-renderer-backgrounding
    --disable-backgrounding-occluded-windows`). These must keep Tauri's own default
    `--disable-features=…` flag.
  - **Presence:** hiding to the tray must fire `visibilitychange`. Otherwise
    `isWatching` (`server/src/realtime/presence.ts`) keeps reporting "watching" and silently
    suppresses that chat's phone pushes.
- **Notifications:** WebView2 has no Web Push. While the app runs, it shows native toasts for
  socket events (`notify`). When it is not running, nothing; the phone still gets pushes.
- **Taskbar:** an overlay icon with the unread count, and the taskbar button flashes on a ring.
- **Permissions:** WebView2 `PermissionRequested` → allow camera/mic/display-capture for the Den
  origin only.
- **Screen share:** WebView2's `getDisplayMedia` picker and system-audio support need checking
  (S2). The owner wants "easier screen sharing options". If WebView2 cannot offer a decent picker
  (window/screen thumbnails, one click), Electron's `desktopCapturer` is the one reason to
  reconsider the framework. That is the only thing that could change this choice.
- **Passkeys** in WebView2 → Windows Hello. Verify; passwords work regardless.

## 6. iPhone — not planned (owner decision D5)

A PWA cannot keep a call alive in the background, and there is no way around that in WebKit.

A native iOS app means:
- **$99/yr** for the Apple Developer Program, which contradicts "$0 to Apple" (PROJECT.md §1).
- **CallKit + PushKit:** a VoIP push must report a call to CallKit immediately, or iOS kills
  the app.
- **Almost certainly the native call engine** (LiveKit Swift SDK). WKWebView media is not kept
  alive by CallKit.
- **Distribution** through TestFlight (builds expire after 90 days) or App Store review. Free
  provisioning re-signs every 7 days, which is not viable for friends.

Until D5, iPhone users keep the PWA: calls work while the app is open and drop when it is left.

## 7. Spikes first

- **S1, Android background (the gate).** A throwaway Kotlin WebView app loading Den, with:
  - the foreground service;
  - the `CallStyle` notification;
  - renderer priority + Wi-Fi lock;
  - PiP.

  No FCM yet.

  **Pass:**
  - a 15-minute call with the app backgrounded and the screen off;
  - continuous audio both ways and no LiveKit reconnect;
  - the camera resumes on return;
  - PiP shows video;
  - earpiece/speaker/Bluetooth switching works.

  **Needs:**
  - the Android SDK command-line tools on this laptop (not installed; Java 21 is);
  - wireless debugging on the owner's Samsung.

  Also record the phone's real Android version. Chrome's reduced UA reports every phone as
  "Android 10; K", so LiveKit's logs cannot tell us.
  **Emulator half — ✅ passed 2026-12-03** (Android 16, WebView 133, a Pixel 7 AVD, against a local Den + LiveKit; Chromium on the other end):
  - the app is rung and answers;
  - `CallService` runs in the foreground with microphone|camera types, and the CallStyle notification is posted;
  - HOME auto-enters PiP;
  - the call survives 60s in the background (PiP), 60s of forced Doze (`dumpsys deviceidle force-idle`, unplugged) and 45s with the screen off, with A in the room and its video frames still arriving at B;
  - Hang Up in the notification ends the call for both and stops the service;
  - a voice call survives 45s in the background with no PiP, and the service stops when the other side hangs up.

  The run also caught a web bug: logging in through the form primed `['me']` with the bare PublicUser, so `callsEnabled` was missing and the call layer never mounted until a reload. Now fixed in `AuthScreen`.

  An emulator cannot prove Samsung's battery management or real radio handoffs. That is the device half.
- **S2, Windows.** The Vault shell pointed at Den. Check:
  - mic/cam permissions;
  - a call surviving minimize and hide-to-tray for 15 minutes;
  - presence on hide;
  - the `getDisplayMedia` picker and system audio;
  - global-shortcut press/release;
  - passkey sign-in.

## 8. Phases

1. S1 + S2.
2. **Android v1:**
   - shell + login;
   - FCM (encrypted) for messages and the call ring;
   - background calls, PiP, audio routing;
   - sideload updates.

   Server work: `native_push_tokens` migration, FCM sender, `assetlinks.json`.
3. **Windows v1:** the Vault port, hotkeys, tray ring, toasts, badge.
4. If S1 failed or D4 says yes: the Android native call engine, plus phone screen share.
5. iOS, only after D5.

## 9. Decisions for the owner

- ✅ **D1 — decided 2026-12-03: Android first.** Recommended: Android first, since that is where the pain is. Windows second; it
  is cheap enough to overlap.
- **D2 — Android shell.** Built as plain Kotlin, as recommended; the owner didn't object. Recommended: plain Kotlin. The alternatives are Capacitor (mature
  plugins, but injects its JS) and Tauri-mobile (one framework with Windows, but the least mature
  option on Android, and little actually shared).
- ✅ **D3 — decided 2026-12-03: FCM approved.** Required to ring a closed Android app; it means a Firebase project + a
  service-account secret. Recommended: payloads encrypted to the device, with the same exposure as
  today's Web Push. The alternative is content-free pings that the app fills in by fetching from
  Den.
- **D4 — Phone screen share.** Wanted? On Android it forces the native call engine (§4.4), a much
  bigger job. Desktop screen share already exists in the browser; the Windows app only polishes
  it.
- **D5 — iPhone.** Pay $99/yr and build the native call engine, or keep iPhone on the PWA.
- **D6 — New dependencies** (each needs approval):
  - Android: `androidx.webkit`, `androidx.core:core-telecom`, `firebase-messaging`; later
    `livekit-android`.
  - Windows: Tauri + the plugin set Vault uses.
  - Server: none, if the FCM JWT is signed with `node:crypto`.
