# Calls — voice + video (roadmap #6)

Status: **shipped 2026-12-03** (owner go-ahead the same day, pulled ahead of E2EE v2 — PROJECT.md §14). Verified in headless Chromium against real LiveKit; the phone device gate is outstanding (§7, PROJECT.md §12).
Goal: Meet-grade call quality on desktop + Android, honest best-effort on iOS PWA, and
noise suppression that actually removes keyboard/mouse clicks, configurable like Zoom.

## 1. Topology

```
 browser ──WSS /rtc──▶ Cloudflare ─▶ VPS Caddy ─▶ LiveKit :7880 (signaling, VPS)
    │                                     └─▶ frp ─▶ mini PC Caddy ─▶ Den API (REST/WS)
    └──UDP 7882 / TCP 7881 / TURN-UDP 3478 ──▶ LiveKit media (droplet IP, direct)
 LiveKit ──webhook (HTTPS)──▶ Den API      Den API ──/twirp (API-key JWT)──▶ LiveKit
```

- **One SFU path for every call**, 1:1 and group (LiveKit, self-hosted, single Go binary on the
  VPS — `deploy/livekit/`). This *replaces* the archive's "1:1 P2P, groups SFU" sketch
  (BACKBONE §11): one code path, simulcast/adaptive/RED/reconnect for 1:1 too, and it honours
  "never special-case DMs" better than P2P would. Logged in §14.
- **Not on the mini PC**: media needs low-latency UDP and the frp tunnel carries HTTP only;
  the VPS has a public IP and datacenter bandwidth.
- **Advertised IP = the droplet IP (143.110.212.191), not the reserved IP** the domain/SSH use.
  DigitalOcean reserved IPs arrive on an anchor address but replies leave from the droplet IP,
  and ICE needs symmetric UDP. ⚠️ If the reserved IP is ever moved to another droplet,
  `node_ip` in `/etc/livekit/livekit.yaml` must move with the droplet.
- **No new DNS**: signaling rides `den.ems-place.com/rtc` (VPS Caddy routes `/rtc*` and
  `/twirp/*` to LiveKit before the frp proxy). `den.ems-place.com` is Cloudflare-proxied, which
  is fine for WSS; media never touches Cloudflare.
- **TURN/TLS is off** (needs a DNS-only — grey-cloud — hostname with its own cert, e.g.
  `rtc.ems-place.com`). Fallback order today: UDP 7882 → TURN/UDP 3478 → ICE/TCP 7881. A network
  that blocks all UDP *and* every non-443 TCP port can't call until TURN/TLS exists. Owner action.

## 2. Authority and state

- **Den API is the only token minter.** `POST /chats/:id/call` → `assertMember` → LiveKit
  access token: identity = user id, room = `den-call-{callId}`, TTL 10 min (LiveKit refreshes
  in-session), publish + subscribe only, no admin grants. LiveKit runs `auto_create: false`, so
  a room exists only because Den created it.
- **Postgres is truth for call state** (invariant 3). LiveKit webhooks
  (`participant_joined/left`, `room_finished`) make it fast; a **reconcile loop** (every 15s,
  plus once at boot) lists participants for every open call through LiveKit's RoomService and
  repairs anything a lost webhook or an api restart left wrong. Clients never report presence.
- **Ring timeout** 45s: a call nobody but the starter ever joined ends as `missed` (or
  `declined`, if every other member declined). The caller hanging up before an answer is `missed`.
- **End rule: an answered call ends when ≤1 participant remains** (once two have actually been
  connected — so a fast answer can't end a call before the caller's own connection finishes).
  Phone semantics for 1:1, and the last group member isn't left alone in a "call" — one rule, no
  DM branch. LiveKit's 20s `departure_timeout` keeps a briefly-dropped participant in the room, so
  `participant_left` means really gone.

### Data model (migration 0020)

- `calls(id, chat_id, started_by, message_id, video, started_at, answered_at, ended_at,
  end_reason)` — partial unique index `calls_one_open_per_chat (chat_id) WHERE ended_at IS NULL`,
  so two people pressing "call" at once converge on one call (the loser joins the winner's).
- `call_members(call_id, user_id, in_call, joined_at, left_at, declined_at)` PK `(call_id,user_id)`
  — one row per member who joined or declined; `in_call` is the live flag the reconciler owns.
- `messages.kind = 'system'` (already in the check constraint) carries the call into the
  timeline. `calls.message_id` points at it; `Message.call` is hydrated from `calls`. Its `body`
  is a human summary (`📞 Voice call`, `📞 Missed call`, `📹 Video call · 12:04`) so every
  existing surface — chat-list preview, reply quotes, search exclusion — works unchanged.

### Branch point

The only `is_group` branch is **ring UX** (PROJECT.md §15 / BACKBONE §11 sanctioned it):
a DM shows the full-screen ring; a group shows an "incoming call — join" sheet. Server logic
never branches on it.

## 3. Wire surface

REST (all `requireAuth`, all `assertMember` on the call's chat; 503 `calls_unavailable` when
LiveKit isn't configured — `MeResponse.callsEnabled` hides the buttons):

```
GET  /calls/active                 → {calls: CallInfo[]}   (open calls in my chats — reconnect resync)
POST /chats/:id/call {video?}      → {call, url, token}    (start, or join the open one)
POST /calls/:id/decline            → {call}
POST /calls/:id/leave              → {call}                (fast path; webhook/reconcile are truth)
POST /calls/livekit-webhook        (no session — LiveKit-signed JWT over the body sha256)
```

WS: `call.state.updated` `{call: CallInfo}` server → `chat:{id}` on every change (start, join,
leave, decline, end). Full snapshot, idempotent — the client replaces, never merges.
`call.signal.*` stays reserved and **unused**: media negotiation is LiveKit's own signaling
connection (§14 — this is the media plane, not a second app envelope; invariant 4 governs app
traffic). Inbound `call.*` frames are still dropped by the guard.

Push: on start, every other member gets a call push (`topic call-{chatId}`, TTL 45s, high
urgency, `requireInteraction`); on missed/declined end, the same topic is replaced with
"Missed call". The call's system message does **not** go through the normal message push.

Kick: disabling an account or revoking a session removes that user from any live LiveKit room
(`RoomService.removeParticipant`) — membership is checked continuously, not just at join.

## 4. Media settings

- Video: 720p capture, simulcast (3 layers), VP8, `adaptiveStream` + `dynacast` (receivers get
  the layer their tile needs; off-screen tiles pause).
- Audio: Opus at **64 kbps** mono (`96 kbps` in Original sound), **RED** on (redundant packets —
  the biggest single win on lossy mobile links), DTX off (avoids comfort-noise hiss and
  syllable-start wake-up chop; Opus VBR idles low naturally during silence).
- Screen share: desktop only (`getDisplayMedia` absent on mobile browsers), 1080p/15fps,
  `contentHint: detail`, tab/system audio where the browser offers it.

## 5. Noise suppression & voice isolation

Pipeline: `getUserMedia` (48 kHz mono, echo cancellation **on** — it must run before any ML stage;
browser NS & AGC **off** in ML modes so Chrome AGC doesn't boost room noise or distant voices into
the suppressor) → 80 Hz Butterworth high-pass → `AudioWorklet` ML stage → custom `VoiceDSP`
worklet (15 ms lookahead, adaptive near-field voice isolation / manual smooth gate, speech-only
post-gate leveler, gentle 3.2 kHz clarity EQ, soft-knee peak limiter) → smooth fade `GainNode` →
LiveKit `TrackProcessor` → published. Every WASM binary and worklet is bundled by Vite and served
by Den itself (invariant 10 — no CDN):

| Mode | Engine | Notes |
|---|---|---|
| Original sound | nothing; AGC/NS off, 96 kbps Opus | for music; echo cancel toggle (headphones) |
| Standard | browser NS + AGC | lightest on battery; final fallback |
| High | RNNoise (48 kHz, ~155 KB via `@sapphi-red/web-noise-suppressor`) | default on phones; automatic step-down target |
| Max | DeepFilterNet 3 (48 kHz fullband, WASM SIMD via `@lofcz/deepfilternet-web`, `attenLim=30 dB`, fixed `+8 dB` unity-compensated pre-gain) | default on desktop; Zoom-grade noise & chatter removal (~12.7 MB compressed, lazy-loaded once, immutable cached) |

Plus: **voice isolation** (on by default in High/Max — tracks close-mic speaking loudness and
smoothly gates quieter distant voices like a roommate talking, with 15 ms lookahead so starting
consonants aren't clipped), **manual voice gate** (overrides auto isolation with a fixed dB
threshold slider), **push-to-talk** (desktop, configurable key, window-focused only — browsers
have no global hotkeys), mic test with live level meter and loopback, input/output device pickers
(output where `setSinkId` exists — not iOS). Mode switches between High ↔ Max and all DSP/gate
adjustments reconfigure **clicklessly in-place** (25 ms fade-out → swap → 35 ms fade-in inside the
same AudioContext, zero track unpublish / AEC reset); switches that change capture constraints
fade out & mute before unpublish and publish the new track muted until WASM init finishes. A
step-down ladder falls back Max → High (on missing WASM SIMD, init failure, or sustained CPU
overload >8.5 ms/frame) → Standard (on worklet failure or silent output) — never a silent mic.
Settings are per-device (`localStorage`): device ids are per-device by nature, and the noise
choice depends on the device's CPU.

## 6. Client

- `CallProvider` mounts above both the mobile and desktop trees (`App.tsx`), so a call survives
  navigation and breakpoint flips. Full-screen call view ⇄ minimized bar ("tap to return").
- Camera tiles fill by cropping only when that trims the sides or at most a quarter of the
  frame's height; otherwise they letterbox (`lib/call/fit.ts`). A phone's portrait video on a
  landscape desktop was being cropped to a strip and magnified ~2.7× (owner report 2026-12-03).
- Layouts: 1:1 = remote full-bleed + self tile; group = auto grid, active-speaker ring;
  connection-quality bars; reconnecting banner; "tap to enable audio" when autoplay is blocked.
- Screen wake lock while in a call (re-acquired on visibility); Media Session
  `togglemicrophone`/`togglecamera`/`hangup` where supported.
- Ringtone is synthesized (WebAudio oscillator, no asset) + `navigator.vibrate` on Android;
  the shared AudioContext is unlocked on the first user gesture.
- Hand-rolled UI on the design tokens (no LiveKit React components — invariant 10 precedent).

## 7. Platform reality (→ device checklist)

- ⚠️ **iOS PWA: backgrounding/locking suspends the page** — mic and video stop; LiveKit
  reconnects on return. No CallKit, so no ringing while the app is closed: a call push is the
  only signal, and it is an ordinary notification.
- ⚠️ iOS: `setSinkId` absent (no output picker); speaker vs earpiece routing is the OS's choice,
  and WebAudio-processed mic tracks have historically lowered output volume on some iOS
  versions — verify; Standard mode skips the worklet if it's a problem.
- ⚠️ iOS: AudioContext + `getUserMedia` must start inside the tap (call/answer buttons are the
  gesture); verify a callee answering from a notification tap.
- ⚠️ Android Chrome PWA: backgrounded calls keep audio for a while but can be killed by the OS.
- ⚠️ No screen share on any phone browser.

## 8. Phases + verification

0. VPS: LiveKit + TURN/UDP, ports, Caddy routes — ✅ done, external STUN + TCP probe green.
1. ✅ Server: migration 0020, service, routes, webhook, reconcile, push, kick. `calls/service.test.ts`
   (19 cases, fake SFU) + `scripts/probe-calls.ts` (29 checks against a real dev LiveKit:
   tokens validated by LiveKit, forged webhook refused, inbound `call.*` frames ignored, every
   end path, room deletion, the real 45s timeout).
2. ✅ Client: call lifecycle, ring, call screen, minimized bar, call cards in the timeline.
3. ✅ Noise pipeline + Calls settings section + in-call settings sheet.
4. ✅ Desktop extras: screen share, push-to-talk, output device.
   Browser E2E (headless Chromium, fake devices, real LiveKit + real webhooks): 1:1 video —
   ring → answer → 720p both ways + remote audio playing → all four noise modes + gate switched
   live with no fallback → mute reaches the SFU → minimize → hang-up ends it for both → timeline
   card with duration; group voice — join banner, 3-tile grid, call survives one of three
   leaving, ends when one remains.
5. Later: call E2EE with E2EE v2 (LiveKit insertable streams, per-call key from per-chat keys);
   TURN/TLS once a DNS-only hostname exists; Document PiP.

Honest model: transport-encrypted (DTLS-SRTP) to the SFU; the VPS operator could in principle
intercept media, same posture as messages today until E2EE v2.
